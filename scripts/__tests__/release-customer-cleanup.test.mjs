import { describe, expect, it, vi } from "vitest";
import { cleanupDefects, cleanupSummary, median } from "../testing/release-lab/cleanup-summary.mjs";
import { assertBusy, busyShare, onBusyMachine } from "../testing/release-lab/customer-load.mjs";
import {
  descendants,
  livedMs,
  parseMacProcess,
  parseProcess,
  RunProcesses,
} from "../testing/release-lab/customer-processes.mjs";

const entry = (pid, parent, name, created = String(pid)) => ({ pid, parent, created, name });
const server = entry(10, 1, "node.exe");
const helper = entry(20, 10, "keiko-runtime-supervisor.exe");
const runtime = entry(30, 20, "opencode.exe");

describe("Windows process table", () => {
  it("reads one line per process and skips anything else", () => {
    expect(parseProcess("30 20 638000 opencode.exe\r")).toEqual(
      entry(30, 20, "opencode.exe", "638000"),
    );
    expect(parseProcess("0 0  System Idle Process")).toEqual(
      entry(0, 0, "System Idle Process", ""),
    );
    expect(parseProcess("keiko-process-table-end")).toBeUndefined();
  });

  it("reads the macOS table, whose programs are paths and may contain spaces", () => {
    const read = parseMacProcess(
      "  812     1 Tue Dec  2 08:11:17 2026     /Users/lab/My Files/opencode",
    );
    expect(read).toEqual({
      pid: 812,
      parent: 1,
      created: String(new Date(2026, 11, 2, 8, 11, 17).getTime()),
      name: "opencode",
    });
    expect(parseMacProcess("keiko-process-table-end")).toBeUndefined();
  });

  it("follows the parent chain and never adopts a child older than its parent", () => {
    const reused = entry(40, 30, "older.exe", "5");
    const found = [...descendants([runtime, reused, helper, server], [server]).values()];
    expect(found).toEqual([helper, runtime]);
  });
});

describe("the busy machine", () => {
  it("counts only a machine without processor time left as busy", () => {
    const share = (total, idle) => busyShare({ total: 100, idle: 50 }, { total, idle });
    expect(share(200, 60)).toBeCloseTo(0.9);
    expect(share(100, 50)).toBe(0);
    expect(() => assertBusy(share(200, 60))).not.toThrow();
    expect(() => assertBusy(share(200, 80))).toThrow("only 70 % busy");
  });

  it("judges the machine after the exercise and hides no failure of it", async () => {
    const exercise = vi.fn();
    const qualify = vi.fn();
    await onBusyMachine(exercise, qualify);
    expect(exercise).toHaveBeenCalledOnce();
    expect(qualify).toHaveBeenCalledWith(expect.any(Number));
    const failure = new Error("the exercise broke");
    await expect(onBusyMachine(() => Promise.reject(failure), qualify)).rejects.toBe(failure);
    expect(qualify).toHaveBeenCalledOnce();
  });
});

describe("processes of one run", () => {
  it("ignores what ran before and the server's own tools after the event", () => {
    const earlier = entry(15, 10, "git.exe");
    const run = new RunProcesses(10, [server, earlier]);
    run.observe([server, earlier, helper, runtime], 100);
    expect(run.goneAt).toBeUndefined();
    expect(run.live([server, earlier, helper, runtime])).toEqual([helper, runtime]);
    run.freeze();
    const cleanupTool = entry(50, 10, "taskkill.exe");
    const lateChild = entry(60, 30, "node.exe");
    run.observe([server, helper, runtime, cleanupTool, lateChild], 200);
    expect(run.live([server, cleanupTool, lateChild])).toEqual([lateChild]);
    run.observe([server, cleanupTool], 300);
    run.observe([server], 400);
    expect(run.goneAt).toBe(300);
    run.observe([server, lateChild], 500);
    expect(run.goneAt).toBeUndefined();
  });

  it("keeps a child that outlives a runtime ended before it was listed", () => {
    const run = new RunProcesses(10, [server]);
    run.observe([server, helper, runtime], 100);
    run.freeze();
    const child = entry(40, 30, "git.exe");
    const tool = entry(50, 10, "taskkill.exe");
    run.observe([server, child, tool], 200);
    expect(run.live([server, child, tool])).toEqual([child]);
    const stranger = entry(30, 1, "other.exe", "90");
    const its = entry(60, 30, "other-child.exe", "95");
    run.observe([server, stranger, its], 300);
    expect(run.goneAt).toBe(300);
  });

  it("does not take a reused process id for a leftover", () => {
    const run = new RunProcesses(10, [server]);
    run.observe([server, helper], 100);
    expect(run.live([server, { ...helper, created: "999" }])).toEqual([]);
    expect(run.named([server, helper], "KEIKO-runtime-supervisor.exe")).toEqual(helper);
  });
});

describe("runtime age", () => {
  it("reads the local creation time Windows reports", () => {
    const at = Date.UTC(2026, 11, 22, 7, 0, 1);
    // 08:00:00 on the wall of a machine one hour ahead of UTC, as .NET counts it from year 1.
    const created = String((BigInt(Date.UTC(2026, 11, 22, 8)) + 62_135_596_800_000n) * 10_000n);
    const zone = vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-60);
    expect(livedMs({ created }, at)).toBe(1_000);
    zone.mockRestore();
  });
});

describe("cleanup summary", () => {
  it("reports median, maximum and every repetition without a proven or finished cleanup", () => {
    const row = { reachedEvent: true, helperSeen: true, unproven: false, state: "succeeded" };
    const rows = [
      { ...row, processesGoneMs: 100, acceptsMessageMs: 400 },
      { ...row, processesGoneMs: 900, acceptsMessageMs: 200 },
      { ...row, state: "recovery-required", unproven: true, acceptsMessageMs: 300 },
      { reachedEvent: false, state: "failed", processesGoneMs: 1, acceptsMessageMs: 1 },
      { error: "the run has no process to end" },
    ];
    expect(cleanupSummary(rows)).toEqual({
      repetitions: 5,
      broken: 1,
      endedBeforeEvent: 1,
      ended: [],
      reachedEvent: 3,
      helperSeen: 3,
      runtimeStartedMs: { measured: 0, median: undefined, maximum: undefined },
      runtimeLivedMs: { measured: 0, median: undefined, maximum: undefined },
      processesGoneMs: { measured: 2, median: 500, maximum: 900 },
      acceptsMessageMs: { measured: 3, median: 300, maximum: 400 },
      unproven: 1,
      neverGone: 1,
      neverAccepted: 0,
      states: { succeeded: 2, "recovery-required": 1 },
    });
    expect(median([])).toBeUndefined();
  });

  it("fails a candidate that kept its window closed, not one that only took its time", () => {
    const row = { reachedEvent: true, state: "recovery-required", unproven: true };
    const slow = { ...row, processesGoneMs: 90_000, acceptsMessageMs: 100_000 };
    expect(cleanupDefects(cleanupSummary([slow]))).toEqual([]);
    const closed = { ...row, processesGoneMs: 100, acceptsMessageMs: undefined };
    expect(cleanupDefects(cleanupSummary([slow, closed, { reachedEvent: false }]))).toEqual([
      "1 repetitions ended before the event",
      "1 repetitions accepted no further message",
    ]);
  });
});

describe("the start of the runtime", () => {
  const at = (second) => String(638_000_000_000_000_000n + BigInt(second) * 10_000_000n);
  const probe = entry(19, 10, "keiko-runtime-supervisor.exe", at(1));
  const supervisor = entry(20, 10, "keiko-runtime-supervisor.exe", at(2));
  const inner = entry(21, 20, "keiko-runtime-supervisor.exe", at(4));
  const started = entry(30, 21, "opencode.exe", at(5));
  const [HELPER, RUNTIME] = [supervisor.name, started.name];
  const seen = (...entries) => {
    const processes = new RunProcesses(10, [{ ...server, created: at(0) }]);
    processes.observe([{ ...server, created: at(0) }, ...entries], 1);
    return processes.startedAfterMs(HELPER, RUNTIME);
  };

  it("counts from its own supervisor, not from the probe before it", () => {
    expect(seen(probe, supervisor, inner, started)).toBe(3_000);
    expect(seen(probe, supervisor, { ...started, parent: 20 })).toBe(3_000);
  });

  it("names no time without a supervisor above it", () => {
    expect(seen(probe, entry(30, 10, "opencode.exe", at(5)))).toBeUndefined();
    expect(seen(supervisor)).toBeUndefined();
  });
});
