import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  LONGEST_MEMORY_HOLD_MS,
  NativeRuntimeStartupMemoryAdmission,
  startupMemoryBudget,
} from "./nativeRuntimeStartupMemoryAdmission.js";
import { deferred } from "../_support.js";
import type { HostMemoryPressure } from "./hostMemoryPressure.js";

const PHYSICAL_BYTES = 6_400;
const GIB = 1024 ** 3;

function fixture(
  availableBytes: number,
  physicalBytes: number = PHYSICAL_BYTES,
  pressure?: () => HostMemoryPressure | undefined,
  warning?: () => Promise<"pressured" | "unknown" | undefined>,
): {
  readonly admission: NativeRuntimeStartupMemoryAdmission;
  readonly lines: ServerLogEvent[];
  readonly sample: Mock<() => number>;
  readonly changeAvailable: (next: number) => void;
} {
  const lines: ServerLogEvent[] = [];
  const sample = vi.fn(() => availableBytes);
  const admission = new NativeRuntimeStartupMemoryAdmission({
    physicalBytes,
    availableBytes: sample,
    ...(pressure === undefined ? {} : { pressure }),
    ...(warning === undefined ? {} : { warning }),
    activityLog: {
      write: (event): void => {
        lines.push(event);
      },
    },
  });
  return {
    admission,
    lines,
    sample,
    changeAvailable: (next): void => {
      availableBytes = next;
    },
  };
}

function admittedRuns(lines: readonly ServerLogEvent[]): readonly string[] {
  return lines.flatMap(({ correlationId, extra }) =>
    correlationId !== undefined && extra?.state === "admitted" ? [correlationId] : [],
  );
}

describe("native startup memory admission", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [5, 3_100],
    [16, 6_400],
  ] as const)(
    "admits %i healthy independent starts within the available host budget",
    async (concurrent, available) => {
      vi.useFakeTimers();
      const { admission, lines } = fixture(available);
      const runIds = Array.from(
        { length: concurrent },
        (_, index) => `coding-run-${String(index + 1)}`,
      );
      const signal = new AbortController().signal;
      const starts = runIds.map((runId) => admission.acquire(runId, signal));
      expect(admittedRuns(lines)).toEqual(runIds);
      const releases = await Promise.all(starts);
      expect(releases.every((release) => release !== undefined)).toBe(true);
      for (const release of releases) release?.();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["16 GiB host with 4 GiB available", 16 * GIB, 4 * GIB],
    ["16 GiB Windows PC with an IDE, a browser and 2 GiB available", 16 * GIB, 2 * GIB],
    ["64 GiB Windows PC with exactly its own share available", 64 * GIB, GIB],
    ["32 GiB MacBook with an IDE open and 6 GiB available", 32 * GIB, 6 * GIB],
    ["128 GiB host with a local model loaded", 128 * GIB, 12 * GIB],
  ] as const)("starts the first run on a %s", async (_label, physical, available) => {
    vi.useFakeTimers();
    const { admission, lines } = fixture(available, physical);
    const release = await admission.acquire("run-only", new AbortController().signal);
    expect(release).toBeDefined();
    expect(admittedRuns(lines)).toEqual(["run-only"]);
    release?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps the per-start need on large hosts and keeps the proportional share on small ones", () => {
    expect(startupMemoryBudget(128 * GIB)).toEqual({
      headroomBytes: 2 * GIB,
      reservationBytes: GIB,
    });
    const small = startupMemoryBudget(16 * GIB);
    expect(small?.headroomBytes).toBe(2 * GIB);
    expect(small?.reservationBytes).toBe(Math.floor((14 * GIB) / 16));
    expect(startupMemoryBudget(PHYSICAL_BYTES)).toEqual({
      headroomBytes: 1_600,
      reservationBytes: 300,
    });
  });

  it("holds a single start only while less than its own share is available", async () => {
    vi.useFakeTimers();
    const { admission, lines, changeAvailable } = fixture(GIB - 1, 32 * GIB);
    const pending = admission.acquire("run-short", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      correlationId: "run-short",
      extra: { state: "queued", reason: "memory-pressure" },
    });
    expect(lines[0]?.extra).not.toHaveProperty("pressure");
    changeAvailable(GIB);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lines.at(-1)).toMatchObject({
      extra: { state: "admitted", waitedMs: 4_000, holdEnded: false },
    });
    (await pending)?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["too little memory", GIB / 4, undefined, "memory-pressure"],
    ["lasting pressure on macOS", 64 * GIB, "pressured", "os-memory-pressure"],
    ["memory that cannot be measured", 0, undefined, "observation-unavailable"],
  ] as const)("starts after the longest hold despite %s", async (_, available, level, reason) => {
    vi.useFakeTimers();
    const { admission, lines } = fixture(
      available,
      16 * GIB,
      level === undefined ? undefined : (): HostMemoryPressure => level,
    );
    const pending = admission.acquire("run-held", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(LONGEST_MEMORY_HOLD_MS - 1_000);
    expect(lines.map(({ extra }) => extra)).toMatchObject([{ state: "queued", reason }]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lines.at(-1)).toMatchObject({
      correlationId: "run-held",
      extra: { state: "admitted", waitedMs: LONGEST_MEMORY_HOLD_MS, holdEnded: true },
    });
    for (const line of lines)
      expectActivityLogProof(
        "coding-runtime.host-memory-admission.line",
        formatActivityLogProofLine(line),
      );
    (await pending)?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps waiting while macOS calls its memory critical, and starts once that is over", async () => {
    vi.useFakeTimers();
    let level: HostMemoryPressure = "critical";
    const { admission, lines } = fixture(64 * GIB, 16 * GIB, () => level);
    const pending = admission.acquire("run-held", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10 * LONGEST_MEMORY_HOLD_MS);
    expect(lines.map(({ extra }) => extra)).toMatchObject([
      { state: "queued", reason: "os-memory-pressure", pressure: "critical" },
    ]);
    level = "pressured";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lines.at(-1)).toMatchObject({ extra: { state: "admitted", holdEnded: true } });
    (await pending)?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets runs held past the longest hold start one after the other, never together", async () => {
    vi.useFakeTimers();
    const { admission, lines } = fixture(GIB / 4, 16 * GIB);
    const signal = new AbortController().signal;
    const first = admission.acquire("run-first", signal);
    const second = admission.acquire("run-second", signal);
    await vi.advanceTimersByTimeAsync(2 * LONGEST_MEMORY_HOLD_MS);
    expect(admittedRuns(lines)).toEqual(["run-first"]);
    expect(lines.at(-1)).toMatchObject({
      correlationId: "run-second",
      extra: { state: "queued", reason: "in-flight-starts" },
    });
    (await first)?.();
    expect(admittedRuns(lines)).toEqual(["run-first", "run-second"]);
    (await second)?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["16 GiB host with 5 GiB available", 16 * GIB, 5 * GIB, 3],
    ["32 GiB MacBook with an IDE open and 6 GiB available", 32 * GIB, 6 * GIB, 4],
    ["128 GiB host with 12 GiB available", 128 * GIB, 12 * GIB, 5],
  ] as const)(
    "admits five parallel starts on a %s as memory allows, in order",
    async (_label, physical, available, fit) => {
      vi.useFakeTimers();
      const { admission, lines } = fixture(available, physical);
      const signal = new AbortController().signal;
      const runIds = [
        "coding-run-1",
        "coding-run-2",
        "coding-run-3",
        "coding-run-4",
        "coding-run-5",
      ];
      const starts = runIds.map((runId) => admission.acquire(runId, signal));
      expect(admittedRuns(lines)).toEqual(runIds.slice(0, fit));
      if (fit < runIds.length)
        expect(lines.at(-1)).toMatchObject({
          correlationId: "coding-run-5",
          extra: { state: "queued", reason: "in-flight-starts" },
        });
      const releases: (() => void)[] = [];
      for (const [index, start] of starts.entries()) {
        if (index >= fit) {
          releases.shift()?.();
          expect(admittedRuns(lines)).toEqual(runIds.slice(0, index + 1));
        }
        const release = await start;
        if (release === undefined) throw new Error("every start is admitted in turn");
        releases.push(release);
      }
      expect(admittedRuns(lines)).toEqual(runIds);
      for (const release of releases) release();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("shares one Windows warning read across starts and admits only live waiters on recovery", async () => {
    vi.useFakeTimers();
    const reading = deferred<"pressured" | undefined>();
    const warning = vi.fn(() => reading.promise).mockResolvedValueOnce("pressured");
    const { admission, lines } = fixture(16 * GIB, 16 * GIB, undefined, warning);
    const controller = new AbortController();
    const first = admission.acquire("run-first", controller.signal);
    const second = admission.acquire("run-second", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(warning).toHaveBeenCalledOnce();
    expect(admittedRuns(lines)).toEqual([]);
    expect(lines.at(-1)).toMatchObject({
      extra: { state: "queued", reason: "os-memory-pressure", pressure: "pressured" },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    expect(await first).toBeUndefined();
    expect(warning).toHaveBeenCalledTimes(2);
    reading.resolve(undefined);
    (await second)?.();
    expect(admittedRuns(lines)).toEqual(["run-second"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, "unknown"] as const)(
    "keeps the Windows byte floor with a missing or unavailable warning (%s)",
    async (level) => {
      vi.useFakeTimers();
      const warning = vi.fn<() => Promise<undefined>>().mockResolvedValue(undefined);
      if (level === "unknown") warning.mockRejectedValue(new Error("unavailable"));
      const { admission, lines } = fixture(1, 16 * GIB, undefined, warning);
      const controller = new AbortController();
      const pending = admission.acquire("run-poor", controller.signal);
      await vi.advanceTimersByTimeAsync(0);
      expect(lines.at(-1)).toMatchObject({
        extra: { state: "queued", reason: "memory-pressure" },
      });
      expect(lines.at(-1)?.extra?.pressure).toBe(level);
      controller.abort();
      expect(await pending).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("ends a sustained Windows warning at the existing single-start hold", async () => {
    vi.useFakeTimers();
    const warning = vi.fn<() => Promise<"pressured">>().mockResolvedValue("pressured");
    const { admission, lines } = fixture(16 * GIB, 16 * GIB, undefined, warning);
    const pending = admission.acquire("run-held", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(LONGEST_MEMORY_HOLD_MS - 1);
    expect(admittedRuns(lines)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(lines.at(-1)).toMatchObject({
      extra: { state: "admitted", pressure: "pressured", holdEnded: true },
    });
    (await pending)?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds every start while the OS reports memory pressure and starts once it eases", async () => {
    vi.useFakeTimers();
    let level: HostMemoryPressure = "pressured";
    const { admission, lines } = fixture(64 * GIB, 128 * GIB, () => level);
    const pending = admission.acquire("run-pressed", new AbortController().signal);
    expect(admittedRuns(lines)).toEqual([]);
    expect(lines.at(-1)).toMatchObject({
      correlationId: "run-pressed",
      extra: { state: "queued", reason: "os-memory-pressure" },
    });
    level = "normal";
    await vi.advanceTimersByTimeAsync(1_000);
    const release = await pending;
    expect(admittedRuns(lines)).toEqual(["run-pressed"]);
    release?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["8 GiB", 8 * GIB],
    ["16 GiB", 16 * GIB],
  ])("starts a run on a %s Mac that keeps little memory free but is not short", async (_, host) => {
    vi.useFakeTimers();
    const { admission, lines } = fixture(GIB, host, () => "normal");
    const release = await admission.acquire("run-only", new AbortController().signal);
    expect(lines.map(({ extra }) => extra)).toMatchObject([
      { state: "admitted", pressure: "normal" },
    ]);
    for (const line of lines)
      expectActivityLogProof(
        "coding-runtime.host-memory-admission.line",
        formatActivityLogProofLine(line),
      );
    release?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts runs one after the other while little memory is free at normal pressure", async () => {
    vi.useFakeTimers();
    const { admission, lines } = fixture(GIB, 16 * GIB, () => "normal");
    const signal = new AbortController().signal;
    const first = await admission.acquire("run-first", signal);
    const second = admission.acquire("run-second", signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(admittedRuns(lines)).toEqual(["run-first"]);
    expect(lines.at(-1)).toMatchObject({
      correlationId: "run-second",
      extra: { state: "queued", reason: "in-flight-starts" },
    });
    first?.();
    expect(admittedRuns(lines)).toEqual(["run-first", "run-second"]);
    (await second)?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["warn or critical pressure", "pressured"],
    ["an unreadable pressure level", undefined],
  ] as const)("holds a start with little free memory at %s", async (_, level) => {
    vi.useFakeTimers();
    const { admission, lines, changeAvailable } = fixture(GIB / 2, 16 * GIB, () => level);
    const controller = new AbortController();
    const pending = admission.acquire("run-short", controller.signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lines).toHaveLength(1);
    // The line tells a real shortage from a level that could not be read.
    expect(lines[0]).toMatchObject({
      extra: {
        state: "queued",
        reason: level === undefined ? "memory-pressure" : "os-memory-pressure",
        pressure: level ?? "unknown",
      },
    });
    changeAvailable(4 * GIB);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(admittedRuns(lines)).toEqual(level === undefined ? ["run-short"] : []);
    controller.abort();
    (await pending)?.();
    if (level !== undefined) {
      expect(lines.at(-1)?.extra).toMatchObject({ state: "cancelled" });
      expect(lines.at(-1)?.extra).not.toHaveProperty("pressure");
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not read OS pressure while the memory is reserved by another start", async () => {
    vi.useFakeTimers();
    const pressure = vi.fn((): HostMemoryPressure => "normal");
    const { admission, lines } = fixture(3 * GIB, 32 * GIB, pressure);
    const signal = new AbortController().signal;
    const release = await admission.acquire("run-first", signal);
    expect(pressure).toHaveBeenCalledTimes(1);
    const second = admission.acquire("run-second", signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pressure).toHaveBeenCalledTimes(1);
    expect(lines.at(-1)).toMatchObject({
      correlationId: "run-second",
      extra: { state: "queued", reason: "in-flight-starts" },
    });
    release?.();
    (await second)?.();
    expect(pressure).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes in-flight starts into account and hands capacity to waiting runs in order", async () => {
    vi.useFakeTimers();
    const { admission, lines } = fixture(1_900);
    const signal = new AbortController().signal;
    const finishFirst = await admission.acquire("run-first", signal);
    const second = admission.acquire("run-second", signal);
    const third = admission.acquire("run-third", signal);
    expect(admittedRuns(lines)).toEqual(["run-first"]);
    expect(lines.at(-1)).toMatchObject({
      correlationId: "run-third",
      extra: { state: "queued", reason: "in-flight-starts", startingCount: 1, waitingCount: 2 },
    });
    finishFirst?.();
    finishFirst?.();
    expect(admittedRuns(lines)).toEqual(["run-first", "run-second"]);
    (await second)?.();
    expect(admittedRuns(lines)).toEqual(["run-first", "run-second", "run-third"]);
    (await third)?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits on unavailable and pressured readings, removes a cancelled start, and resumes", async () => {
    vi.useFakeTimers();
    const { admission, lines, sample, changeAvailable } = fixture(0);
    const stop = new AbortController();
    const observer = { ownerId: "cookie-scope", requestId: "cancelled-request" };
    const cancelled = admission.acquire("run-cancelled", stop.signal, observer);
    const peer = admission.acquire("run-peer", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(admittedRuns(lines)).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      correlationId: "run-cancelled",
      extra: { state: "queued", reason: "observation-unavailable" },
    });
    expect(admission.waitingReason(observer)).toBe("observation-unavailable");

    changeAvailable(299);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lines.at(-1)).toMatchObject({ extra: { state: "queued", reason: "memory-pressure" } });
    sample.mockImplementationOnce(() => {
      throw new Error("fixture memory read failure");
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lines.at(-1)).toMatchObject({
      extra: { state: "queued", reason: "observation-unavailable" },
    });
    expect(admittedRuns(lines)).toEqual([]);
    stop.abort();
    await expect(cancelled).resolves.toBeUndefined();
    expect(admission.waitingReason(observer)).toBeUndefined();
    changeAvailable(300);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(admittedRuns(lines)).toEqual(["run-peer"]);
    (await peer)?.();
    expect(vi.getTimerCount()).toBe(0);
    expect(sample).toHaveBeenCalledTimes(9);
    expect(lines.find(({ extra }) => extra?.state === "cancelled")?.correlationId).toBe(
      "run-cancelled",
    );
    for (const line of lines) {
      expectActivityLogProof(
        "coding-runtime.host-memory-admission.line",
        formatActivityLogProofLine(line),
      );
    }
  });
});
