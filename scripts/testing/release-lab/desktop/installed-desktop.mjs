import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as deadline } from "node:timers/promises";
import { URL, fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { chromium, expect } from "@playwright/test";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import {
  LAUNCHER_SECRET_ENV,
  launcherSecretHandoff,
  writeLauncherSecret,
} from "../../../lib/dev-launcher-secret.mjs";
import { reserveLoopbackPort } from "../../../lib/smoke-browser-pairing.mjs";
import { importBuilt } from "../../coding-workbench-lab/lab-common.mjs";
import {
  pairBrowserPage,
  redeemLauncherPairingInPage,
} from "../../../../tests/e2e/support/browser-pairing.ts";
import { HERMETIC_OUTBOUND_ENV } from "../../../../tests/e2e/support/dev-server-env.ts";
import { observeChatTurnPages } from "../chat/turn-answer.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import { check, parsePrivateLabConfig, withCaseCleanup } from "./proof.mjs";

const FIXTURES = new URL("../../../../tests/e2e/", import.meta.url);

export function assertLocalHeadless(code) {
  const { PWDEBUG, npm_config_pwdebug, npm_package_config_pwdebug, SELENIUM_REMOTE_URL } =
    process.env;
  const debug = PWDEBUG ?? npm_config_pwdebug ?? npm_package_config_pwdebug ?? "";
  check(!SELENIUM_REMOTE_URL && ["", "0", "false", "console"].includes(debug), code);
}

export function installedBin(artifact) {
  check(isAbsolute(artifact.installDir) && isAbsolute(artifact.bin), "desktop-not-installed");
  const pkg = join(artifact.installDir, "node_modules", "@oscharko-dev", "keiko");
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  check(
    manifest.name === "@oscharko-dev/keiko" && manifest.version === artifact.productVersion,
    "desktop-version",
  );
  const expected = join(pkg, "dist", "cli", "index.js");
  check(
    artifact.bin === expected &&
      realpathSync(expected) ===
        join(
          realpathSync(artifact.installDir),
          "node_modules",
          "@oscharko-dev",
          "keiko",
          "dist",
          "cli",
          "index.js",
        ),
    "desktop-wrong-bin",
  );
  return expected;
}

// No parent credentials, proxy credentials, operator config, inherited state or static-root override.
export function privateEnv(stateDir) {
  check(isAbsolute(stateDir), "desktop-state-dir");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dir = realpathSync(stateDir);
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: dir,
    USERPROFILE: dir,
    LOCALAPPDATA: dir,
    APPDATA: dir,
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_STATE_DIR: dir,
    KEIKO_UI_DATA_DIR: join(dir, "ui"),
    KEIKO_MEMORY_DIR: join(dir, "memory"),
    ...HERMETIC_OUTBOUND_ENV,
  };
}

function observeExit(child) {
  let diagnostic = "unclassified";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    const known =
      /\b(?:EACCES|EADDRINUSE|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ENOENT|EPERM|SQLITE_ERROR|TypeError|RangeError|SyntaxError|UiStoreError|ERR_DLOPEN_FAILED|CONFIG_INVALID|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_UNSUPPORTED_DIR_IMPORT|STATE_DIR_ESCAPE)\b/u.exec(
        chunk,
      );
    if (known) diagnostic = known[0];
    if (chunk.includes("UI assets not found")) diagnostic = "missing-assets";
    if (chunk.includes("database")) diagnostic = "database";
  });
  return () => "desktop-start-failed-" + String(child.exitCode) + "-" + diagnostic;
}

function verifiedRecoveryTable(table) {
  check(
    table.unidentifiedCount === 0 && table.lateCount === 0,
    "workbench-recovery-process-observation",
  );
  return table.records;
}

export function privateBeforeSpawnProcess(table, pid, parentPid) {
  const rows = verifiedRecoveryTable(table);
  const root = rows.find((row) => row.pid === pid);
  const parent = rows.find((row) => row.pid === parentPid);
  check(
    root && parent && root.parentUniqueId === parent.uniqueId && !root.zombie && !parent.zombie,
    "workbench-recovery-process-identity",
  );
  check(
    !rows.some((row) => row.parentUniqueId === root.uniqueId),
    "workbench-recovery-runtime-descendants",
  );
  return root.uniqueId;
}

function isPrivateRecoveryState(state) {
  const local = relative(realpathSync(tmpdir()), realpathSync(state));
  return local && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`);
}

const recoveryGateServiceArgs = ["serve", "--hostname", "127.0.0.1", "--port", "0", "--stdio"];
const recoveryGateRuntimePlaceholder = "release-lab-runtime-executable";
const recoveryGateWaitMs = 10000;
const recoveryGates = new WeakMap();

function underRecoveryRoot(root, candidate) {
  if (typeof candidate !== "string" || !isAbsolute(candidate) || !existsSync(candidate))
    return false;
  const place = relative(root, realpathSync(candidate));
  return place && !isAbsolute(place) && place !== ".." && !place.startsWith(`..${sep}`);
}

export function matchesRecoverySpawn(executable, args, options, fixture) {
  if (executable !== "/usr/bin/sandbox-exec" || !Array.isArray(args) || args[0] !== "-p")
    return false;
  const runtime = args[fixture.runtimeIndex + 2];
  if (
    !underRecoveryRoot(fixture.installation, runtime) ||
    !underRecoveryRoot(fixture.root, options?.cwd)
  )
    return false;
  if (
    options.detached !== true ||
    options.shell !== false ||
    !isDeepStrictEqual(options.stdio, ["pipe", "pipe", "pipe", "pipe"])
  )
    return false;
  const expected = [...fixture.suffix];
  expected[fixture.runtimeIndex] = runtime;
  return isDeepStrictEqual(args.slice(2), expected);
}

function recoveryGateSource(fixture) {
  return [
    'import child from "node:child_process";',
    'import { existsSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";',
    'import { isAbsolute, relative, sep } from "node:path";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { isDeepStrictEqual } from "node:util";',
    underRecoveryRoot.toString(),
    matchesRecoverySpawn.toString(),
    `const fixture = ${JSON.stringify(fixture)};`,
    `const runtimeWaitMs = ${recoveryGateWaitMs};`,
    String.raw`if (process.argv[1] === fixture.bin) {
  const spawn = child.spawn;
  let intercepted = false;
  child.spawn = (executable, args, options) => {
    if (!matchesRecoverySpawn(executable, args, options, fixture)) return spawn(executable, args, options);
    if (intercepted) throw new Error("release-lab-recovery-sealed");
    if (!existsSync(fixture.arm)) return spawn(executable, args, options);
    intercepted = true;
    unlinkSync(fixture.arm);
    writeFileSync(fixture.ready + ".stage", JSON.stringify({ pid: process.pid, tick: String(process.hrtime.bigint()) }), { flag: "wx", mode: 0o600 });
    renameSync(fixture.ready + ".stage", fixture.ready);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, runtimeWaitMs);
    throw new Error("release-lab-recovery-gate-expired");
  };
  syncBuiltinESMExports();
}`,
  ].join("\n");
}

export async function prepareRecoveryGate(root, artifact) {
  check(
    process.platform === "darwin" && isPrivateRecoveryState(root),
    "workbench-recovery-private-host",
  );
  const { sandboxMemberLaunch } = await importBuilt(
    "keiko-sandbox",
    "darwin-sandbox-membership.js",
  );
  const command = sandboxMemberLaunch(recoveryGateRuntimePlaceholder, recoveryGateServiceArgs);
  const suffix = [command.executable, ...command.args];
  const fixture = {
    root: realpathSync(root),
    installation: realpathSync(artifact.installDir),
    bin: installedBin(artifact),
    suffix,
    runtimeIndex: suffix.indexOf(recoveryGateRuntimePlaceholder),
    arm: join(root, "native-spawn.arm"),
    ready: join(root, "native-spawn.ready"),
  };
  check(fixture.runtimeIndex >= 0, "workbench-recovery-command-binding");
  const preload = join(root, "native-spawn-gate.mjs");
  writeFileSync(preload, recoveryGateSource(fixture), { flag: "wx", mode: 0o600 });
  const record = { fixture, preload };
  const gate = {
    preload,
    arm() {
      check(!record.armed, "workbench-recovery-gate-binding");
      writeFileSync(fixture.arm, "", { flag: "wx", mode: 0o600 });
      record.armed = true;
    },
    async observe() {
      await expect.poll(() => existsSync(fixture.ready)).toBe(true);
      check(
        record.armed && !record.witness && !existsSync(fixture.arm),
        "workbench-recovery-gate-binding",
      );
      const witness = Object.freeze(readRecoveryGateMarker(fixture));
      checkRecoveryGateWitness(witness);
      record.witness = witness;
      return witness;
    },
  };
  recoveryGates.set(gate, record);
  return gate;
}

function readRecoveryGateMarker(fixture) {
  const marker = readOwnerPrivateFile(fixture.ready, { maxBytes: 128 });
  check(marker !== undefined, "workbench-recovery-gate-witness");
  return parsePrivateLabConfig(marker, "workbench-recovery-gate-witness");
}

function consumeRecoveryGate(options, witness) {
  const gate = recoveryGates.get(options.recoveryGate);
  check(
    gate && gate.preload === options.preload && gate.witness === witness && !gate.used,
    "workbench-recovery-gate-binding",
  );
  check(
    underRecoveryRoot(gate.fixture.root, options.stateDir) &&
      realpathSync(options.artifact.installDir) === gate.fixture.installation &&
      isDeepStrictEqual(readRecoveryGateMarker(gate.fixture), witness) &&
      !existsSync(gate.fixture.arm),
    "workbench-recovery-gate-binding",
  );
  gate.used = true;
}

function checkRecoveryGateWitness({ pid, tick }) {
  check(
    Number.isSafeInteger(pid) && pid > 1 && /^\d{1,20}$/u.test(tick ?? ""),
    "workbench-recovery-gate-witness",
  );
  const age = process.hrtime.bigint() - BigInt(tick);
  check(
    age >= 0n && age < BigInt((recoveryGateWaitMs - 1000) * 1000000),
    "workbench-recovery-gate-expired",
    { cause: new Error(`Native spawn pause age in milliseconds ${age / 1000000n}`) },
  );
}

async function observeBeforeSpawn(readTable, witness) {
  let table = await readTable();
  for (let retry = 0; retry < 2 && table.lateCount > 0 && table.unidentifiedCount === 0; retry++) {
    checkRecoveryGateWitness(witness);
    table = await readTable();
  }
  return privateBeforeSpawnProcess(table, witness.pid, process.pid);
}

async function interruptPrivateRecoveryChild(child, exited, witness) {
  const { pid } = witness;
  check(
    child.pid === pid && child.exitCode === null && child.signalCode === null,
    "workbench-recovery-process-identity",
  );
  const { darwinProcessTableReader } = await importBuilt(
    "keiko-sandbox",
    "darwin-process-table.js",
  );
  const readTable = darwinProcessTableReader(promisify(execFile));
  const identity = await observeBeforeSpawn(readTable, witness);
  checkRecoveryGateWitness(witness);
  check(child.kill("SIGKILL"), "workbench-recovery-child-signal");
  const timer = new globalThis.AbortController();
  try {
    const closed = await Promise.race([exited, deadline(5000, false, { signal: timer.signal })]);
    check(closed && child.signalCode === "SIGKILL", "workbench-recovery-child-exit");
  } finally {
    timer.abort();
  }
  await expect
    .poll(async () => {
      const table = await readTable();
      if (table.unidentifiedCount !== 0 || table.lateCount !== 0) return false;
      return !table.records.some(
        (row) => row.uniqueId === identity || row.parentUniqueId === identity,
      );
    })
    .toBe(true);
}

// A server that ended on its own crashed during the case, even if every assertion passed first.
export async function stopChild(child, exited) {
  const running = child.exitCode === null && child.signalCode === null;
  if (running) child.kill("SIGTERM");
  const forced = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    check(await exited, "desktop-stop-failed");
    check(running, "desktop-ended-early");
    check(child.signalCode !== "SIGKILL", "desktop-forced-stop");
    check(child.exitCode === 0 || child.signalCode === "SIGTERM", "desktop-unclean-stop");
  } finally {
    clearTimeout(forced);
  }
}

function launch(args, cwd, env, handoff = {}) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...env, ...handoff.env },
    stdio: ["pipe", "ignore", "pipe"],
  });
  const failure = observeExit(child);
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", () => resolve(true));
  });
  writeLauncherSecret(child, handoff.input);
  let stopping;
  return {
    interruptForRecovery: (pid) => interruptPrivateRecoveryChild(child, exited, pid),
    async ready(url, version) {
      const probe = expect
        .poll(
          async () => {
            const response = await globalThis
              .fetch(url, { signal: globalThis.AbortSignal.timeout(2000), redirect: "error" })
              .catch(() => undefined);
            if (!response?.ok) return false;
            const body = await response.json();
            return body.status === "ok" && (version === undefined || body.version === version);
          },
          { timeout: 60000 },
        )
        .toBe(true);
      await Promise.race([
        probe,
        exited.then(() => {
          throw new Error(failure());
        }),
      ]);
    },
    stop() {
      stopping ??= stopChild(child, exited);
      return stopping;
    },
  };
}

export async function startModel(stateDir) {
  const port = await reserveLoopbackPort();
  const url = `http://127.0.0.1:${String(port)}`;
  const config = JSON.parse(
    readFileSync(new URL("fixtures/keiko.e2e.config.json", FIXTURES), "utf8"),
  );
  for (const provider of config.providers) provider.baseUrl = `${url}/v1`;
  const configPath = join(stateDir, "keiko.e2e.config.json");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const model = launch(
    [fileURLToPath(new URL("support/model-mock-server.mjs", FIXTURES))],
    stateDir,
    {
      ...privateEnv(stateDir),
      KEIKO_E2E_MODEL_PORT: String(port),
    },
  );
  try {
    await model.ready(`${url}/healthz`);
    return { configPath, stop: model.stop };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), model.stop);
  }
}

export async function browserContext(browser, baseURL, options) {
  const theme = options.theme ?? "light";
  const context = await browser.newContext({
    baseURL,
    colorScheme: theme,
    locale: "en-US",
    serviceWorkers: options.serviceWorkers ?? "block",
    viewport: { width: 1440, height: 1000 },
  });
  context.setDefaultTimeout(25000);
  observeChatTurnPages(context);
  await context.addInitScript(
    ({ origin, mode }) => {
      if (globalThis.location.origin === origin)
        globalThis.localStorage.setItem("keiko.theme", mode);
    },
    { origin: baseURL, mode: theme },
  );
  return context;
}

function uiCommand(installation, port, preload) {
  const options = preload ? ["--import", preload] : [];
  return [
    ...options,
    installedBin(installation),
    "ui",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
  ];
}

function installedHandoff(installation, secret) {
  if (installation.productVersion === "1.5.15") return { env: { [LAUNCHER_SECRET_ENV]: secret } };
  return launcherSecretHandoff(secret);
}

function launchInstalledBrowser({ stateDir, downloadsPath }) {
  assertLocalHeadless("desktop-browser-isolation");
  return chromium.launch({ downloadsPath, env: privateEnv(stateDir) });
}

function fixtureHttpsProxy(port) {
  if (port === undefined) return {};
  check(Number.isSafeInteger(port) && port > 1023 && port <= 65535, "desktop-fixture-proxy-port");
  return { KEIKO_HTTPS_PROXY: `http://127.0.0.1:${port}`, KEIKO_NO_PROXY: "localhost,::1" };
}

function launchDesktopServer(options, { installation, state, port, secret, model }) {
  const cwd = join(state, "launch");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const provided = typeof options.env === "function" ? options.env() : options.env;
  const env = {
    ...provided,
    ...privateEnv(state),
    ...fixtureHttpsProxy(options.gatewayProxyPort),
    KEIKO_CONFIG_FILE: options.configPath ?? model.configPath,
  };
  const command = uiCommand(installation, port, options.preload);
  return launch(command, cwd, env, installedHandoff(installation, secret));
}

export async function closeDesktopResources(browser, server, model) {
  const errors = [];
  // Drain browser-owned connections before signaling the server, then stop its provider.
  for (const close of [() => browser.close(), () => server?.stop(), () => model?.stop()]) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  check(errors.length === 0, "desktop-stop-failed", {
    cause: new AggregateError(errors, "Installed browser and process cleanup"),
  });
}

// A fresh browser with the same origin and profile retained across a process or artifact swap.
// The caller owns the temporary directory and the provider if it supplied a configuration.
export async function startInstalledDesktop(options) {
  const { stateDir, artifact } = options;
  const port = options.port ?? (await reserveLoopbackPort());
  const baseURL = `http://127.0.0.1:${String(port)}`;
  const browser = await launchInstalledBrowser(options);
  let server;
  let model;
  let secret;
  const stop = () => closeDesktopResources(browser, server, model);
  try {
    const context = await browserContext(browser, baseURL, options);
    const page = await context.newPage();
    const pair = (target = page) => pairBrowserPage(target, secret, baseURL);
    if (!options.configPath) model = await startModel(join(stateDir, "provider"));
    const restart = async (next = {}) => {
      check(
        !options.recoveryGate || (!next.artifact && !next.stateDir),
        "workbench-recovery-fixed-installation",
      );
      await server?.stop();
      const installation = next.artifact ?? artifact;
      const state = next.stateDir ?? stateDir;
      secret = randomBytes(32).toString("hex");
      holdDiagnosticSecret(secret);
      server = launchDesktopServer(options, { installation, state, port, secret, model });
      await server.ready(`${baseURL}/api/health`, installation.productVersion);
      if (!next.deferPair) await pair(next.page);
    };
    await restart();
    const redeem = () => redeemLauncherPairingInPage(page, secret, baseURL);
    const recover = async (witness) => {
      check(
        process.platform === "darwin" && options.recoveryGate && isPrivateRecoveryState(stateDir),
        "workbench-recovery-private-host",
      );
      consumeRecoveryGate(options, witness);
      await server.interruptForRecovery(witness);
      server = undefined;
      await restart();
    };
    return { baseURL, port, page, context, browser, pair, redeem, restart, recover, stop };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), stop);
  }
}
