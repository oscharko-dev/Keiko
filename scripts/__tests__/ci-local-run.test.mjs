import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { exitCode, logTail, renderReport, summarize } from "../lib/ci-local/report.mjs";
import {
  containerBudget,
  LoadMonitor,
  openFiles,
  RUNNER_MEMORY_BYTES,
} from "../lib/ci-local/resources.mjs";
import { LocalRun } from "../lib/ci-local/run.mjs";
import { triggeredWorkflows } from "../lib/ci-local/plan.mjs";
import { readOptions, selection } from "../ci-local.mjs";

const GIB = 1024 ** 3;
const WORKFLOW = `
on: { pull_request: {} }
jobs:
  scope:
    runs-on: ubuntu-latest
    outputs: { wide: x }
    steps: [{ run: "true" }]
  slow:
    name: Slow suite
    needs: scope
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  quick:
    name: Quick check
    needs: scope
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  windows:
    name: Windows smoke
    runs-on: windows-latest
    steps: [{ run: "true" }]
  after:
    name: After the slow suite
    needs: slow
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  gate:
    name: gate
    if: always()
    needs: [slow, windows]
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`;

let directory;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ci-local-run-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** A lane that records what ran at the same time and answers from `results`. */
function recordingLane(results = {}) {
  const lane = { order: [], running: 0, most: 0 };
  lane.execute = async (job, log) => {
    lane.order.push(job.id);
    lane.running += 1;
    lane.most = Math.max(lane.most, lane.running);
    log.write(`output of ${job.id}\n`);
    await Promise.resolve();
    lane.running -= 1;
    const result = results[job.id] ?? "success";
    return { result, outputs: {}, steps: [{ name: "a step", outcome: result }] };
  };
  return lane;
}

function localRun(lane, overrides = {}) {
  const change = { action: "synchronize", baseRef: "dev", paths: ["a.ts"] };
  const printed = [];
  const run = new LocalRun({
    workflows: triggeredWorkflows({ "ci.yml": WORKFLOW }, change),
    environment: {
      contexts: { github: {}, inputs: {}, vars: {} },
      host: { platform: "darwin", arch: "arm64", containerArch: "arm64" },
      readAction: () => "",
    },
    lanes: { linux: lane },
    monitor: { admits: () => true, sample: () => undefined, started: () => undefined },
    parallel: 4,
    directory,
    timings: {},
    selects: () => true,
    print: (line) => printed.push(line),
    ...overrides,
  });
  return { run, printed };
}

function byName(jobs) {
  return Object.fromEntries(jobs.map((job) => [job.name, job]));
}

describe("the scheduler", () => {
  it("starts a job after its needs, the longest known one first", async () => {
    const lane = recordingLane();
    const timings = { "ci.yml/slow": 90, "ci.yml/quick": 10, "ci.yml/after": 1 };
    const { run } = localRun(lane, { timings });
    const jobs = byName(await run.run());
    expect(lane.order).toEqual(["scope", "slow", "quick", "after"]);
    expect(jobs["Windows smoke"]).toMatchObject({ reason: "needs Windows" });
    expect(jobs.gate.reason).toBe("waits for windows, not checked here");
    expect(timings["ci.yml/slow"]).toBe(jobs["Slow suite"].elapsed);
    expect(readFileSync(jobs["Slow suite"].log, "utf8")).toBe("output of slow\n");
  });

  it("starts a job of unknown length before a short one", async () => {
    const lane = recordingLane();
    await localRun(lane, { timings: { "ci.yml/slow": 5 } }).run.run();
    expect(lane.order.slice(0, 3)).toEqual(["scope", "quick", "slow"]);
  });

  it("holds a job back while the machine has no room", async () => {
    const lane = recordingLane();
    const monitor = {
      admits: (running) => running === 0,
      sample: () => undefined,
      started: () => undefined,
    };
    await localRun(lane, { monitor }).run.run();
    expect(lane.most).toBe(1);
    expect(lane.order).toHaveLength(4);
  });

  it("prints the end of a failed job's log and skips what needs it", async () => {
    const lane = recordingLane({ slow: "failure" });
    const { run, printed } = localRun(lane);
    const jobs = byName(await run.run());
    expect(printed).toContain("✘ Slow suite");
    expect(printed).toContain("output of slow");
    expect(jobs["After the slow suite"]).toBeUndefined();
    expect(jobs["Quick check"].result).toBe("success");
  });

  it("does not run what the caller left out, nor what depends on it", async () => {
    const lane = recordingLane();
    const selects = ({ id }) => ["scope", "quick"].includes(id);
    const jobs = byName(await localRun(lane, { selects }).run.run());
    expect(lane.order).toEqual(["scope", "quick"]);
    expect(jobs["Slow suite"].reason).toBe("not selected for this run");
    expect(jobs.after.reason).toBe("waits for slow, not checked here");
  });
});

describe("an aborted run", () => {
  it("starts no further job after stop()", async () => {
    const lane = recordingLane();
    const { run } = localRun(lane);
    const execute = lane.execute;
    lane.execute = (job, log) => {
      if (job.id === "scope") run.stop();
      return execute(job, log);
    };
    await run.run();
    expect(lane.order).toEqual(["scope"]);
  });
});

describe("the report", () => {
  const passed = { name: "Lint", result: "success", elapsed: 60_000, steps: [] };
  const failed = {
    name: "Tests",
    result: "failure",
    elapsed: 30_000,
    log: "/logs/tests.log",
    steps: [
      { name: "install", outcome: "success" },
      { name: "npm test", outcome: "failure" },
    ],
  };
  const windows = { name: "Windows smoke", reason: "needs Windows" };
  const left = { name: "Docs", reason: "not selected for this run" };
  const partial = {
    ...passed,
    name: "Scan",
    steps: [{ name: "upload", outcome: "skipped", unchecked: "the secret X" }],
  };
  const render = (jobs) =>
    renderReport({
      identity: { head: "h", base: "b", tree: "t" },
      jobs,
      elapsed: 90_000,
      peak: { cpu: 0.812, memory: 0.5, openFiles: 700 },
      directory: "/logs",
    });

  it("calls a run complete only when nothing was left unchecked", () => {
    expect(render([passed])).toContain("PASSED: every job of this pull request ran here.");
    for (const open of [windows, left, partial]) {
      const text = render([passed, open]);
      expect(text).toContain("PASSED HERE, BUT NOT COMPLETE");
      expect(text).not.toContain("PASSED: every job");
    }
  });

  it("names the failed step, its log and everything that was not checked", () => {
    const text = render([passed, failed, windows, left, left, partial]);
    expect(text).toContain("RED: 1 job(s) failed.");
    expect(text).toContain("Tests (0.5 min): npm test\n    /logs/tests.log");
    expect(text).toContain("Windows smoke: whole job (needs Windows)");
    expect(text).toContain("2 job(s) not selected for this run");
    expect(text).toContain("Scan: upload (the secret X)");
    expect(text).toContain("CPU 81 %, memory 50 %, 700 open files");
  });

  it("says why a job without a result ended", () => {
    const crashed = { ...failed, steps: [], crashed: "ended with exit code 137" };
    expect(render([crashed])).toContain("Tests (0.5 min): ended with exit code 137");
  });

  it("exits 1 for a failure and 0 otherwise", () => {
    expect(exitCode(summarize([passed, failed]))).toBe(1);
    expect(exitCode(summarize([passed, windows]))).toBe(0);
  });

  it("shows the last lines of a log without colour codes", () => {
    const path = join(directory, "job.log");
    writeFileSync(path, "one\n\u001b[31mtwo\u001b[39m\nthree\n\n");
    expect(logTail(path, 2)).toEqual(["two", "three"]);
  });
});

describe("the load limits", () => {
  it("gives every container the memory of a hosted runner, whatever the machine has", () => {
    for (const memoryBytes of [15 * GIB, 64 * GIB, 115 * GIB]) {
      expect(containerBudget({ cpuCount: 16, memoryBytes }).memory).toBe(RUNNER_MEMORY_BYTES);
    }
  });

  it("limits the number of jobs by memory, by processors and by request", () => {
    expect(containerBudget({ cpuCount: 16, memoryBytes: 115 * GIB }).parallel).toBe(6);
    expect(containerBudget({ cpuCount: 4, memoryBytes: 115 * GIB }).parallel).toBe(1);
    expect(containerBudget({ cpuCount: 16, memoryBytes: 40 * GIB }).parallel).toBe(2);
    expect(containerBudget({ cpuCount: 16, memoryBytes: 115 * GIB }, 3).parallel).toBe(3);
    expect(containerBudget({ cpuCount: 2, memoryBytes: 15 * GIB }, 9)).toMatchObject({
      cpus: 2,
      parallel: 1,
    });
  });

  it("starts another job only when the last one has settled and the processors have room", () => {
    let now = 0;
    const times = { idle: 0, total: 0 };
    const use = (busy) => {
      times.idle += (1 - busy) * 100;
      times.total += 100;
    };
    const monitor = new LoadMonitor({
      now: () => now,
      readCpu: () => ({ ...times }),
      readFiles: () => 42,
    });
    monitor.started();
    use(0.2);
    monitor.sample();
    expect(monitor.admits(0, 4)).toBe(true);
    expect(monitor.admits(1, 4)).toBe(false);
    now = 20_000;
    expect(monitor.admits(1, 4)).toBe(true);
    expect(monitor.admits(4, 4)).toBe(false);
    use(0.8);
    monitor.sample();
    expect(monitor.admits(1, 4)).toBe(false);
    expect(monitor.peak).toMatchObject({ openFiles: 42 });
    expect(monitor.peak.cpu).toBeCloseTo(0.8);
  });

  it.skipIf(process.platform === "win32")("counts the open files of this machine", () => {
    expect(openFiles()).toBeGreaterThan(0);
    expect(openFiles("win32")).toBe(0);
  });
});

describe("the options", () => {
  it("defaults to the whole pull request against dev", () => {
    expect(readOptions([])).toMatchObject({ base: "origin/dev", jobs: [], list: false });
    expect(readOptions(["--max-parallel", "3"]).parallel).toBe(3);
  });

  it.each(["0", "x", "100", "-1", "1.5"])("refuses %s parallel jobs", (value) => {
    expect(() => readOptions([`--max-parallel=${value}`])).toThrow("--max-parallel");
  });

  it("keeps the scope jobs in a narrowed run", () => {
    const { jobs } = readOptions(["--job", "Core"]);
    const selects = selection(jobs);
    expect(selects({ id: "change-scope", name: "Change scope" })).toBe(true);
    expect(selects({ id: "core-quality", name: "Core quality" })).toBe(true);
    expect(selects({ id: "ui", name: "ui" })).toBe(false);
    expect(selection([])({ id: "ui", name: "ui" })).toBe(true);
  });
});
