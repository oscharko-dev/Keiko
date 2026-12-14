import { afterEach, describe, expect, it, vi } from "vitest";
import { CodingRunLivenessWatches, type CodingRunLivenessState } from "./codingRunLiveness.js";

// #4698 lab audit: a watch ends its work at the run's own time limit even when the timer fires
// early, and every state change re-checks it.
describe("CodingRunLivenessWatches", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function stateAt(clock: { ms: number }, deadlineMs: number | undefined): CodingRunLivenessState {
    const holds = (): boolean => deadlineMs === undefined || clock.ms < deadlineMs;
    return { admits: holds, holds, deadlineMs, now: () => clock.ms };
  }

  it("re-arms a timer that fires before the limit, and ends the work at the limit", async () => {
    vi.useFakeTimers({ now: 0 });
    const watches = new CodingRunLivenessWatches();
    // The run's clock lags the timer's by one millisecond: the first fire comes early.
    const clock = { ms: 0 };
    const watch = watches.watch(stateAt(clock, 100));
    clock.ms = 99;
    await vi.advanceTimersByTimeAsync(100);
    expect(watch.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    clock.ms = 100;
    await vi.advanceTimersByTimeAsync(1);
    expect(watch.signal.aborted).toBe(true);
    expect(watch.admits()).toBe(false);
    expect(watches.open).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends a watch at the state change that ends the run's authority, and releases cleanly", () => {
    vi.useFakeTimers({ now: 0 });
    const watches = new CodingRunLivenessWatches();
    let holds = true;
    const state: CodingRunLivenessState = {
      admits: () => holds,
      holds: () => holds,
      deadlineMs: 1_000,
      now: () => Date.now(),
    };
    const first = watches.watch(state);
    const second = watches.watch(state);
    second.release();
    holds = false;
    watches.check();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(watches.open).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    // A run that already holds nothing ends a new watch at once.
    expect(watches.watch(state).signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
