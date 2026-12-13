import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { NativeRuntimeStartupMemoryAdmission } from "./nativeRuntimeStartupMemoryAdmission.js";

const PHYSICAL_BYTES = 6_400;

function fixture(availableBytes: number): {
  readonly admission: NativeRuntimeStartupMemoryAdmission;
  readonly lines: ServerLogEvent[];
  readonly sample: Mock<() => number>;
  readonly changeAvailable: (next: number) => void;
} {
  const lines: ServerLogEvent[] = [];
  const sample = vi.fn(() => availableBytes);
  const admission = new NativeRuntimeStartupMemoryAdmission({
    physicalBytes: PHYSICAL_BYTES,
    availableBytes: sample,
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

    changeAvailable(1_899);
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
    changeAvailable(1_900);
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
