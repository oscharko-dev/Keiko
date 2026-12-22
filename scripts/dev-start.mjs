import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  hostDevLaneTarget,
  restageDevCodingRuntimeNativeHelpers,
  stageDevCodingRuntime,
} from "./stage-dev-coding-runtime.mjs";
import { probePortFree } from "./lib/port-probe.mjs";
import { macosStdinOpener } from "./lib/macos-stdin-opener.mjs";
import { windowsStdinOpener } from "./lib/windows-stdin-opener.mjs";
import {
  LAUNCHER_SECRET_CHANNEL_ENV,
  LAUNCHER_SECRET_ENV,
  LAUNCHER_SECRET_STDIN_CHANNEL,
  acceptedDevLauncherSecret,
  writeLauncherSecret,
} from "./lib/dev-launcher-secret.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");
const stateDir = resolve(process.env.KEIKO_STATE_DIR ?? join(repoRoot, ".keiko", "dev"));
const pidFile = join(stateDir, "dev-ui.pid.json");
const logFile = join(stateDir, "dev-ui.log");
const devGatewayConfigFile = join(stateDir, "ui", "keiko.config.json");
const host = "127.0.0.1";
const publicBrowserHost = "localhost";
const explicitPublicPort = process.env.KEIKO_DEV_UI_PORT ?? process.env.KEIKO_UI_PORT;
let publicPort = Number(explicitPublicPort ?? "1983");
const runnerScript = join(repoRoot, "scripts", "dev-runner.mjs");
const devLaneModule = join(
  repoRoot,
  "packages",
  "keiko-server",
  "dist",
  "coding-runtime",
  "devLanePortableCodingRuntime.js",
);
const CODING_RUNTIME_DEV_LANE_ENV = "KEIKO_CODING_RUNTIME_DEV_LANE";
const BFF_HEALTH_PATH = "/api/health";
const RUNNER_STOP_TIMEOUT_MS = 40_000;
const gatewayConfigSeedCandidates = [
  join(repoRoot, ".keiko", "ui", "keiko.config.json"),
  join(repoRoot, "keiko.config.json"),
  join(repoRoot, "sandbox", ".keiko", "ui", "keiko.config.json"),
];

export function npmCommand(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

export function shouldShellNpmCommand(command, platform = process.platform) {
  return platform === "win32" && /^(?:npm|npm\.cmd)$/i.test(command);
}

function publicBrowserUrl(port) {
  return `http://${publicBrowserHost}:${String(port)}`;
}

// #2478 (ADR-0141 W1.5): `dev:start` is the trusted launcher of the dev BFF. It provisions a
// process-scoped app-session pairing secret on the runner's standard input (never its exec
// environment, never a disk file, never a URL), and opens the browser with one single-use pairing attestation in the
// boot URL fragment so runtime question content is readable in the dev lane. `--no-open` is the
// explicit headless opt-out; CI never opens a browser. An operator-provisioned secret in the
// environment is respected.
const APP_SESSION_SECRET_ENV = LAUNCHER_SECRET_ENV;

export function resolveOpenBrowserRequested(argv = process.argv, env = process.env) {
  if (argv.includes("--no-open")) return false;
  if (argv.includes("--open")) return true;
  return env.CI !== "1" && env.CI !== "true";
}

const openBrowserRequested = resolveOpenBrowserRequested();

// Normalized once with the BFF's own rule, so the browser attestation is minted with exactly the
// value the runner hands the BFF (#4673).
export function resolveDevPairingSecret(env = process.env) {
  return acceptedDevLauncherSecret(env[APP_SESSION_SECRET_ENV]) ?? randomBytes(32).toString("hex");
}

// The claim construction and fragment codec stay single-source in the built workspace packages;
// `dev:start` runs `npm run build` before this executes, so dist/ is present by construction.
export async function pairedDevBrowserUrl(pairingSecret, baseUrl = publicBrowserUrl(publicPort)) {
  const serverModule = await import(
    pathToFileURL(join(repoRoot, "packages", "keiko-server", "dist", "index.js")).href
  );
  const contractsModule = await import(
    pathToFileURL(join(repoRoot, "packages", "keiko-contracts", "dist", "coding-app-session.js"))
      .href
  );
  const attestation = serverModule.mintLauncherPairingAttestation({
    secret: pairingSecret,
    requestId: `req_dev-${randomUUID()}`,
    issuedAtMs: Date.now(),
  });
  const fragment = contractsModule.encodeCodingAppSessionPairingFragment(attestation);
  return `${baseUrl}/${fragment}`;
}

export function resolveExternalOpener(url, platform = process.platform) {
  if (platform === "darwin") return macosStdinOpener(url);
  if (platform === "win32") {
    return { command: "powershell.exe", ...windowsStdinOpener(url) };
  }
  return { command: "xdg-open", args: [url] };
}

// `xdg-open` may live as long as the browser it started, so one that still runs after this time is
// reported as such, neither as opened nor as failed. The other openers name their own limit.
const XDG_OPEN_ANSWER_LIMIT_MS = 15_000;

/** Resolves to "opened" or "running"; rejects when the opener does not start or fails. */
export function openExternal(url, seams = {}) {
  const platform = seams.platform ?? process.platform;
  const opener = resolveExternalOpener(url, platform);
  const readsStdin = opener.stdin !== undefined;
  return new Promise((resolveOpened, reject) => {
    const child = (seams.spawnImpl ?? spawn)(opener.command, [...opener.args], {
      // A detached PowerShell host owns no console and opens no window (#4358).
      detached: platform !== "win32",
      windowsHide: true,
      stdio: [readsStdin ? "pipe" : "ignore", "ignore", "ignore"],
    });
    const timer = globalThis.setTimeout(() => {
      if (opener.timeoutMs === undefined) {
        resolveOpened("running");
        return;
      }
      child.kill();
      reject(new Error("the browser opener did not finish in time"));
    }, opener.timeoutMs ?? XDG_OPEN_ANSWER_LIMIT_MS);
    child.once("error", (error) => {
      globalThis.clearTimeout(timer);
      reject(new Error(`the browser opener could not start (${error.code ?? "unknown"})`));
    });
    child.once("close", (code, signal) => {
      globalThis.clearTimeout(timer);
      if (code === 0) resolveOpened("opened");
      else reject(new Error(`the browser opener ended with ${String(signal ?? code)}`));
    });
    if (readsStdin) {
      // An opener that ends before reading reports itself through its exit code.
      child.stdin.on("error", () => undefined);
      child.stdin.end(opener.stdin);
    }
    child.unref();
  });
}

// A pairing URL never goes into an opener's argument list. What the opener gets instead is decided
// by the installed launcher's own rule, `browserHandoffUrl` (ADR-0141): the loopback URL itself on
// macOS and Windows, whose opener reads it from standard input, and the `file:` URL of a one-shot
// owner-only page in the dev state on Linux (the dev BFF sweeps it).
export async function devBrowserHandoffPage(
  url,
  directory = join(stateDir, "browser-handoff"),
  platform = process.platform,
) {
  const security = await import(
    pathToFileURL(join(repoRoot, "packages", "keiko-security", "dist", "index.js")).href
  );
  return security.browserHandoffUrl(directory, url, {
    platform,
    securityLogSink: security.unwiredSecurityLogSink(),
  });
}

export async function maybeOpenPairedBrowser(pairingSecret, seams = {}) {
  const requested = seams.requested ?? openBrowserRequested;
  const buildUrl = seams.buildUrl ?? pairedDevBrowserUrl;
  const handoff = seams.handoff ?? devBrowserHandoffPage;
  const open = seams.open ?? openExternal;
  if (!requested) return;
  try {
    const answer = await open(await handoff(await buildUrl(pairingSecret)));
    console.log(
      answer === "running"
        ? "[dev:start] asked for a paired browser window; the browser opener is still running."
        : "[dev:start] opened a paired browser window (single-use app-session pairing).",
    );
  } catch (error) {
    console.error(
      `[dev:start] could not open a paired browser window: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function run(command, args, cwd, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnSyncImpl = options.spawnSyncImpl ?? spawnSync;
  console.log(`[dev:start] ${command} ${args.join(" ")}`);
  // SECURITY-SHELL-OK: npm/npm.cmd dev helper on Windows only; command is selected by npmCommand().
  const result = spawnSyncImpl(command, args, {
    cwd,
    stdio: "inherit",
    shell: shouldShellNpmCommand(command, platform),
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" },
  });
  if (result.error !== undefined) {
    throw new Error(`${command} ${args.join(" ")} could not spawn: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const code = result.status === null ? (result.signal ?? "unknown") : result.status;
    throw new Error(`${command} ${args.join(" ")} failed (${String(code)})`);
  }
}

function readState() {
  try {
    return JSON.parse(readFileSync(pidFile, "utf8"));
  } catch {
    return undefined;
  }
}

function isAlive(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function dependenciesNeedInstall() {
  const nodeModules = join(repoRoot, "node_modules");
  const lock = join(repoRoot, "package-lock.json");
  const installedLock = join(nodeModules, ".package-lock.json");
  if (!existsSync(nodeModules) || !existsSync(installedLock)) return true;
  const installed = statSync(installedLock).mtimeMs;
  return (
    statSync(join(repoRoot, "package.json")).mtimeMs > installed ||
    statSync(lock).mtimeMs > installed
  );
}

function ensureDependencies() {
  if (!dependenciesNeedInstall()) {
    console.log("[dev:start] dependencies already installed");
    return;
  }
  run(npmCommand(), ["ci", "--no-audit", "--no-fund"], repoRoot);
}

/**
 * Decide what dev-start should do about the gateway config. Pure, so the decision is unit-tested
 * without touching the filesystem (same pattern as npmCommand/resolveExternalOpener above).
 *
 * KEIKO-0286: skipping the seed whenever KEIKO_CONFIG_FILE is merely SET defeats the safety net
 * exactly when it is needed. Sourcing an operator .env that carries a stale KEIKO_CONFIG_FILE
 * leaves the variable pointing at a file that does not exist; the server then degrades to zero
 * providers with no diagnostic — the "no provisioned config" condition that blocked four prior
 * live-test attempts. A configured path only earns the skip when the file is actually there.
 *
 * Repointing matters as much as seeding: the development runner inherits this process's
 * environment, so a seed written while KEIKO_CONFIG_FILE still names the dead path would be
 * invisible to the server and would reproduce the very condition this exists to prevent.
 *
 * @returns {{ repointTo?: string, seedFrom?: string, notices: string[] }}
 */
export function resolveDevGatewayConfigAction({
  configuredPath,
  devConfigFile,
  seedCandidates,
  fileExists,
}) {
  if (configuredPath !== undefined && fileExists(configuredPath)) return { notices: [] };

  const notices = [];
  const result = {};
  if (configuredPath !== undefined) {
    // Path only, never contents: the file this names holds credential references.
    notices.push(
      `[dev:start] KEIKO_CONFIG_FILE points at ${configuredPath}, which does not exist ` +
        "(a stale value from a sourced operator .env does this); falling back to the local dev " +
        "config so the gateway does not start with zero providers",
    );
    result.repointTo = devConfigFile;
  }
  if (fileExists(devConfigFile)) return { ...result, notices };

  const seedFrom = seedCandidates.find((candidate) => fileExists(candidate));
  if (seedFrom === undefined) {
    // Said unconditionally. Previously only the stale-path branch reported this, so the plain
    // "nothing configured and nothing to seed" case — the most common first-run shape — started an
    // unprovisioned gateway in silence, which is the condition KEIKO-0286 is about (review finding
    // on #3159).
    notices.push(
      "[dev:start] no gateway config is configured and no seed candidate is available — the " +
        "gateway will start unprovisioned; configure a model in Settings or point " +
        "KEIKO_CONFIG_FILE at a real file",
    );
    return { ...result, notices };
  }
  notices.push(`[dev:start] seeded gateway config from ${seedFrom}`);
  return { ...result, seedFrom, notices };
}

// KEIKO-0542: mirror packages/keiko-server/src/credentialVault.ts's on-disk convention when
// seeding a fresh dev config: a `credentials/` subdirectory sits next to the config file so the
// gateway can find the vault it references. When the seed source has one, copy it beside the
// seeded config; when it doesn't, the gateway will still start (unprovisioned) exactly the way
// it did before this fix — and we surface both outcomes as notices so a silent degrade to "not
// configured" no longer looks the same as a successful seed.
function statIsDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function copyDirectoryTree(source, target) {
  // Directory tree copy: recursive, preserve mode, follow no symlinks (a credentials dir is
  // regular files).
  cpSync(source, target, { recursive: true, errorOnExist: false, dereference: false });
}

const DEFAULT_ENSURE_DEV_GATEWAY_CONFIG_SEAMS = {
  fileExists: existsSync,
  directoryExists: statIsDirectory,
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  copyFile: copyFileSync,
  copyDirectory: copyDirectoryTree,
  chmod: chmodSync,
  notify: (message) => console.log(message),
  env: process.env,
};

function seedGatewayCredentials(seams, seedFrom, notices) {
  const seedCredentialsDir = join(dirname(seedFrom), "credentials");
  const destinationCredentialsDir = join(dirname(devGatewayConfigFile), "credentials");
  if (seams.directoryExists(seedCredentialsDir)) {
    seams.copyDirectory(seedCredentialsDir, destinationCredentialsDir);
    notices.push(
      `[dev:start] seeded credentials/ from ${seedCredentialsDir} (${destinationCredentialsDir})`,
    );
    return;
  }
  notices.push(
    `[dev:start] no credentials/ subdirectory next to ${seedFrom} — the gateway will start ` +
      "with the seeded config but no vault; add a credentials/ directory beside the seed " +
      "or configure a model in Settings",
  );
}

export function ensureDevGatewayConfig(seams = DEFAULT_ENSURE_DEV_GATEWAY_CONFIG_SEAMS) {
  const { repointTo, seedFrom, notices } = resolveDevGatewayConfigAction({
    configuredPath: seams.env.KEIKO_CONFIG_FILE,
    devConfigFile: devGatewayConfigFile,
    seedCandidates: gatewayConfigSeedCandidates,
    fileExists: seams.fileExists,
  });
  if (repointTo !== undefined) seams.env.KEIKO_CONFIG_FILE = repointTo;
  if (seedFrom !== undefined) {
    seams.mkdir(dirname(devGatewayConfigFile));
    seams.copyFile(seedFrom, devGatewayConfigFile);
    seams.chmod(devGatewayConfigFile, 0o600);
    seedGatewayCredentials(seams, seedFrom, notices);
  }
  for (const notice of notices) seams.notify(notice);
}

function checkPortAvailable(port) {
  return probePortFree(port, host);
}

async function findAvailablePort(start) {
  for (let port = start; port < start + 100; port += 1) {
    if (await checkPortAvailable(port)) return port;
  }
  throw new Error(`No free loopback port found at or above ${String(start)}`);
}

async function fetchOk(url, validate = async () => true) {
  const response = await globalThis.fetch(url, { cache: "no-store" });
  if (!response.ok) return `HTTP ${String(response.status)}`;
  return (await validate(response)) ? "ok" : "unexpected response";
}

// A Windows checkout without a verified runtime supervisor cannot start coding runs (#4068,
// ADR-0043 D21); the rest of the dev UI keeps working.
const WINDOWS_GATEWAY_REASON = /^gateway-service-[a-z]+$/u;

function windowsGatewayHealth(reason) {
  return `ok · coding runs unavailable (${reason})`;
}

export async function codingRuntimeHealth(baseUrl, fetchFn = globalThis.fetch) {
  const response = await fetchFn(`${baseUrl}${BFF_HEALTH_PATH}`, {
    cache: "no-store",
  });
  if (!response.ok) return `HTTP ${String(response.status)}`;
  return formatCodingRuntimeAvailability((await response.json())?.codingRuntime);
}

function formatCodingRuntimeAvailability(body) {
  // The launcher's success line must not imply platform qualification either (ADR-0163 D9). An
  // available runtime always declares how strong its evidence is; an absent or weak class reports
  // the honest posture instead of a bare "ok".
  if (body?.runtimeAvailable === true) {
    // The status word stays exactly "ok" because three private gates below compare against that
    // literal — requiredRuntimeHealth, devServerHealth's early return, and waitForHealth's success
    // test. Encoding the honesty signal INTO the word made every macOS `dev:start` skip the
    // remaining checks and then time out against a perfectly healthy server; the detail travels
    // beside the status instead.
    return body?.runtimeEvidenceClass === "platform-qualified"
      ? "ok"
      : "ok · local runtime integrity verified (no platform signature)";
  }
  const reason =
    typeof body?.runtimeUnavailableReason === "string"
      ? body.runtimeUnavailableReason
      : "invalid-readiness";
  // A Windows checkout starts coding runs only through the installed gateway, and the rest of the
  // dev UI works without it. Failing the gate on these reasons would time out every Windows
  // dev:start that has no broker yet.
  if (WINDOWS_GATEWAY_REASON.test(reason)) return windowsGatewayHealth(reason);
  return `unavailable (${reason})`;
}

export function codingRuntimeRequired(platform = process.platform, arch = process.arch) {
  return hostDevLaneTarget(platform, arch) !== undefined;
}

export function healthyDevServer(health) {
  return health.startsWith("ok");
}

function healthError(name, error) {
  if (error instanceof Error) return `${name}: ${error.message}`;
  return `${name}: ${String(error)}`;
}

// Exported for test: the gate that consumes codingRuntimeHealth. It went untested, which is how an
// honest status string could break every supported `dev:start` while the suite stayed green.
export async function requiredRuntimeHealth(baseUrl, required = codingRuntimeRequired()) {
  // `required` is a parameter so the gate is assertable on any host: codingRuntimeRequired() is
  // true only where a dev-lane target exists, so a test that let it default would take
  // the short-circuit on Linux CI and pass without ever reaching the code under test.
  if (!required) return "ok";
  try {
    const runtime = await codingRuntimeHealth(baseUrl);
    // `startsWith`, not equality: an available runtime reports "ok" possibly followed by its
    // honest evidence detail, and only an UNAVAILABLE runtime may fail the gate.
    return runtime.startsWith("ok") ? runtime : `runtime: ${runtime}`;
  } catch (error) {
    return healthError("runtime", error);
  }
}

async function devServerHealth(port) {
  const baseUrl = `http://${host}:${String(port)}`;
  const checks = [
    {
      name: "api",
      url: `${baseUrl}${BFF_HEALTH_PATH}`,
      validate: async (response) => {
        const body = await response.json();
        return body?.status === "ok";
      },
    },
    {
      name: "ui",
      url: `${baseUrl}/`,
      validate: async (response) => {
        const contentType = response.headers.get("content-type") ?? "";
        const body = await response.text();
        return contentType.includes("text/html") && body.includes("Keiko");
      },
    },
    {
      // #2906 round 3 (comment 3865329060): the duplicate /assets/keiko-logo.svg copy was
      // dropped in favor of the one committed SVG at the root of public/ — every runtime
      // reference (and this smoke check) now points at it.
      name: "static-asset",
      url: `${baseUrl}/keiko-logo.svg`,
      validate: async (response) => {
        const contentType = response.headers.get("content-type") ?? "";
        const body = await response.text();
        return contentType.includes("image/svg+xml") && body.includes("<svg");
      },
    },
  ];

  const runtime = await requiredRuntimeHealth(baseUrl);
  if (!healthyDevServer(runtime)) return runtime;
  const runtimeDetail = runtime === "ok" ? "" : runtime.slice("ok".length);

  for (const check of checks) {
    try {
      const result = await fetchOk(check.url, check.validate);
      if (result !== "ok") return `${check.name}: ${result}`;
    } catch (error) {
      return healthError(check.name, error);
    }
  }
  return `ok${runtimeDetail}`;
}

async function stopUnhealthyRunner(pid) {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + RUNNER_STOP_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    await sleep(500);
    if (!isAlive(pid)) return;
  }
  throw new Error(
    `existing development server did not stop within ${String(
      RUNNER_STOP_TIMEOUT_MS / 1_000,
    )}s; retry with \`npm run dev:stop -- --force\``,
  );
}

async function waitForHealth(port, child) {
  const deadline = Date.now() + 60_000;
  let lastError = "not started";
  while (Date.now() <= deadline) {
    if (child.exitCode !== null) {
      throw new Error(`development server exited early; see ${logFile}`);
    }
    lastError = await devServerHealth(port);
    // Same rule as the gate above: the status word is "ok", anything after it is the runtime's
    // honest evidence detail and must never turn a healthy server into a failed start.
    if (healthyDevServer(lastError))
      return lastError === "ok" ? undefined : lastError.slice(2).trim();
    if (lastError.startsWith("runtime: unavailable")) {
      throw new Error(`coding runtime failed readiness: ${lastError}; see ${logFile}`);
    }
    await sleep(500); // NOSONAR javascript:S9382 -- A health retry is due only after the current probe fails.
  }
  throw new Error(`development server did not become healthy: ${lastError}; see ${logFile}`);
}

function validatePublicPort() {
  if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535) {
    console.error(`Invalid KEIKO_DEV_UI_PORT/KEIKO_UI_PORT: ${String(publicPort)}`);
    process.exit(2);
  }
}

// Ask the running launcher to deliver proof directly through the OS opener. The response is
// content-free and contains no launcher secret, attestation, or session cookie.
// The product's CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS: longer than the server lets an opener run.
const REOPEN_WAIT_MS = 90_000;

export async function reopenDevBrowser(port, fetchFn = globalThis.fetch) {
  const origin = publicBrowserUrl(port);
  try {
    const response = await fetchFn(`${origin}/api/coding-workbench/app-session/open-browser`, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1", Origin: origin },
      body: JSON.stringify({ origin }),
      signal: globalThis.AbortSignal.timeout(REOPEN_WAIT_MS),
    });
    return response.ok && (await response.json())?.state === "opened";
  } catch {
    return false;
  }
}

async function restartExistingRunnerIfNeeded() {
  const state = readState();
  if (state === undefined || !isAlive(state.runnerPid)) return false;

  const runningPort = state.publicPort ?? publicPort;
  const health = await devServerHealth(runningPort);
  if (healthyDevServer(health)) {
    console.log(
      `Keiko dev UI already running on ${publicBrowserUrl(runningPort)} (pid ${String(
        state.runnerPid,
      )}).`,
    );
    if (openBrowserRequested) {
      const opened = await reopenDevBrowser(runningPort);
      console.log(
        opened
          ? "[dev:start] opened a connected browser through the running launcher."
          : "[dev:start] browser connection unavailable; restart Keiko to open a connected browser.",
      );
    }
    return true;
  }

  console.log(
    `[dev:start] existing runner ${String(state.runnerPid)} is unhealthy (${health}); restarting.`,
  );
  await stopUnhealthyRunner(state.runnerPid);
  return false;
}

async function resolveDevPorts() {
  if (!(await checkPortAvailable(publicPort))) {
    if (explicitPublicPort !== undefined) {
      throw new Error(`Port ${host}:${String(publicPort)} is already in use.`);
    }
    const fallbackPort = await findAvailablePort(publicPort + 1);
    console.log(
      `[dev:start] default port ${host}:${String(publicPort)} is busy; using ${host}:${String(
        fallbackPort,
      )}`,
    );
    publicPort = fallbackPort;
  }

  const bffPort = await findAvailablePort(
    Number(process.env.KEIKO_DEV_BFF_PORT ?? String(publicPort + 1)),
  );
  const nextStart = Number(process.env.KEIKO_DEV_NEXT_PORT ?? String(publicPort + 2));
  const nextPort = await findAvailablePort(nextStart === bffPort ? bffPort + 1 : nextStart);
  return { bffPort, nextPort };
}

function spawnDevelopmentRunner(bffPort, nextPort, pairingSecret) {
  mkdirSync(stateDir, { recursive: true });
  // Bounded log growth: append mode grew dev-ui.log without limit across daily
  // dev sessions (webpack/next/tsc-watch output is verbose). Keep exactly one
  // previous generation for post-mortems and start each run on a fresh file.
  try {
    renameSync(logFile, `${logFile}.prev`);
  } catch {
    // First run in this state dir — nothing to rotate.
  }
  const logFd = openSync(logFile, "w", 0o600);
  const inherited = { ...process.env };
  Reflect.deleteProperty(inherited, APP_SESSION_SECRET_ENV);
  // ADR-0141 D2: the secret goes to the runner on standard input, never in its exec environment.
  const child = spawn(process.execPath, [runnerScript], {
    cwd: repoRoot,
    detached: true,
    stdio: ["pipe", logFd, logFd],
    env: {
      ...inherited,
      KEIKO_DEV_UI_PORT: String(publicPort),
      KEIKO_DEV_BFF_PORT: String(bffPort),
      KEIKO_DEV_NEXT_PORT: String(nextPort),
      KEIKO_DEV_PID_FILE: pidFile,
      KEIKO_STATE_DIR: stateDir,
      [LAUNCHER_SECRET_CHANNEL_ENV]: LAUNCHER_SECRET_STDIN_CHANNEL,
    },
  });
  writeLauncherSecret(child, pairingSecret);
  closeSync(logFd);
  child.unref();
  if (child.pid === undefined) throw new Error("failed to spawn development runner");
  return child;
}

async function discoverDevCodingRuntime(input) {
  const module = await import(pathToFileURL(devLaneModule).href);
  return module.discoverDevLaneOpenCode(input);
}

const STAGEABLE_DEV_RUNTIME_REASONS = new Set([
  "payload-missing",
  "payload-unapproved",
  "payload-tampered",
  "native-helper-directory-untrusted",
  "secure-read-helper-missing",
  "secure-read-helper-stale",
]);

function devRuntimeDiscoveryReason(discovery) {
  return discovery.outcome === "refused" ? discovery.reason : "inactive";
}

function requireStageableDevRuntime(discovery) {
  if (discovery.outcome === "refused" && STAGEABLE_DEV_RUNTIME_REASONS.has(discovery.reason)) {
    return discovery.reason;
  }
  throw new Error(`coding runtime dev lane refused (${devRuntimeDiscoveryReason(discovery)})`);
}

function requireActivatedDevRuntime(discovery) {
  if (discovery.outcome === "activated") return;
  throw new Error(
    `coding runtime did not activate after staging (${devRuntimeDiscoveryReason(discovery)})`,
  );
}

export async function ensureDevCodingRuntime(seams = {}) {
  const platform = seams.platform ?? process.platform;
  const arch = seams.arch ?? process.arch;
  const target = hostDevLaneTarget(platform, arch);
  if (target === undefined) return false;
  const env = {
    ...(seams.env ?? process.env),
    [CODING_RUNTIME_DEV_LANE_ENV]: "1",
  };
  const discover = seams.discover ?? discoverDevCodingRuntime;
  const stage = seams.stage ?? (() => stageDevCodingRuntime([]));
  const restageNative = seams.restageNative ?? (() => restageDevCodingRuntimeNativeHelpers());
  let discovery = await discover({ env, platform, arch, admitRuntimeSupervisor: false });
  if (discovery.outcome === "activated") {
    // The sidecar stays catalog-verified on disk; regenerate its locally compiled native
    // components before the BFF starts so a previous workspace write cannot authorize a helper.
    await restageNative();
    discovery = await discover({ env, platform, arch, admitRuntimeSupervisor: true });
    requireActivatedDevRuntime(discovery);
    console.log(`[dev:start] refreshed coding runtime for ${target}`);
    return true;
  }
  const reason = requireStageableDevRuntime(discovery);
  console.log(`[dev:start] coding runtime ${reason}; preparing ${target}`);
  await stage();
  discovery = await discover({ env, platform, arch, admitRuntimeSupervisor: true });
  requireActivatedDevRuntime(discovery);
  console.log(`[dev:start] coding runtime ready for ${target}`);
  return true;
}

function stopSpawnedChild(child) {
  if (child?.pid === undefined || !isAlive(child.pid)) return;
  try {
    process.kill(child.pid, "SIGTERM");
  } catch {
    // Process already exited.
  }
}

// KEIKO-0719: bound a second `npm run dev:start` against the same repoRoot so it either
// waits for the in-progress instance's build+port-claim to finish or fails fast with a clear
// message that names the first instance's stateDir. Two concurrent invocations otherwise both
// run `npm run build` in the shared repo tree and race to bind the same ports; the loser
// crashes with a stack that never mentions the collision.
export const DEV_START_LOCK_FILE = join(stateDir, "dev-start.lock");
export const DEV_START_LOCK_WAIT_MS = 60_000;

export async function withDevStartLock(work) {
  mkdirSync(stateDir, { recursive: true });
  const started = Date.now();
  let fd;
  for (;;) {
    try {
      // O_EXCL | O_CREAT is atomic across processes on POSIX and NTFS.
      fd = openSync(DEV_START_LOCK_FILE, "wx");
      break;
    } catch (openError) {
      if (openError?.code !== "EEXIST") throw openError;
      if (Date.now() - started > DEV_START_LOCK_WAIT_MS) {
        throw new Error(
          `[dev:start] ${DEV_START_LOCK_FILE} is still present. Wait for the Dev launcher to finish. ` +
            "If the file remains after `npm run dev:stop`, confirm that all Dev launcher and build " +
            "processes have exited, then move the file out of the development state directory and retry.",
          { cause: openError },
        );
      }
      await sleep(200); // NOSONAR javascript:S9382 -- The lock can be acquired only after its owner releases it.
    }
  }
  try {
    return await work();
  } finally {
    closeSync(fd);
    rmSync(DEV_START_LOCK_FILE, { force: true });
  }
}

// KEIKO-0719 (extended): repeat the existing-runner check INSIDE the lock. Two concurrent
// `npm run dev:start` invocations can both clear a pre-lock check; only the runner check under
// the mutex prevents the second acquirer from starting a duplicate runner and clobbering
// pidFile. Extracted as a seamed helper so the race-window semantics can be tested without
// spawning a real Node runner.
export async function prepareRunnerCriticalSection(seams = {}) {
  const restart = seams.restartExistingRunnerIfNeeded ?? restartExistingRunnerIfNeeded;
  const remove = seams.removePidFile ?? (() => rmSync(pidFile, { force: true }));
  const reusedExistingRunner = await restart();
  if (!reusedExistingRunner) remove();
  return reusedExistingRunner;
}

async function launchDevelopmentRunner() {
  return withDevStartLock(async () => {
    if (await prepareRunnerCriticalSection()) return;
    ensureDependencies();
    ensureDevGatewayConfig();
    run(npmCommand(), ["run", "build"], repoRoot);
    await ensureDevCodingRuntime();
    const { bffPort, nextPort } = await resolveDevPorts();
    const pairingSecret = resolveDevPairingSecret();
    const child = spawnDevelopmentRunner(bffPort, nextPort, pairingSecret);

    let runtimeNote;
    try {
      runtimeNote = await waitForHealth(publicPort, child);
    } catch (error) {
      stopSpawnedChild(child);
      throw error;
    }
    // ADR-0163 D9: the launcher's success line must not imply platform qualification. The detail is
    // printed beside the success, never folded into the word the health gates compare against.
    if (runtimeNote !== undefined) console.log(`Coding runtime: ${runtimeNote}`);

    console.log(
      `Keiko dev UI running on ${publicBrowserUrl(publicPort)} (pid ${String(child.pid)}).`,
    );
    console.log(`State: ${stateDir}`);
    console.log(`Logs: ${logFile}`);
    console.log(`Stop: npm run dev:stop`);
    if (!openBrowserRequested) {
      console.log(
        "Pairing: this headless start did not open a browser; restart without `--no-open` to open a paired session.",
      );
    }
    await maybeOpenPairedBrowser(pairingSecret);
  });
}

export async function main() {
  validatePublicPort();
  // The runner check and stale-state cleanup live inside launchDevelopmentRunner's lock so
  // concurrent invocations cannot both start a runner and clobber pidFile. Keeping the pre-lock
  // fast path removed avoids the redundant unlocked scan whose result could not be trusted.
  try {
    await launchDevelopmentRunner();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] === scriptPath) {
  await main();
}
