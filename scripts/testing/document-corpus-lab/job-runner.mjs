// Document corpus lab (#4836): starts one measured job process and classifies how it ended.
//
// Each job runs in its own Node process, so a crash or a runaway cannot take the lab down. The
// child is preloaded with `scripts/lib/peak-rss-reporter.mjs`, which writes the peak resident memory
// on exit and stops the process when it passes the stated limit. A job that sends no progress for
// the stated time is a hang and is stopped; its total duration never makes it one, because a
// healthy large document may keep delivering for longer than the product's per-step bound.
import { clearTimeout, setTimeout } from "node:timers";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CHILD_PATH = join(here, "job-child.mjs");
const PEAK_RSS_REPORTER_PATH = resolve(here, "..", "..", "lib", "peak-rss-reporter.mjs");

export const MEMORY_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
export const NO_PROGRESS_LIMIT_MS = 10 * 60 * 1000;
// Store growth counts as progress only up to this size, so a loop that keeps appending to the store
// without an event still ends as a hang. The largest store of the whole corpus stays far below it.
export const STORE_PROGRESS_LIMIT_BYTES = 4 * 1024 * 1024 * 1024;
// Node's exit code for a top-level await that can never settle: the job's iterator waits on a promise
// nothing will settle, which the server would show as a stall, so it is a hang, not a crash.
const UNSETTLED_AWAIT_EXIT = 13;
const BENCH_ERROR_EXIT = 3;
// The job could not read its spec or write its result: kept equal to LAB_IO_EXIT in job-child.mjs.
const LAB_IO_EXIT = 74;
const STDERR_TAIL_BYTES = 4096;
// The watchdog's own line (scripts/lib/peak-rss-reporter.mjs), whole, with this job's budget and as
// the last thing the killed process wrote, so product text on stderr that merely mentions it cannot
// make a job a memory-limit stop.
export function watchdogStopped(stderrTail, memoryLimitBytes) {
  const budget = String(memoryLimitBytes);
  const line = new RegExp(
    `(?:^|\\n)peak-rss: resident memory \\d+ bytes exceeded the budget of ${budget}; stopping\\n?$`,
    "u",
  );
  return line.test(stderrTail);
}

// The only variables a job inherits: what Node and the OS need to start a process and find a
// temporary folder, plus the path of the digest-checked usearch runtime. Everything else, the
// product's tokenizer switches (KEIKO_LOCAL_KNOWLEDGE_TOKENIZER, KEIKO_QWEN3_TOKENIZER_*) included, stays out, so two machines index alike.
export const INHERITED_ENVIRONMENT = Object.freeze([
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "KEIKO_USEARCH_BINARY_PATH",
]);

function readPeak(path) {
  if (!existsSync(path)) return null;
  const value = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
  return Number.isFinite(value) ? value : null;
}

function readResult(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function overMemory(memoryMarker, peakRssBytes, memoryLimitBytes) {
  return memoryMarker || (peakRssBytes !== null && peakRssBytes > memoryLimitBytes);
}

// Whether the lab itself failed inside the job: a native abort() also exits with 3 on Windows, so
// only the child's own record makes that code ours; 74 is the child's own I/O failure only when it
// said so first, so a product or native exit that happens to use 74 stays the product's.
function labFailedInJob(code, result, labIo) {
  if (code === BENCH_ERROR_EXIT) return result?.benchError !== undefined;
  return code === LAB_IO_EXIT && labIo;
}

// A clean exit: completed with a readable result and peak memory. A child that wrote its result and
// said so but left one the lab cannot read hit the lab's own I/O; one that ended without saying so
// was ended by someone else (the product, once it reached it).
function cleanExit(result, done, peakRssBytes) {
  // A result without the peak memory leaves invariant 5 unchecked: the lab's own failure.
  if (result !== undefined && result.benchError === undefined) {
    return peakRssBytes === null ? "bench-error" : "completed";
  }
  return done ? "bench-error" : "crash";
}

/** How a finished job process is classified; only counts and closed statuses leave it. */
export function classifyExit({
  hung,
  code,
  peakRssBytes,
  memoryMarker,
  result,
  memoryLimitBytes,
  started = true,
  done = false,
  labIo = false,
}) {
  // `started`: the child said it is about to call the product. Silence, an exit or a memory stop
  // before that is the lab's own setup failing, never the product's.
  if (!started) return "bench-error";
  if (hung || code === UNSETTLED_AWAIT_EXIT) return "hang";
  if (overMemory(memoryMarker, peakRssBytes, memoryLimitBytes)) return "memory-limit";
  if (labFailedInJob(code, result, labIo)) return "bench-error";
  if (code === 0) return cleanExit(result, done, peakRssBytes);
  return "crash";
}

/** The job's whole environment: the inherited allowlist and the lab's own settings. */
export function childEnvironment(peakPath, memoryLimitBytes, source = process.env) {
  const inherited = {};
  for (const name of INHERITED_ENVIRONMENT) {
    if (source[name] !== undefined) inherited[name] = source[name];
  }
  return {
    ...inherited,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_PEAK_RSS_FILE: peakPath,
    KEIKO_PEAK_RSS_BUDGET_BYTES: String(memoryLimitBytes),
  };
}

const SYSTEM_TIMERS = { setTimeout, clearTimeout };

/**
 * Total size of the job's store files: it grows while a large PDF is extracted and stored window by
 * window, a stretch in which the product sends no event and no activity line. Null when the folder
 * cannot be read.
 */
export function storeBytes(storeDir) {
  try {
    return readdirSync(storeDir).reduce(
      (total, name) => total + statSync(join(storeDir, name)).size,
      0,
    );
  } catch {
    return null;
  }
}

// Every message from the job restarts the no-progress timer. When it runs out, a store that grew past
// the largest size seen so far, and stays within STORE_PROGRESS_LIMIT_BYTES, counts as progress too;
// a store rewritten in place, shrinking or grown past the limit does not, so a loop that only rewrites
// or keeps appending to it still ends as a hang.
function watchProgress(child, noProgressMs, onHang, { timers, probe }) {
  let timer;
  let largest = probe() ?? 0;
  const grew = () => {
    const now = probe();
    if (now === null || now <= largest || now > STORE_PROGRESS_LIMIT_BYTES) return false;
    largest = now;
    return true;
  };
  const reset = () => {
    timers.clearTimeout(timer);
    timer = timers.setTimeout(expire, noProgressMs);
  };
  function expire() {
    if (grew()) reset();
    else onHang();
  }
  child.on("message", () => {
    grew();
    reset();
  });
  reset();
  return () => timers.clearTimeout(timer);
}

function collectStderrTail(child) {
  let tail = "";
  child.stderr?.on("data", (chunk) => {
    tail = (tail + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES);
  });
  return () => tail;
}

/**
 * Runs one job spec in a child process and resolves with its classified end. The spec's folders
 * are created by the caller; this writes the spec and reads the result, nothing else.
 */
export function spawnJob(spec, options = {}) {
  const {
    jobDir,
    memoryLimitBytes = MEMORY_LIMIT_BYTES,
    noProgressMs = NO_PROGRESS_LIMIT_MS,
    childPath = CHILD_PATH,
    forkImpl = fork,
    now = Date.now,
    timers = SYSTEM_TIMERS,
    storeProbe = storeBytes,
  } = options;
  mkdirSync(jobDir, { recursive: true });
  const specPath = join(jobDir, "spec.json");
  const resultPath = join(jobDir, "result.json");
  const peakPath = join(jobDir, "peak-rss.txt");
  writeFileSync(specPath, JSON.stringify({ ...spec, resultPath }));
  const started = now();
  const child = forkImpl(childPath, [specPath], {
    execArgv: ["--import", pathToFileURL(PEAK_RSS_REPORTER_PATH).href],
    env: childEnvironment(peakPath, memoryLimitBytes),
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });
  return awaitEnd(
    child,
    {
      resultPath,
      peakPath,
      memoryLimitBytes,
      noProgressMs,
      timers,
      probe: () => (spec.storeDir === undefined ? null : storeProbe(spec.storeDir)),
    },
    () => now() - started,
  );
}

// What the job said about itself: `indexing` right before it calls the product, `done` once its
// result was written, `lab-io` before it exits because its own I/O failed.
function trackLifecycle(child) {
  const state = { hung: false, started: false, done: false, labIo: false };
  child.on("message", (message) => {
    if (message?.type === "indexing") state.started = true;
    if (message?.type === "done") state.done = true;
    if (message?.type === "lab-io") state.labIo = true;
  });
  return state;
}

function classifyFinished(code, state, { limits, stderrTail, elapsed }) {
  const peakRssBytes = readPeak(limits.peakPath);
  const result = readResult(limits.resultPath);
  const status = classifyExit({
    ...state,
    code,
    peakRssBytes,
    memoryMarker: watchdogStopped(stderrTail(), limits.memoryLimitBytes),
    result,
    memoryLimitBytes: limits.memoryLimitBytes,
  });
  const kept = status === "completed" ? result : undefined;
  return { status, exitCode: code, result: kept, peakRssBytes, durationMs: elapsed() };
}

function awaitEnd(child, limits, elapsed) {
  const { noProgressMs, timers, probe } = limits;
  return new Promise((resolvePromise) => {
    let settled = false;
    const state = trackLifecycle(child);
    const stderrTail = collectStderrTail(child);
    const onHang = () => {
      state.hung = true;
      child.kill("SIGKILL");
    };
    const stopWatch = watchProgress(child, noProgressMs, onHang, { timers, probe });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      stopWatch();
      try {
        resolvePromise(classifyFinished(code, state, { limits, stderrTail, elapsed }));
      } catch {
        // The lab could not read what the job left (a locked or vanished file): its own failure.
        const durationMs = elapsed();
        resolvePromise({ status: "bench-error", exitCode: code, peakRssBytes: null, durationMs });
      }
    };
    // `close` comes after the child's streams have ended, so the stderr tail is complete. A process
    // that could not even start ends through `error` before it could send `indexing`.
    child.on("close", finish);
    child.on("error", () => finish(null));
  });
}
