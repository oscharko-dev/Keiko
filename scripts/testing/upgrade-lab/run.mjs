#!/usr/bin/env node
// Upgrade lab (#4956): proves that a person's data survives the step from an older published Keiko
// version to a newer one. See docs/qa/upgrade-lab.md.
//
//   npm run lab:upgrade -- --from 1.5.15 --from 1.7.2 --to checkout --out <folder>
//
// Exit 0: every item kept. Exit 1: an item was lost (listed in result.json and summary.md).
// Exit 2: the bench itself failed, or its negative control did not prove it; the run does not count.
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { inspect } from "node:util";
import { clearTimeout as clearTimer, setTimeout as setTimer } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { startedDirectly } from "../../lib/started-directly.mjs";
import { reserveLoopbackPort } from "../../lib/smoke-browser-pairing.mjs";
import { adapterFor, compareVersions } from "./adapters/index.mjs";
import {
  BENCH,
  LAB_VERSION,
  flatChecks,
  negativeControlFailure,
  realLosses,
  unreadableFailure,
  renderSummary,
} from "./result.mjs";
import { runStartVersion } from "./scenario.mjs";
import { SEED } from "./seed.mjs";
import { BenchError, benchFailureReason } from "./session/bench-error.mjs";
import { startDenyProxy } from "./session/deny-proxy.mjs";
import { killLiveServers, refuseNewServers } from "./session/keiko-process.mjs";
import { killMockProcesses, startModelMock } from "./session/model-mock.mjs";
import { parseTarget, prepareKeiko } from "./session/prepare.mjs";
import { listingDigest, realFolderHolding, realKeikoFolders } from "./session/real-folders.mjs";
import {
  claimLabOutput,
  labSourceDigest,
  lockLabOutput,
  resetLabFolder,
  writeLabResult,
} from "./session/result-file.mjs";
import { FAILING_STATUSES, STATUSES } from "./verify.mjs";

const LAB_ROOT = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(LAB_ROOT, "..", "..", "..");
const DEFAULT_OUT = join(REPO_ROOT, ".keiko-lab", "upgrade");
// The shared files the verdict also depends on, with the sources of what the model mock and the
// install import; the source digest covers them. A checkout's own packing is named by its commit.
export const SHARED_SOURCES = Object.freeze(
  [
    ["tests", "e2e", "support", "model-mock-server.mjs"],
    ["tests", "e2e", "support", "grounding-accounting-witness.mjs"],
    ["tests", "e2e", "support", "salience-model-mock.mjs"],
    ["packages", "keiko-server", "src", "grounded-prompt.ts"],
    ["packages", "keiko-server", "src", "conversation-prompt.ts"],
    ["packages", "keiko-server", "src", "grounded-answer.ts"],
    ["packages", "keiko-model-gateway", "src", "prompt-token-accounting.ts"],
    ["packages", "keiko-memory-capture", "src", "salience.ts"],
    ["packages", "keiko-memory-capture", "src", "salience-window.ts"],
    ["scripts", "testing", "release-lab", "prepare-artifact.mjs"],
    ["scripts", "testing", "release-lab", "entry-point.mjs"],
    ["scripts", "testing", "release-lab", "windows-command.mjs"],
    ["scripts", "lib", "smoke-browser-pairing.mjs"],
    ["scripts", "lib", "is-main-module.mjs"],
    ["scripts", "lib", "started-directly.mjs"],
  ].map((parts) => join(REPO_ROOT, ...parts)),
);
const USAGE =
  "usage: lab:upgrade --from <version|file.tgz> [--from ...] --to <version|file.tgz|checkout> [--out <folder>] [--no-negative-control]";

const VALUE_FLAGS = Object.freeze({
  "--from": (options, value) => options.from.push(parseTarget(value)),
  "--to": (options, value) => {
    if (options.to !== undefined) throw new BenchError("usage", "--to may be given once");
    options.to = parseTarget(value);
  },
  "--out": (options, value) => {
    options.out = resolve(value);
  },
});

function readFlags(argv) {
  const options = { from: [], to: undefined, out: DEFAULT_OUT, negativeControl: true };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--no-negative-control") {
      options.negativeControl = false;
      continue;
    }
    const value = argv[index + 1];
    if (!Object.hasOwn(VALUE_FLAGS, flag) || value === undefined || value.startsWith("--")) {
      throw new BenchError("usage", USAGE);
    }
    VALUE_FLAGS[flag](options, value);
    index += 1;
  }
  return options;
}

/** Parses the command line; hostile or incomplete input is a usage failure (exit 2). */
export function parseArgs(argv) {
  const options = readFlags(argv);
  if (options.from.length === 0 || options.to === undefined) throw new BenchError("usage", USAGE);
  if (options.from.some((target) => target.from === "checkout"))
    throw new BenchError("usage", "--from takes a published version or a .tgz file");
  if (new Set(options.from.map((target) => target.label)).size !== options.from.length) {
    throw new BenchError("usage", "every --from is a different version");
  }
  if (options.from.some((target) => target.label === options.to.label)) {
    throw new BenchError("usage", "--to is another version than every --from");
  }
  return options;
}

/** A one-segment pattern (`.env`, `*.key`, `.env.*`) as a whole-segment, case-blind regex. */
function segmentPattern(pattern) {
  const source = [...pattern]
    .map((character) => {
      if (character === "*") return ".*";
      if (character === "?") return ".";
      return /[$()+.[\\\]^{|}]/u.test(character) ? `\\${character}` : character;
    })
    .join("");
  return new RegExp(`^${source}$`, "iu");
}

/**
 * Keiko refuses a folder under a tool-state or credential segment (`.claude`, `.keiko`, `.git`,
 * `*.key`, …) as a repository. The bench's repository lives in its output folder, so such an output
 * folder could never prove the repository check: it is refused before anything starts.
 */
export function deniedOutputSegment(out, patterns) {
  const matchers = patterns.filter((pattern) => !/[/\\]/u.test(pattern)).map(segmentPattern);
  return resolve(out)
    .split(sep)
    .find((segment) => matchers.some((matcher) => matcher.test(segment)));
}

async function deniedPatterns() {
  const contracts = pathToFileURL(
    join(REPO_ROOT, "packages", "keiko-contracts", "dist", "sensitive-path-patterns.js"),
  );
  const module = await import(contracts.href);
  return [
    ...module.LOCAL_AUTHORITY_PATH_DENY_PATTERNS,
    ...module.CREDENTIAL_PATH_DENY_PATTERNS,
    ...module.TOOL_STATE_PATH_DENY_PATTERNS,
  ];
}

async function prepareSide(target, out, signal) {
  const preparing = prepareKeiko({ target, out: join(out, "artifacts", target.label), signal });
  running.preparing = preparing;
  try {
    const artifact = await preparing;
    signal.throwIfAborted();
    return { label: target.label, artifact, adapter: adapterFor(artifact.productVersion) };
  } finally {
    running.preparing = undefined;
  }
}

/** The new side reads and uses every item: an adapter that can only seed and read cannot be it. */
async function prepareTarget(target, out, signal) {
  const side = await prepareSide(target, out, signal);
  if (side.adapter.usableAsTarget !== true) {
    throw new BenchError(
      "unsupported-target",
      `Keiko ${side.artifact.productVersion} can be a start version, not the new version`,
    );
  }
  return side;
}

/** An upgrade lab proves steps forward: a start version newer than the new version is refused. */
function refuseDowngrade(sides, to) {
  const newer = sides.find(
    (from) => compareVersions(from.artifact.productVersion, to.artifact.productVersion) > 0,
  );
  if (newer === undefined) return;
  throw new BenchError(
    "unsupported-target",
    `Keiko ${newer.artifact.productVersion} is newer than ${to.artifact.productVersion}: a step back`,
  );
}

/** Fills `state` as it goes, so a failure still reports every start version that finished. */
async function runAll(options, out, services, state, signal) {
  // Reset first, so a failed install leaves no earlier run's sandbox logs behind.
  const root = resetLabFolder(out, "sandboxes");
  const to = await prepareTarget(options.to, out, signal);
  state.to = to;
  const sides = [];
  for (const target of options.from) {
    // One install at a time; cancelling this one must prevent the next.
    sides.push(await prepareSide(target, out, signal)); // NOSONAR javascript:S9382 -- ordered installs
  }
  refuseDowngrade(sides, to);
  for (const from of sides) {
    signal.throwIfAborted();
    const context = {
      from,
      to,
      root,
      mock: services.mock,
      proxyUrl: services.proxy.url,
      // Each port is picked (and released again) right before the first start that uses it.
      reservePort: reserveLoopbackPort,
      negativeControl: options.negativeControl,
      progress: services.progress,
    };
    context.publish = (section) => state.sections.push(section);
    await runStartVersion(context); // NOSONAR typescript:S9382 -- start versions run one after another
  }
}

function resultBody({ to, sections, options, realBefore, realAfter, services, startedAt }) {
  const truncated = realBefore.truncated || realAfter.truncated;
  const unreadable = realBefore.unreadable || realAfter.unreadable;
  return {
    to:
      to === undefined
        ? null
        : {
            label: to.label,
            productVersion: to.artifact.productVersion,
            adapter: to.adapter.id,
            build: to.artifact.build,
          },
    negativeControlRequired: options.negativeControl,
    startVersions: sections,
    losses: realLosses(sections),
    isolation: {
      keychain: "off",
      realKeikoFolders: {
        present: realBefore.present,
        unchanged: truncated || unreadable ? null : realBefore.digest === realAfter.digest,
        truncated,
        unreadable,
      },
    },
    labSourceDigest: labSourceDigest(LAB_ROOT, { extras: SHARED_SOURCES, base: REPO_ROOT }),
    durationMs: Date.now() - startedAt,
    volatile: { refusedOutboundRequests: services.proxy?.attempts() ?? null },
  };
}

/** A real Keiko folder that changed, or that could not be listed or read whole, voids any verdict. */
function realFolderFailure(body) {
  const real = body.isolation.realKeikoFolders;
  if (real.unchanged === false) {
    return new BenchError("real-folder-touched", "a real Keiko folder changed during the run");
  }
  if (real.truncated) {
    return new BenchError(
      "real-folder-unlisted",
      "a real Keiko folder is too large to list whole, so the lab cannot prove it unchanged",
    );
  }
  if (real.unreadable) {
    return new BenchError(
      "real-folder-unlisted",
      "a real Keiko folder could not be read whole, so the lab cannot prove it unchanged",
    );
  }
  return undefined;
}

/**
 * Every failure of the run, the reported one first: a touched real folder, then a failed step, then
 * an unreadable check, then the negative control.
 */
function runFailures(failure, body, sections, options) {
  return [
    realFolderFailure(body),
    failure,
    unreadableFailure(sections),
    negativeControlFailure(sections, options.negativeControl),
  ].filter((entry) => entry !== undefined);
}

function noteFailure(out, error) {
  try {
    appendFileSync(join(out, "bench-error.log"), `${inspect(error, { depth: 6 })}\n`);
  } catch (logError) {
    process.stderr.write(`[upgrade-lab] ${String(error)}\n${String(logError)}\n`);
  }
}

function writeResult(out, { checks, body, failure }) {
  return writeLabResult({
    outDir: out,
    bench: BENCH,
    labVersion: LAB_VERSION,
    checks,
    statuses: STATUSES,
    failingStatuses: FAILING_STATUSES,
    body,
    benchFailure: failure === undefined ? undefined : { reason: benchFailureReason(failure) },
    summary: renderSummary,
  });
}

const SERVICE_STOP_MS = 30_000;

/** `action()`'s promise, or a rejection once `ms` passed; leaves no timer behind. */
async function bounded(action, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimer(() => reject(new Error(`no answer within ${String(ms)} ms`)), ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(action), timeout]);
  } finally {
    clearTimer(timer);
  }
}

/** Kills every server still running and notes how many, and how many kills failed; returns how many. */
function killLeftovers(problems, onKillError) {
  let left;
  let unkilled = 0;
  try {
    left = killLiveServers();
  } catch (error) {
    left = error?.live ?? 1;
    unkilled = error?.errors?.length ?? 1;
    onKillError(error);
  }
  if (left > 0) {
    const termination =
      unkilled === 0 ? "termination requested" : `${String(unkilled)} could not be killed`;
    problems.unshift(`${String(left)} Keiko server(s) still ran after the run; ${termination}`);
  }
  return left;
}

/**
 * Stops the services and kills any Keiko server still running. A server the scenarios did not stop
 * means a stop failed somewhere: it is killed, written to `bench-error.log` and fails the run.
 */
async function stopEverything(services, out, stopMs) {
  const problems = [];
  const note = (what) => (error) =>
    problems.push(`${what} did not stop: ${inspect(error, { depth: 4 })}`);
  const left = killLeftovers(problems, note("a Keiko server"));
  for (const [what, stop] of [
    ["model mock", () => services.mock?.stop()],
    ["proxy", () => services.proxy?.close()],
  ]) {
    // Each service is stopped even when the one before failed, and within a bound; a failed or
    // hanging stop is written down.
    await bounded(stop, stopMs).catch(note(what)); // NOSONAR typescript:S9382 -- one after the other
  }
  // Cleared only now, so an interrupt during the stops still stops the services itself.
  running.services = undefined;
  if (problems.length === 0) return undefined;
  try {
    appendFileSync(join(out, "bench-error.log"), `${problems.join("\n")}\n`);
  } catch (error) {
    process.stderr.write(`[upgrade-lab] ${problems.join("\n")}\n${String(error)}\n`);
  }
  return left > 0
    ? new BenchError("process-left", `${String(left)} Keiko server(s) still ran after the run`)
    : new BenchError("service-stop", "a lab service did not stop");
}

/** The whole run; returns the exit code. A person's error text goes to `bench-error.log`, not into the result. */
export async function main(
  argv,
  { log = (line) => process.stdout.write(`${line}\n`), serviceStopMs = SERVICE_STOP_MS } = {},
) {
  const startedAt = Date.now();
  const options = parseArgs(argv);
  const segment = deniedOutputSegment(options.out, await deniedPatterns());
  if (segment !== undefined)
    throw new BenchError(
      "output-folder",
      `the output folder lies under "${segment}", which Keiko refuses as a repository`,
    );
  const realFolders = realKeikoFolders();
  if (realFolderHolding(options.out, realFolders) !== undefined)
    throw new BenchError("output-folder", "the output folder lies inside a real Keiko folder");
  const out = claimLabOutput(options.out, BENCH);
  const release = lockLabOutput(out, BENCH);
  const cancellation = new globalThis.AbortController();
  const { signal } = cancellation;
  running.release = release;
  running.cancellation = cancellation;
  try {
    return await runLocked({ options, out, log, serviceStopMs, startedAt, realFolders, signal });
  } finally {
    // The interrupt handler holds the mark until its own cleanup ends.
    if (!signal.aborted) {
      running.release = undefined;
      running.cancellation = undefined;
      release();
    }
  }
}

/** The run once its output folder is claimed and marked as in use. */
async function runLocked({ options, out, log, serviceStopMs, startedAt, realFolders, signal }) {
  // A reused output folder keeps its npm artifacts, never an earlier run's verdict or error.
  for (const stale of ["result.json", "summary.md", "bench-error.log"])
    rmSync(join(out, stale), { force: true });
  const realBefore = listingDigest(realFolders);
  const services = {
    proxy: undefined,
    mock: undefined,
    progress: (line) => log(`[upgrade-lab] ${line}`),
  };
  const run = { to: undefined, sections: [] };
  let failure;
  running.services = services;
  try {
    services.proxy = await startDenyProxy();
    signal.throwIfAborted();
    services.mock = await startModelMock({ token: SEED.token, marker: SEED.attachmentMarker });
    signal.throwIfAborted();
    await runAll(options, out, services, run, signal);
  } catch (error) {
    if (!signal.aborted) {
      failure = error;
      writeFileSync(join(out, "bench-error.log"), `${inspect(error, { depth: 6 })}\n`);
    } else if (error !== signal.reason) {
      noteFailure(out, error);
    }
  } finally {
    if (!signal.aborted) {
      const stopFailure = await stopEverything(services, out, serviceStopMs);
      failure ??= stopFailure;
    }
  }
  if (signal.aborted) return 2;
  const realAfter = listingDigest(realFolders);
  const body = resultBody({ ...run, options, realBefore, realAfter, services, startedAt });
  const failures = runFailures(failure, body, run.sections, options);
  const verdict = failures[0];
  // Every failure reaches the log, also those behind the reported one; a failed step is there already.
  for (const entry of failures) if (entry !== failure) noteFailure(out, entry);
  const checks = flatChecks(run.sections);
  const { exitCode } = writeResult(out, { checks, body, failure: verdict });
  log(`[upgrade-lab] exit ${String(exitCode)}: ${join(out, "summary.md")}`);
  return exitCode;
}

// The work of the run in progress, for a crash or interruption to stop.
const running = {
  services: undefined,
  release: undefined,
  cancellation: undefined,
  preparing: undefined,
};
const CRASH_CLEANUP_MS = 10_000;
const FORCED_EXIT_MS = 5_000;

/**
 * Ends with `code`: node exits on its own once nothing runs, and is forced out a moment later when
 * a lab service that did not stop still holds it, so the console output is not cut short.
 */
function endWith(code) {
  process.exitCode = code;
  setTimer(() => process.exit(code), FORCED_EXIT_MS).unref();
}

/**
 * A stray rejection must never end the run with exit 1, which means "an item was lost". Before the
 * exit every Keiko server, the model mock and the proxy are stopped, so none outlives the lab.
 */
function benchCrash(error) {
  return stopAndExit(`bench failure (internal): ${inspect(error, { depth: 4 })}`);
}

/**
 * An interrupted run (Ctrl+C, or a stop request) proves nothing: exit 2. On macOS and Linux the
 * Keiko server runs in its own process group and never hears the signal, so the lab kills it here.
 * A second interrupt while the first one stops the services ends at once, after the kills, still
 * with exit 2. `deps` replaces the process-wide parts in tests.
 */
export function interruptHandler(deps = {}) {
  let stopping = false;
  return (signal) => {
    if (!stopping) {
      stopping = true;
      return stopAndExit(`bench failure (interrupted by ${signal})`, deps);
    }
    const { kill, killMocks, release, exit, write } = { ...stopDefaults(), ...deps };
    write(`[upgrade-lab] interrupted again by ${signal}: ending now\n`);
    killNoted(kill, write);
    killNoted(killMocks, write);
    killNoted(release, write);
    exit(2);
    return undefined;
  };
}

/**
 * Ends a crashed or interrupted run with exit 2. New Keiko servers are refused first, every live one
 * is killed, the model mock and the proxy get a bounded stop, and the servers are killed once more,
 * so one that was spawning while the services stopped cannot outlive the lab. `deps` replaces the
 * process-wide parts in tests.
 */
export async function stopAndExit(message, deps = {}) {
  const { refuse, cancel, kill, killMocks, release, services, preparing, exit, write, waitMs } = {
    ...stopDefaults(),
    ...deps,
  };
  write(`[upgrade-lab] ${message}\n`);
  refuse();
  cancel();
  killNoted(kill, write);
  await Promise.race([
    Promise.allSettled([preparing, stopServices(services)]),
    delay(waitMs, undefined, { ref: false }),
  ]);
  killNoted(kill, write);
  // A mock that was still starting, or whose stop did not finish, is killed too.
  killNoted(killMocks, write);
  killNoted(release, write);
  exit(2);
}

function stopDefaults() {
  const { cancellation, release, services, preparing } = running;
  return {
    refuse: refuseNewServers,
    cancel: () => cancellation?.abort(),
    kill: killLiveServers,
    killMocks: killMockProcesses,
    services,
    preparing,
    release: () => release?.(),
    exit: (code) => process.exit(code),
    write: (line) => process.stderr.write(line),
    waitMs: CRASH_CLEANUP_MS,
  };
}

function stopServices(services) {
  return Promise.allSettled([services?.mock?.stop(), services?.proxy?.close()]);
}

function killNoted(kill, write) {
  try {
    kill();
  } catch (killError) {
    write(`[upgrade-lab] ${inspect(killError, { depth: 4 })}\n`);
  }
}

/** The signals that end a run early: Ctrl+C, a stop request and a closed terminal or console. */
export const INTERRUPT_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"]);

/** Every crash and every interrupt of `proc` ends the run with exit 2, a repeated interrupt too. */
export function installExitHandlers(proc = process, interrupted = interruptHandler()) {
  proc.on("unhandledRejection", benchCrash);
  proc.on("uncaughtException", benchCrash);
  for (const signal of INTERRUPT_SIGNALS) proc.on(signal, interrupted);
}

if (startedDirectly(import.meta)) {
  installExitHandlers();
  main(process.argv.slice(2)).then(
    (code) => {
      if (!running.cancellation?.signal.aborted) endWith(code);
    },
    (error) => {
      if (running.cancellation?.signal.aborted) return;
      process.stderr.write(
        `[upgrade-lab] bench failure (${benchFailureReason(error)}): ${error.message}\n`,
      );
      endWith(2);
    },
  );
}
