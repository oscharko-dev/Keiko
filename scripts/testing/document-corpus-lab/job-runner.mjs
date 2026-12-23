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
const BENCH_ERROR_EXIT = 3;
// The job could not read its spec or write its result: kept equal to LAB_IO_EXIT in job-child.mjs.
const LAB_IO_EXIT = 74;
const STDERR_TAIL_BYTES = 4096;
const MEMORY_MARKER = "peak-rss:";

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

/** How a finished job process is classified; only counts and closed statuses leave it. */
export function classifyExit({ hung, code, peakRssBytes, memoryMarker, result, memoryLimitBytes }) {
  if (hung) return "hang";
  if (overMemory(memoryMarker, peakRssBytes, memoryLimitBytes)) return "memory-limit";
  // A native abort() also exits with 3 on Windows: only the child's own setup record makes it ours.
  if (code === BENCH_ERROR_EXIT && result?.benchError !== undefined) return "bench-error";
  if (code === LAB_IO_EXIT) return "bench-error";
  if (code === 0 && result !== undefined && result.benchError === undefined) return "completed";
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
 * Sizes and change times of the job's store files: it grows while a large PDF is extracted and
 * stored window by window, a stretch in which the product sends no event and no activity line.
 * Null when the folder cannot be read.
 */
export function storeSignature(storeDir) {
  try {
    return readdirSync(storeDir)
      .map((name) => {
        const stats = statSync(join(storeDir, name));
        return `${name}:${String(stats.size)}:${String(stats.mtimeMs)}`;
      })
      .sort()
      .join("|");
  } catch {
    return null;
  }
}

// Every message from the job restarts the no-progress timer. When it runs out, a store that changed
// since the last restart counts as progress too: only a job with no message and no store change for
// the whole limit ends as a hang.
function watchProgress(child, noProgressMs, onHang, { timers, probe }) {
  let timer;
  let seen = probe();
  const reset = () => {
    timers.clearTimeout(timer);
    timer = timers.setTimeout(expire, noProgressMs);
  };
  function expire() {
    const now = probe();
    if (now !== null && now !== seen) {
      seen = now;
      reset();
      return;
    }
    onHang();
  }
  child.on("message", () => {
    seen = probe();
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
      probe: () => (spec.storeDir === undefined ? null : storeSignature(spec.storeDir)),
    },
    () => now() - started,
  );
}

function awaitEnd(child, limits, elapsed) {
  const { resultPath, peakPath, memoryLimitBytes, noProgressMs, timers, probe } = limits;
  return new Promise((resolvePromise) => {
    let hung = false;
    let settled = false;
    const stderrTail = collectStderrTail(child);
    const stopWatch = watchProgress(
      child,
      noProgressMs,
      () => {
        hung = true;
        child.kill("SIGKILL");
      },
      { timers, probe },
    );
    const finish = (code) => {
      if (settled) return;
      settled = true;
      stopWatch();
      const peakRssBytes = readPeak(peakPath);
      const result = readResult(resultPath);
      const memoryMarker = stderrTail().includes(MEMORY_MARKER);
      const status = classifyExit({
        hung,
        code,
        peakRssBytes,
        memoryMarker,
        result,
        memoryLimitBytes,
      });
      const kept = status === "completed" ? result : undefined;
      resolvePromise({ status, exitCode: code, result: kept, peakRssBytes, durationMs: elapsed() });
    };
    // `close` comes after the child's streams have ended, so the stderr tail is complete. A process
    // that could not even start ends through `error`, as a crash.
    child.on("close", finish);
    child.on("error", () => finish(null));
  });
}
