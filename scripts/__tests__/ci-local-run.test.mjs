import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnavailableHereError } from "../lib/ci-local/expressions.mjs";
import { releaseLock, takeLock } from "../lib/ci-local/lock.mjs";
import { exitCode, logTail, renderReport, summarize } from "../lib/ci-local/report.mjs";
import {
  availableMemory,
  containerBudget,
  LEAST_MACHINE_BYTES,
  LoadMonitor,
  neededMemory,
  openFiles,
  RUNNER_MEMORY_BYTES,
} from "../lib/ci-local/resources.mjs";
import { LocalRun } from "../lib/ci-local/run.mjs";
import { NOT_SELECTED, triggeredWorkflows } from "../lib/ci-local/plan.mjs";
import { readOptions, selection, unanswered, wholeNames } from "../ci-local.mjs";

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
let before;

beforeEach(() => {
  before = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  directory = mkdtempSync(join(tmpdir(), "ci-local-run-"));
});

afterEach(() => {
  vi.restoreAllMocks();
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
    limits: { parallel: 4, containerMemory: 64 * GIB },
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
    const timings = {
      "ci.yml/slow": { elapsed: 90 },
      "ci.yml/quick": { elapsed: 10 },
      "ci.yml/after": { elapsed: 1 },
    };
    const { run } = localRun(lane, { timings });
    const jobs = byName(await run.run());
    expect(lane.order).toEqual(["scope", "slow", "quick", "after"]);
    expect(jobs["Windows smoke"]).toMatchObject({ reason: "needs Windows" });
    expect(jobs.gate.reason).toBe("waits for windows, not checked here");
    expect(timings["ci.yml/slow"].elapsed).toBe(jobs["Slow suite"].elapsed);
    expect(readFileSync(jobs["Slow suite"].log, "utf8")).toBe("output of slow\n");
  });

  it("tells the load sample which jobs ran, the one that has just ended included", async () => {
    const sampled = [];
    const monitor = {
      admits: (running) => running === 0,
      sample: (ran) => sampled.push(ran),
      started: () => undefined,
    };
    const jobs = await localRun(recordingLane(), { monitor }).run.run();
    const ran = sampled.flat();
    expect(ran).toContain(jobs.find(({ name }) => name === "Slow suite").name);
    expect(sampled.at(-1)).toHaveLength(1);
  });

  it("starts a job of unknown length before a short one", async () => {
    const lane = recordingLane();
    await localRun(lane, { timings: { "ci.yml/slow": { elapsed: 5 } } }).run.run();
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
    expect(jobs["After the slow suite"].result).toBe("skipped");
    expect(jobs["Quick check"].result).toBe("success");
  });

  it("fails only the job whose lane broke", async () => {
    const lane = recordingLane();
    const { execute } = lane;
    lane.execute = (job, log) => {
      if (job.id === "slow") throw new Error("no result");
      return execute(job, log);
    };
    const jobs = byName(await localRun(lane).run.run());
    expect(jobs["Slow suite"]).toMatchObject({ result: "failure", crashed: "no result" });
    expect(jobs["Quick check"].result).toBe("success");
  });

  it("fails only a job whose matrix cannot be read, and says why", async () => {
    const broken = `${WORKFLOW}
  matrix:
    name: Matrix
    needs: slow
    if: "!cancelled()"
    strategy: { matrix: { os: "\${{ fromJSON(needs.slow.outputs.list) }}" } }
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`;
    const change = { action: "synchronize", baseRef: "dev", paths: ["a.ts"] };
    const workflows = triggeredWorkflows({ "ci.yml": broken }, change);
    const { run, printed } = localRun(recordingLane({ slow: "failure" }), { workflows });
    const jobs = await run.run();
    expect(byName(jobs).Matrix).toMatchObject({ result: "failure" });
    expect(byName(jobs)["Quick check"].result).toBe("success");
    expect(printed.join("\n")).toMatch(/✘ Matrix: .*JSON/u);
    expect(exitCode(summarize(jobs))).toBe(1);
  });

  it("ends as soon as its last job has ended", async () => {
    await localRun(recordingLane()).run.run();
    const timers = process.getActiveResourcesInfo().filter((name) => name === "Timeout");
    expect(timers.length).toBeLessThanOrEqual(before);
  });

  it("starts next to a job only what fits into Docker's memory, a smaller one first", async () => {
    const known = (memory) => ({ elapsed: 1, memory: memory * GIB });
    const timings = { "ci.yml/slow": known(8), "ci.yml/quick": known(4) };
    const lane = recordingLane();
    let together = 0;
    const execute = lane.execute;
    const running = new Set();
    lane.execute = async (job, log) => {
      running.add(job.id);
      together = Math.max(together, running.size);
      const answer = await execute(job, log);
      running.delete(job.id);
      return answer;
    };
    const small = { parallel: 4, containerMemory: 14 * GIB };
    await localRun(lane, { timings: { ...timings }, limits: small }).run.run();
    expect(together).toBe(1);
    const enough = { parallel: 4, containerMemory: 15 * GIB };
    await localRun(lane, { timings: { ...timings }, limits: enough }).run.run();
    expect(together).toBe(2);
  });

  it("does not count a macOS job in Docker's memory", async () => {
    const jobs = (first, second) => ({
      first: { "runs-on": first, steps: [{ run: "true" }] },
      second: { "runs-on": second, steps: [{ run: "true" }] },
    });
    const change = { action: "synchronize", baseRef: "dev", paths: ["a.ts"] };
    const limits = { parallel: 4, containerMemory: 20 * GIB };
    for (const order of [
      ["macos-latest", "ubuntu-latest"],
      ["ubuntu-latest", "macos-latest"],
    ]) {
      const file = JSON.stringify({ on: { pull_request: {} }, jobs: jobs(...order) });
      const workflows = triggeredWorkflows({ "w.yml": file }, change);
      let running = 0;
      let together = 0;
      const lane = {
        execute: async () => {
          running += 1;
          together = Math.max(together, running);
          await new Promise((done) => setImmediate(done));
          running -= 1;
          return { result: "success", outputs: {}, steps: [] };
        },
      };
      await localRun(lane, { workflows, limits, lanes: { linux: lane, macos: lane } }).run.run();
      expect(together).toBe(2);
    }
  });

  it("keeps the highest use of a job, and trusts none of one that ended without an answer", async () => {
    const timings = {
      "ci.yml/quick": { elapsed: 1, memory: 9 },
      "ci.yml/slow": { elapsed: 1, memory: 9 },
    };
    const lane = recordingLane();
    const execute = lane.execute;
    lane.execute = async (job, log) => {
      const answer = { ...(await execute(job, log)), memory: 7 };
      return job.id === "slow" ? { result: "failure", steps: [], crashed: "code 137" } : answer;
    };
    await localRun(lane, { timings }).run.run();
    expect(timings["ci.yml/quick"].memory).toBe(9);
    expect(timings["ci.yml/slow"]).toBeUndefined();
  });

  it("remembers what a green job used, and nothing of one that failed", async () => {
    const timings = {};
    const lane = recordingLane({ slow: "failure" });
    const execute = lane.execute;
    lane.execute = async (job, log) => ({ ...(await execute(job, log)), memory: 7 });
    await localRun(lane, { timings }).run.run();
    expect(timings["ci.yml/quick"].memory).toBe(7);
    expect(timings["ci.yml/slow"]).toBeUndefined();
  });

  it("does not call a job failed that this machine could not start", async () => {
    const lane = {
      execute: () => Promise.reject(new UnavailableHereError("a Node.js release")),
    };
    const { run, printed } = localRun(lane);
    const jobs = await run.run();
    expect(byName(jobs).scope.reason).toContain("a Node.js release");
    expect(printed.join("\n")).toContain("– scope: not checked here");
    expect(exitCode(summarize(jobs))).toBe(2);
  });

  it("tells the monitor about every start", async () => {
    const started = vi.fn();
    const monitor = { admits: () => true, sample: () => undefined, started };
    await localRun(recordingLane(), { monitor }).run.run();
    expect(started).toHaveBeenCalledTimes(4);
  });

  it("ends with the reason when a log cannot be written", async () => {
    const { run } = localRun(recordingLane(), { directory: join(directory, "gone") });
    await expect(run.run()).rejects.toThrow("ENOENT");
  });

  it("does not run what the caller left out, nor what depends on it", async () => {
    const lane = recordingLane();
    const selects = ({ id }) => ["scope", "quick"].includes(id);
    const jobs = byName(await localRun(lane, { selects }).run.run());
    expect(lane.order).toEqual(["scope", "quick"]);
    expect(jobs["Slow suite"].reason).toBe("not selected for this run");
    expect(jobs["After the slow suite"].reason).toBe("waits for slow, not checked here");
  });
});

describe("a run narrowed with --job", () => {
  const change = { action: "synchronize", baseRef: "dev", paths: ["a.ts"] };
  const workflows = triggeredWorkflows({ "ci.yml": WORKFLOW }, change);
  const planOf = async () => localRun(recordingLane()).run.run();

  it("runs the named job with everything it needs and lists the rest", async () => {
    const selects = selection(["after the"], await planOf(), workflows);
    const lane = recordingLane();
    const jobs = await localRun(lane, { selects }).run.run();
    expect(lane.order).toEqual(["scope", "slow", "after"]);
    expect(jobs).toHaveLength(6);
  });

  it("lists every job even when nothing could run", async () => {
    const jobs = await localRun(recordingLane(), { selects: () => false }).run.run();
    expect(jobs).toHaveLength(6);
  });

  it("refuses a name no job has", async () => {
    const plan = await planOf();
    expect(() => selection(["slow", "typo"], plan, workflows)).toThrow('"typo"');
  });

  it("runs every leg of a named job whose condition only the change decides", () => {
    const skipped = { id: "qualify", key: "ci.yml/qualify", name: "qualify", result: "skipped" };
    const jobs = [{ file: "ci.yml", definition: { jobs: { qualify: {}, other: {} } } }];
    const selects = selection(["qualify"], [skipped], jobs);
    expect(selects({ id: "qualify", key: "ci.yml/qualify/macos" })).toBe(true);
    expect(selects({ id: "other", key: "ci.yml/other" })).toBe(false);
  });

  it("reports a chosen name the change scope left without a job", async () => {
    const jobs = await planOf();
    expect(unanswered(["slow"], jobs)).toEqual([]);
    expect(unanswered(["(macos-latest, install)"], jobs)[0].reason).toContain("change scope");
    for (const job of jobs) job.reason = NOT_SELECTED;
    expect(unanswered(["slow"], jobs)).toHaveLength(1);
  });

  it("reads a job's whole name as that job only", async () => {
    const plan = [...(await planOf()), { id: "suite", key: "ci.yml/suite", name: "gate suite" }];
    expect(wholeNames(["gate", "suite"], plan)).toEqual(["=gate", "suite"]);
    const onlyGate = selection(wholeNames(["gate"], plan), plan, workflows);
    const names = plan.filter(onlyGate).map(({ name }) => name);
    expect(names).toContain("gate");
    expect(names).not.toContain("gate suite");
  });

  it("selects everything without --job", () => {
    expect(selection([], [], [])({ id: "ui" })).toBe(true);
  });
});

describe("the progress line", () => {
  it("does not mark a partly checked job as passed", async () => {
    const steps = [{ name: "CodeQL", outcome: "skipped", unchecked: "the action" }];
    const lane = { execute: async () => ({ result: "success", outputs: {}, steps }) };
    const { run, printed } = localRun(lane);
    await run.run();
    expect(printed).toContain("◐ Slow suite (partly checked)");
    expect(printed.join("\n")).not.toContain("✔");
  });
});

describe("an aborted run", () => {
  it("starts no further job after stop()", async () => {
    const lane = recordingLane();
    const { run, printed } = localRun(lane);
    const execute = lane.execute;
    lane.execute = (job, log) => {
      if (job.id === "scope") run.stop();
      return execute(job, log);
    };
    await run.run();
    expect(lane.order).toEqual(["scope"]);
    expect(printed).toEqual(["▶ scope"]);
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
  const usual = { cpu: 0.812, memory: 0.5, openFiles: 700 };
  const render = (jobs, peak = usual) =>
    renderReport({
      identity: { head: "h", base: "b", tree: "t" },
      jobs,
      elapsed: 90_000,
      peak,
      directory: "/logs",
    });

  it("names the jobs of the busiest span beside the peak, when it knows them", () => {
    const busy = { ...usual, cpuWhile: ["Core quality", "Lint"] };
    expect(render([passed], busy)).toContain("CPU 81 % (while Core quality, Lint), memory 50 %");
    expect(render([passed])).toContain("CPU 81 %, memory 50 %");
  });

  it("calls a run complete only when nothing was left unchecked", () => {
    expect(render([passed])).toContain("PASSED: every job of this pull request ran here.");
    for (const open of [windows, left, partial]) {
      const text = render([passed, open]);
      expect(text).toContain("PASSED HERE, BUT NOT COMPLETE");
      expect(text).not.toContain("PASSED: every job");
    }
  });

  it("lists skipped jobs and does not call a run without any job passed", () => {
    const skipped = { name: "Hotfix", result: "skipped" };
    expect(render([passed, skipped])).toMatch(/SKIPPED .*\n {2}Hotfix\n$/u);
    const text = render([skipped]);
    expect(text).toContain("NOTHING CHECKED");
    expect(text).not.toContain("PASSED");
    expect(exitCode(summarize([skipped]))).toBe(2);
  });

  it("does not call a job passed that only checked out the code", () => {
    const checkout = { name: "checkout", outcome: "success", command: false };
    const scan = { name: "scan", outcome: "skipped", unchecked: "the action x", command: false };
    const only = { ...partial, steps: [checkout, scan] };
    expect(exitCode(summarize([only]))).toBe(2);
    const skipped = { name: "lint", outcome: "skipped", command: true };
    expect(exitCode(summarize([{ ...only, steps: [checkout, scan, skipped] }]))).toBe(2);
    const lint = { name: "lint", outcome: "success", command: true };
    expect(exitCode(summarize([{ ...only, steps: [checkout, scan, lint] }]))).toBe(0);
  });

  it("never lists a job with an unanswered step as passed", () => {
    const text = render([passed, partial]);
    expect(text.split("\nPASSED\n")[1]).toBe("  Lint (1.0 min)\n");
    expect(text).toContain("PARTLY CHECKED (the missing steps are listed above)\n  Scan (1.0 min)");
    expect(summarize([passed, partial])).toMatchObject({ passed: [passed], partial: [partial] });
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
    const text = render([{ ...crashed, log: undefined }]);
    expect(text).not.toContain("undefined");
  });

  it("lists the unchecked steps of a failed job as well", () => {
    const steps = [...failed.steps, { name: "scan", outcome: "skipped", unchecked: "a secret" }];
    expect(render([{ ...failed, steps }])).toContain("NOT CHECKED\n  Tests: scan (a secret)");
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

  // macOS jobs have no processor limit; beside 12 of 16 they reached 96 % on a real Mac.
  it("leaves the containers fewer processors while macOS jobs run beside them", () => {
    const memoryBytes = 40 * GIB;
    const machine = { cpuCount: 16, memoryBytes };
    expect(containerBudget(machine, undefined, true)).toMatchObject({
      processors: 10,
      parallel: 5,
    });
    expect(containerBudget(machine).processors).toBe(12);
    expect(containerBudget({ cpuCount: 4, memoryBytes }, undefined, true).processors).toBe(3);
  });

  it("limits the number of jobs by processors and by request", () => {
    const memoryBytes = 40 * GIB;
    expect(containerBudget({ cpuCount: 16, memoryBytes })).toEqual({
      cpus: 4,
      processors: 12,
      memory: 16 * GIB,
      containerMemory: 36 * GIB,
      parallel: 6,
    });
    expect(containerBudget({ cpuCount: 4, memoryBytes })).toMatchObject({ cpus: 3, parallel: 1 });
    expect(containerBudget({ cpuCount: 16, memoryBytes }, 3).parallel).toBe(3);
    expect(containerBudget({ cpuCount: 16, memoryBytes }, 99).parallel).toBe(6);
  });

  it("never gives all containers together more than 90 % of the processors", () => {
    for (const cpuCount of [2, 4, 10, 12, 16, 24]) {
      const budget = containerBudget({ cpuCount, memoryBytes: LEAST_MACHINE_BYTES });
      expect(budget.parallel).toBeGreaterThanOrEqual(1);
      expect(budget.processors).toBeLessThanOrEqual(cpuCount * 0.9);
      expect(budget.cpus).toBeLessThanOrEqual(budget.processors);
    }
  });

  it("leaves processors of a large machine for what runs beside the containers", () => {
    const share = (cpuCount) =>
      containerBudget({ cpuCount, memoryBytes: LEAST_MACHINE_BYTES }).processors / cpuCount;
    for (const cpuCount of [10, 12, 16, 24, 64]) expect(share(cpuCount)).toBeLessThanOrEqual(0.82);
  });

  it("keeps free what a job used before with a margin, and its limit when that is unknown", () => {
    expect(neededMemory({ memory: 4 * GIB })).toBe(5 * GIB);
    expect(neededMemory({ memory: 1 })).toBe(4 * GIB);
    expect(neededMemory({ memory: 15 * GIB })).toBe(16 * GIB);
    expect(neededMemory({ elapsed: 5 })).toBe(16 * GIB);
    expect(neededMemory(undefined)).toBe(16 * GIB);
  });

  function monitorWith(state) {
    const times = { idle: 0, total: 0 };
    return new LoadMonitor({
      now: () => state.now,
      readCpu: () => {
        times.idle += (1 - state.busy) * 100;
        times.total += 100;
        return { ...times };
      },
      readFiles: () => 42,
      readMemory: () => state.available,
      memoryBytes: 128 * GIB,
    });
  }

  it("starts another job only when the last one has settled and the processors have room", () => {
    const state = { now: 0, busy: 0.2, available: 100 * GIB };
    const monitor = monitorWith(state);
    const sampleAt = (now, busy) => {
      Object.assign(state, { now, busy });
      monitor.sample();
    };
    sampleAt(5_000, 0.2);
    monitor.started();
    expect(monitor.admits(0, 4, GIB)).toBe(true);
    state.now = 24_999;
    expect(monitor.admits(1, 4, GIB)).toBe(false);
    state.now = 25_000;
    expect(monitor.admits(1, 4, GIB)).toBe(true);
    expect(monitor.admits(4, 4, GIB)).toBe(false);
    sampleAt(30_000, 0.72);
    expect(monitor.admits(1, 4, GIB)).toBe(false);
    // Too soon after the last reading to say anything about the load.
    sampleAt(30_500, 1);
    expect(monitor.peak.cpu).toBeCloseTo(0.72);
    sampleAt(35_000, 0.69);
    expect(monitor.admits(1, 4, GIB)).toBe(true);
    expect(monitor.peak).toMatchObject({ openFiles: 42 });
    expect(monitor.peak.cpu).toBeCloseTo(0.72);
  });

  it("says which jobs ran in the busiest span, and no others", () => {
    const state = { now: 0, busy: 0.5, available: 100 * GIB };
    const monitor = monitorWith(state);
    const sampleAt = (now, busy, running) => {
      Object.assign(state, { now, busy });
      monitor.sample(running);
    };
    sampleAt(5_000, 0.5, ["first"]);
    sampleAt(10_000, 0.96, ["Core quality", "Cross-platform smoke"]);
    sampleAt(15_000, 0.7, ["later"]);
    expect(monitor.peak.cpuWhile).toEqual(["Core quality", "Cross-platform smoke"]);
  });

  it("keeps the names of a span too short to read for the next reading", () => {
    const state = { now: 0, busy: 0.5, available: 100 * GIB };
    const monitor = monitorWith(state);
    state.now = 500;
    monitor.sample(["ended at once"]);
    Object.assign(state, { now: 5_000, busy: 0.96 });
    monitor.sample(["still there"]);
    expect(monitor.peak.cpuWhile).toEqual(["ended at once", "still there"]);
  });

  it("starts another job only when its memory fits below the reserve", () => {
    const state = { now: 0, busy: 0.1, available: 28 * GIB };
    const monitor = monitorWith(state);
    state.now = 60_000;
    monitor.sample();
    expect(monitor.admits(1, 4, 16 * GIB)).toBe(false);
    expect(monitor.admits(1, 4, 15 * GIB)).toBe(true);
    state.available = 30 * GIB;
    monitor.sample();
    expect(monitor.admits(1, 4, 16 * GIB)).toBe(true);
    expect(monitor.peak.memory).toBeCloseTo(100 / 128);
  });

  it("counts what macOS can give back as available memory", () => {
    const report = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                               100.",
      "Pages active:                          900000.",
      "Pages inactive:                           200.",
      "Pages speculative:                         30.",
      "Pages purgeable:                            4.",
    ].join("\n");
    expect(availableMemory("darwin", () => report)).toBe(334 * 16_384);
  });

  it.skipIf(process.platform !== "linux")("reads the available memory of a Linux machine", () => {
    expect(availableMemory("linux")).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")("counts the open files of this machine", () => {
    expect(openFiles()).toBeGreaterThan(0);
    expect(openFiles("win32")).toBe(0);
  });
});

describe("the lock", () => {
  const path = () => join(directory, "run.lock");

  it("lets one run in and is free again afterwards", () => {
    expect(takeLock(path(), "one")).toEqual([]);
    expect(() => takeLock(path(), "two")).toThrow(`process ${String(process.pid)}`);
    releaseLock(path());
    expect(takeLock(path(), "three")).toEqual([]);
    expect(readdirSync(directory)).toEqual(["run.lock"]);
  });

  it("does not take the lock of a process it may not signal", () => {
    takeLock(path(), "other");
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    expect(() => takeLock(path(), "two")).toThrow("still going");
  });

  it("names a lock it cannot read and how to go on", () => {
    writeFileSync(path(), "");
    expect(() => takeLock(path(), "one")).toThrow(`${path()} cannot be read`);
  });

  it("leaves a lock alone that another run took in between", () => {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    takeLock(path(), "killed", pid);
    // The other run is faster: it takes the ended run's lock while this one still looks at its process.
    const real = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementationOnce((...args) => {
      takeLock(path(), "faster");
      return real(...args);
    });
    expect(() => takeLock(path(), "slower")).toThrow(`process ${String(process.pid)}`);
    expect(JSON.parse(readFileSync(path(), "utf8")).runId).toBe("faster");
    expect(readdirSync(directory)).toEqual(["run.lock"]);
  });

  it("names the run that ended without cleaning up", () => {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    takeLock(path(), "killed", pid);
    expect(takeLock(path(), "next", pid)).toEqual(["killed"]);
    // This one was killed as well, before it had removed anything.
    expect(takeLock(path(), "last")).toEqual(["killed", "next"]);
    expect(JSON.parse(readFileSync(path(), "utf8"))).toEqual({
      pid: process.pid,
      runId: "last",
      leftovers: ["killed", "next"],
    });
  });
});

describe("the options", () => {
  it("defaults to the whole pull request against dev", () => {
    expect(readOptions([])).toMatchObject({ base: undefined, jobs: [], list: false });
    expect(readOptions(["--job", "Core"]).jobs).toEqual(["core"]);
    expect(readOptions(["--max-parallel", "3"]).parallel).toBe(3);
  });

  it.each(["0", "x", "100", "-1", "1.5"])("refuses %s parallel jobs", (value) => {
    expect(() => readOptions([`--max-parallel=${value}`])).toThrow("--max-parallel");
  });
});
