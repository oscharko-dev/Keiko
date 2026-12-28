import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { pathToFileURL, URL } from "node:url";

import {
  PINNED_YARN,
  pinnedYarnLocatorParts,
  yarnPackageManagerFromIntegrityLocator,
  yarnLocatorParts,
  yarnPackageManagerFromLocator,
} from "./lib/pinned-yarn.mjs";
import {
  assertPackagedLifecycleCommands,
  assertPackagedUi,
  isSmokeGateFailure,
  privateYarnHome,
  provisionPinnedYarnForSetup,
  runAsync,
  SmokeGateFailure,
  withCorepackYarnCacheLock,
  yarnChildEnv,
  YARN_RC_FILENAME,
} from "./installable-package-smoke.mjs";
import rootManifest from "../package.json" with { type: "json" };
import { startedDirectly } from "./lib/started-directly.mjs";

const packageSpec =
  process.env.KEIKO_REGISTRY_INSTALL_PACKAGE ?? `${rootManifest.name}@${rootManifest.version}`;
const registry = process.env.KEIKO_REGISTRY_URL ?? "https://registry.npmjs.org/";
const TEST_RUNNER_ENV = "VITEST_WORKER_ID";
const REGISTRY_INSTALL_TIMEOUT_MAX_MS = 600_000;
// npm serves a new version's packument, and so its dist-tag, before its CDN serves the tarball at
// the URL that packument names: for 1.5.11 the tag was visible at 08:03 UTC and the tarball only at
// 08:07, so Yarn's install failed with a 404 although nothing was wrong with the package. The
// installs start once that URL answers, within this bound; a tarball still missing then fails.
const TARBALL_SERVED_WAIT_MAX_MS = 900_000;
const TARBALL_SERVED_POLL_MS = 30_000;

function registryYarnLocator() {
  try {
    pinnedYarnLocatorParts(PINNED_YARN);
    return PINNED_YARN;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SmokeGateFailure(`registry install smoke pinned Yarn locator is invalid: ${reason}`);
  }
}

function smokeGateYarnLocatorParts(locator) {
  try {
    return yarnLocatorParts(locator);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SmokeGateFailure(`registry install smoke Yarn locator is invalid: ${reason}`);
  }
}

function smokeGateYarnPackageManager(locator) {
  if (locator === PINNED_YARN) return yarnPackageManagerFromLocator(locator);
  smokeGateYarnLocatorParts(locator);
  return yarnPackageManagerFromIntegrityLocator(locator);
}

function testRegistryYarnLocator(locator) {
  if (process.env.NODE_ENV !== "test" || process.env[TEST_RUNNER_ENV] === undefined) {
    throw new SmokeGateFailure("fixture Yarn locators are only accepted inside Vitest");
  }
  smokeGateYarnLocatorParts(locator);
  return locator;
}

function fail(message) {
  console.error(`registry-install-smoke failed: ${message}`);
  process.exit(1);
}

function registryInstallTimeoutMs(env = process.env) {
  const value = env.KEIKO_REGISTRY_INSTALL_TIMEOUT_MS;
  if (value === undefined || value === "") return 300_000;
  if (!/^[1-9]\d*$/u.test(value)) {
    throw new SmokeGateFailure(
      "KEIKO_REGISTRY_INSTALL_TIMEOUT_MS must be a positive integer number of milliseconds.",
    );
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new SmokeGateFailure(
      "KEIKO_REGISTRY_INSTALL_TIMEOUT_MS must be a safe integer number of milliseconds.",
    );
  }
  if (parsed > REGISTRY_INSTALL_TIMEOUT_MAX_MS) {
    throw new SmokeGateFailure(
      `KEIKO_REGISTRY_INSTALL_TIMEOUT_MS must be no more than ${String(
        REGISTRY_INSTALL_TIMEOUT_MAX_MS,
      )} milliseconds.`,
    );
  }
  return parsed;
}

function registryHostnameIsLoopback(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function assertRegistryTlsVerificationEnabled(registryUrl, env = process.env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new SmokeGateFailure(
      "NODE_TLS_REJECT_UNAUTHORIZED=0 is not allowed for registry install smoke.",
    );
  }
  const url = new URL(registryUrl);
  if (url.protocol === "https:") return;
  if (
    registryHostnameIsLoopback(url.hostname) &&
    env.KEIKO_REGISTRY_INSTALL_ALLOW_INSECURE_LOOPBACK === "1"
  ) {
    console.log(
      "registry-install-smoke: using explicit insecure loopback registry override for local test.",
    );
    return;
  }
  throw new SmokeGateFailure(
    "registry install smoke requires an HTTPS registry URL. " +
      "Only loopback HTTP is allowed with KEIKO_REGISTRY_INSTALL_ALLOW_INSECURE_LOOPBACK=1.",
  );
}

function assertTlsVerificationEnabled() {
  assertRegistryTlsVerificationEnabled(registry);
}

function run(cmd, args, timeoutMs, options = {}) {
  const spawnOptions = { ...options };
  delete spawnOptions.timeout;
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    ...spawnOptions,
    timeout: timeoutMs,
  });
  assertRunSucceeded(cmd, args, result);
  return result;
}

function commandSummary(cmd, args) {
  return `${cmd} (${String(args.length)} arg${args.length === 1 ? "" : "s"})`;
}

function outputByteSummary(result) {
  const stdoutBytes = Buffer.byteLength(String(result.stdout ?? ""), "utf8");
  const stderrBytes = Buffer.byteLength(String(result.stderr ?? ""), "utf8");
  return `stdoutBytes=${String(stdoutBytes)}, stderrBytes=${String(stderrBytes)}`;
}

function assertRunSucceeded(cmd, args, result) {
  if (result.error !== undefined) {
    throw new SmokeGateFailure(
      `${commandSummary(cmd, args)} could not spawn: ${result.error.message}`,
    );
  }
  if (result.outputLimitExceeded === true) {
    throw new SmokeGateFailure(
      `${commandSummary(cmd, args)} exceeded output limit (${outputByteSummary(result)})`,
    );
  }
  if (result.status !== 0) {
    throw new SmokeGateFailure(
      `${commandSummary(cmd, args)} exited ${String(result.status)} ` +
        `(signal=${String(result.signal)}, ${outputByteSummary(result)})`,
    );
  }
}

function installedPackageRoot(projectDir) {
  return join(projectDir, "node_modules", "@oscharko-dev", "keiko");
}

function assertVendoredPayload(projectDir) {
  const roots = [
    join(projectDir, "node_modules"),
    join(installedPackageRoot(projectDir), "node_modules"),
  ];
  const runtimeWorkspaces = Array.isArray(rootManifest.bundleDependencies)
    ? rootManifest.bundleDependencies
    : [];
  for (const name of runtimeWorkspaces) {
    const shortName = name.replace(/^@oscharko-dev\//, "");
    const dist = roots
      .map((root) => join(root, "@oscharko-dev", shortName, "dist"))
      .find((candidate) => existsSync(candidate));
    if (dist === undefined) {
      throw new SmokeGateFailure(
        `registry-installed package missing runtime dependency dist: ${name}`,
      );
    }
    if (readdirSync(dist).length === 0) {
      throw new SmokeGateFailure(
        `registry-installed package has empty runtime dependency dist: ${name}`,
      );
    }
  }
}

async function assertRootImport(projectDir) {
  const moduleUrl = pathToFileURL(join(installedPackageRoot(projectDir), "dist", "index.js")).href;
  const mod = await import(moduleUrl);
  if (mod.SDK_VERSION !== rootManifest.version) {
    throw new SmokeGateFailure(
      `registry-installed root import SDK_VERSION mismatch: ${String(mod.SDK_VERSION)} ` +
        `!= ${rootManifest.version}`,
    );
  }
}

async function assertInstalledRuntime(projectDir, timeoutMs) {
  const bin = join(installedPackageRoot(projectDir), "dist", "cli", "index.js");
  const result = run(process.execPath, [bin, "--version"], timeoutMs, { cwd: projectDir });
  if (!result.stdout.includes(rootManifest.version)) {
    throw new SmokeGateFailure(
      `installed CLI version output did not include ${rootManifest.version} ` +
        `(${outputByteSummary(result)})`,
    );
  }
  run(process.execPath, [bin, "--help"], timeoutMs, { cwd: projectDir });
  assertVendoredPayload(projectDir);
  await assertRootImport(projectDir);
  if (process.argv.includes("--qualify-ui")) {
    await assertPackagedUi(projectDir);
    await assertPackagedLifecycleCommands(projectDir, { packageStart: true });
    console.log("Published UI, package.json start, status, restart and stop passed");
  }
}

function packageSpecParts(spec) {
  const at = spec.lastIndexOf("@");
  if (at <= 0) throw new SmokeGateFailure("registry install smoke package spec names no version.");
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

// One registry read never outlasts this, so the wait keeps its own bound even against a server that
// accepts the connection and never answers.
const REGISTRY_READ_TIMEOUT_MS = 20_000;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

// A registry or CDN may redirect, so redirects are followed by hand: every hop is checked against
// the transport rule before it is requested, and the chain is bounded. One deadline covers the whole
// read, every hop and the final response body, so a late hop never gets a fresh budget.
const REGISTRY_REDIRECTS_MAX = 5;

async function fetchUnderTransportRule(url, init, timeoutMs) {
  const signal = globalThis.AbortSignal.timeout(timeoutMs);
  let target = url;
  for (let hop = 0; hop <= REGISTRY_REDIRECTS_MAX; hop += 1) {
    if (!admittedRegistryUrl(target)) return undefined;
    const response =
      await /* NOSONAR javascript:S9382 -- each hop follows the last */ globalThis.fetch(target, {
        ...init,
        redirect: "manual",
        signal,
      });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || location === null) return response;
    target = new URL(location, target).href;
  }
  return undefined;
}

async function httpStatus(url, method, timeoutMs = REGISTRY_READ_TIMEOUT_MS) {
  try {
    return (await fetchUnderTransportRule(url, { method }, timeoutMs))?.status ?? 0;
  } catch {
    // No answer at all is not npm's propagation lag; the installs report the unreachable registry.
    return 0;
  }
}

// The version's packument; null when the registry answers 404 (not listed yet), undefined when it
// gives no usable answer.
async function readRegistryJson(url, timeoutMs = REGISTRY_READ_TIMEOUT_MS) {
  try {
    const response = await fetchUnderTransportRule(
      url,
      { headers: { accept: "application/vnd.npm.install-v1+json" } },
      timeoutMs,
    );
    if (response === undefined) return undefined;
    if (response.status === 404) return null;
    return response.ok ? await response.json() : undefined;
  } catch {
    // As above: an unreadable packument ends the wait and the installs name the failure.
    return undefined;
  }
}

// Every registry read follows the script's own transport rule: HTTPS, or HTTP on loopback only.
function admittedRegistryUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && registryHostnameIsLoopback(url.hostname))
    );
  } catch {
    // An unparsable URL is not one this check polls; the installs report it.
    return false;
  }
}

// What the registry says about the version's tarball now. Only "unlisted" (the packument does not
// name the version yet) and 404 (the CDN does not serve the named tarball yet) are propagation lag.
// A tag or range has no single tarball to wait for and is left to the installs. Each read gets
// what is left of the wait's deadline, and none starts once it is spent.
async function tarballObservation(registryUrl, spec, readJson, status, remaining) {
  const { name, version } = packageSpecParts(spec);
  if (!EXACT_VERSION.test(version)) return "unpinned";
  const listed = await listedTarball(registryUrl, name, version, readJson, remaining);
  if (listed.observation !== undefined) return listed.observation;
  if (remaining() <= 0) return "deadline";
  return String(await status(listed.tarball, remaining()));
}

// The tarball URL the packument names for the version, or the observation that ends the read.
async function listedTarball(registryUrl, name, version, readJson, remaining) {
  const base = registryUrl.endsWith("/") ? registryUrl : `${registryUrl}/`;
  if (remaining() <= 0) return { observation: "deadline" };
  const packument = await readJson(`${base}${encodeURIComponent(name)}`, remaining());
  if (packument === undefined) return { observation: "unreachable" };
  const tarball = packument?.versions?.[version]?.dist?.tarball;
  if (tarball === undefined) return { observation: "unlisted" };
  if (!admittedRegistryUrl(tarball)) return { observation: "unpollable" };
  return { tarball };
}

const TARBALL_PENDING = new Set(["unlisted", "404"]);

function tarballWaitSettings(overrides) {
  return {
    registryUrl: registry,
    spec: packageSpec,
    readJson: readRegistryJson,
    status: (url, timeoutMs) => httpStatus(url, "HEAD", timeoutMs),
    sleep: (ms) => delay(ms),
    // Monotonic: a wall-clock step on the host neither stretches nor cuts the bound.
    now: () => performance.now(),
    maxWaitMs: TARBALL_SERVED_WAIT_MAX_MS,
    pollMs: TARBALL_SERVED_POLL_MS,
    ...overrides,
  };
}

/**
 * Waits while the registry answers that the version's tarball is not served yet. Every read is a
 * fresh request; the wait, its requests included, is bounded by `maxWaitMs` and fails closed with
 * the last observation. Any other answer ends the wait at once: the installs that follow prove or
 * refuse the package.
 */
async function waitForServedTarball(overrides = {}) {
  const { registryUrl, spec, readJson, status, sleep, now, maxWaitMs, pollMs } =
    tarballWaitSettings(overrides);
  const deadline = now() + maxWaitMs;
  // Whole milliseconds: the monotonic clock is fractional, and a read timeout must be an integer
  // (`AbortSignal.timeout` throws on a fraction). Under one millisecond left is no time left.
  const remaining = () => Math.min(REGISTRY_READ_TIMEOUT_MS, Math.floor(deadline - now()));
  let last = "unlisted";
  for (;;) {
    const observed = await /* NOSONAR javascript:S9382 -- one read per poll */ tarballObservation(
      registryUrl,
      spec,
      readJson,
      status,
      remaining,
    );
    if (observed !== "deadline" && !TARBALL_PENDING.has(observed)) return;
    if (observed !== "deadline") last = observed;
    // A read after the next poll would have no time left inside the bound.
    if (observed === "deadline" || now() + pollMs >= deadline) {
      throw new SmokeGateFailure(
        `registry tarball for ${spec} is not served (last ${last}) ` +
          `after ${String(Math.round(maxWaitMs / 1000))} s.`,
      );
    }
    console.log(`registry-install-smoke: tarball pending for ${spec} (${observed}); retrying.`);
    await sleep(pollMs); // NOSONAR javascript:S9382 -- the poll interval of a bounded wait
  }
}

async function npmSmoke(timeoutMs) {
  const projectDir = mkdtempSync(join(tmpdir(), "keiko-registry-npm-"));
  try {
    writeFileSync(
      join(projectDir, "package.json"),
      JSON.stringify(
        { private: true, type: "module", scripts: { start: "keiko start" } },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(
      join(projectDir, ".npmrc"),
      `registry=${registry}\n` +
        `@oscharko-dev:registry=${registry}\n` +
        `cache=${join(projectDir, ".npm-cache")}\n` +
        "strict-ssl=true\n",
    );
    run(
      "npm",
      ["install", packageSpec, "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional"],
      timeoutMs,
      {
        cwd: projectDir,
        // SECURITY-SHELL-OK: npm-only Windows .cmd compatibility for install smoke; argv is fixed.
        shell: process.platform === "win32",
      },
    );
    await assertInstalledRuntime(projectDir, timeoutMs);
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
}

function writeYarnSmokeManifest(projectDir, yarnLocator) {
  const packageManager = smokeGateYarnPackageManager(yarnLocator);
  writeFileSync(
    join(projectDir, "package.json"),
    JSON.stringify(
      {
        private: true,
        scripts: { start: "keiko start" },
        packageManager,
        devDependencies: {
          [rootManifest.name]: rootManifest.version,
        },
      },
      null,
      2,
    ) + "\n",
  );
}

function writeYarnSmokeConfiguration(projectDir) {
  writeFileSync(
    join(projectDir, YARN_RC_FILENAME),
    [
      "nodeLinker: node-modules",
      "enableGlobalCache: false",
      "enableStrictSsl: true",
      `cacheFolder: "${join(projectDir, ".yarn-cache").replaceAll("\\", "/")}"`,
      `npmRegistryServer: "${registry}"`,
      "npmScopes:",
      "  oscharko-dev:",
      `    npmRegistryServer: "${registry}"`,
      "",
    ].join("\n"),
  );
}

async function runCorepackYarnInstall(projectDir, yarnHome, yarnLocator, installArgs, timeoutMs) {
  return await withCorepackYarnCacheLock(
    yarnLocator,
    async () => {
      await provisionPinnedYarnForSetup(yarnLocator, timeoutMs);
      const env = yarnChildEnv(registry, process.env, yarnHome, yarnLocator);
      return await runAsync("corepack", installArgs, {
        cwd: projectDir,
        env,
        timeout: timeoutMs,
      });
    },
    timeoutMs,
  );
}

async function checkedCorepackYarnInstall(projectDir, yarnHome, yarnLocator, timeoutMs) {
  const installArgs = ["yarn", "install", "--no-immutable", "--mode=skip-build"];
  const result = await runCorepackYarnInstall(
    projectDir,
    yarnHome,
    yarnLocator,
    installArgs,
    timeoutMs,
  );
  assertRunSucceeded("corepack", installArgs, result);
}

async function yarnSmoke(yarnLocator, timeoutMs) {
  const projectDir = mkdtempSync(join(tmpdir(), "keiko-registry-yarn-"));
  const yarnHome = privateYarnHome();
  try {
    writeYarnSmokeManifest(projectDir, yarnLocator);
    writeYarnSmokeConfiguration(projectDir);
    await checkedCorepackYarnInstall(projectDir, yarnHome, yarnLocator, timeoutMs);
    await assertInstalledRuntime(projectDir, timeoutMs);
  } finally {
    rmSync(yarnHome, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
}

async function runRegistryInstallSmokeWithLocator(yarnLocator, waitForTarball) {
  const timeoutMs = registryInstallTimeoutMs();
  assertTlsVerificationEnabled();
  await waitForTarball();
  await npmSmoke(timeoutMs);
  await yarnSmoke(yarnLocator, timeoutMs);

  console.log(`registry-install-smoke: PASS - ${packageSpec} installs from ${registry}.`);
}

export async function runRegistryInstallSmoke() {
  await runRegistryInstallSmokeWithLocator(registryYarnLocator(), waitForServedTarball);
}

// The test entry proves the installs against stubbed installers and never reads a registry over the
// network: the tarball wait has its own suite, its real HTTP path against a loopback registry.
export async function runRegistryInstallSmokeForTest(yarnLocator) {
  await runRegistryInstallSmokeWithLocator(testRegistryYarnLocator(yarnLocator), () =>
    Promise.resolve(),
  );
}

export const registryInstallSmokeInternalsForTest = {
  assertInstalledRuntime,
  assertRegistryTlsVerificationEnabled,
  assertRunSucceeded,
  assertVendoredPayload,
  commandSummary,
  outputByteSummary,
  npmSmoke,
  registryHostnameIsLoopback,
  registryInstallTimeoutMs,
  registryYarnLocator,
  run,
  smokeGateYarnPackageManager,
  testRegistryYarnLocator,
  httpStatus,
  waitForServedTarball,
  writeYarnSmokeConfiguration,
  writeYarnSmokeManifest,
  yarnSmoke,
};

if (startedDirectly(import.meta)) {
  try {
    await runRegistryInstallSmoke();
  } catch (error) {
    if (isSmokeGateFailure(error)) fail(error.message);
    throw error;
  }
}
