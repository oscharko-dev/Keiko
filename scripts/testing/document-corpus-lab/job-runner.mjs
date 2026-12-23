// Document corpus lab (#4836): starts one measured job process and classifies how it ended.
//
// Each job runs in its own Node process, so a crash or a runaway cannot take the lab down. The
// child is preloaded with `scripts/lib/peak-rss-reporter.mjs`, which writes the peak resident memory
// on exit and stops the process when it passes the stated limit. A job that sends no progress for
// the stated time is a hang and is stopped; its total duration never makes it one, because a
// healthy large document may keep delivering for longer than the product's per-step bound.
import { clearTimeout, setTimeout } from "node:timers";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const CHILD_PATH = join(here, "job-child.mjs");
export const PEAK_RSS_REPORTER_PATH = resolve(here, "..", "..", "lib", "peak-rss-reporter.mjs");

export const MEMORY_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
export const NO_PROGRESS_LIMIT_MS = 10 * 60 * 1000;
const BENCH_ERROR_EXIT = 3;
const STDERR_TAIL_BYTES = 4096;
const MEMORY_MARKER = "peak-rss:";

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

/** How a finished job process is classified; only counts and closed statuses leave it. */
export function classifyExit({ hung, code, peakRssBytes, memoryMarker, result, memoryLimitBytes }) {
  if (hung) return "hang";
  if (memoryMarker || (peakRssBytes !== null && peakRssBytes > memoryLimitBytes)) {
    return "memory-limit";
  }
  if (code === BENCH_ERROR_EXIT) return "bench-error";
  if (code === 0 && result !== undefined && result.benchError === undefined) return "completed";
  return "crash";
}

function childEnvironment(peakPath, memoryLimitBytes) {
  return {
    ...process.env,
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_PEAK_RSS_FILE: peakPath,
    KEIKO_PEAK_RSS_BUDGET_BYTES: String(memoryLimitBytes),
  };
}

function watchProgress(child, noProgressMs, onHang) {
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(onHang, noProgressMs);
  };
  child.on("message", reset);
  reset();
  return () => clearTimeout(timer);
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
    { resultPath, peakPath, memoryLimitBytes, noProgressMs },
    () => now() - started,
  );
}

function awaitEnd(child, { resultPath, peakPath, memoryLimitBytes, noProgressMs }, elapsed) {
  return new Promise((resolvePromise) => {
    let hung = false;
    let settled = false;
    const stderrTail = collectStderrTail(child);
    const stopWatch = watchProgress(child, noProgressMs, () => {
      hung = true;
      child.kill("SIGKILL");
    });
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
