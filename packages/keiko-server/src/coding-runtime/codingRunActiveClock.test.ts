import { afterEach, describe, expect, it, vi } from "vitest";
import { armRunExpiry, CodingRunActiveClock } from "./codingRunActiveClock.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

afterEach(() => {
  vi.useRealTimers();
});

function armed(): {
  readonly clock: CodingRunActiveClock;
  readonly signal: AbortSignal;
  readonly aborted: () => number;
} {
  vi.useFakeTimers({ now: 0 });
  const clock = new CodingRunActiveClock();
  const controller = new AbortController();
  const onAborted = vi.fn(() => Promise.resolve());
  armRunExpiry(
    controller,
    (nowMs) => clock.deadlineMs("run", 10 * MINUTE, nowMs),
    () => Date.now(),
    onAborted,
  );
  return { clock, signal: controller.signal, aborted: () => onAborted.mock.calls.length };
}

describe("armRunExpiry (FU-1214-13.1)", () => {
  it("does not abort a run while it is paused, and gives it the rest of its time after", () => {
    const { clock, signal, aborted } = armed();
    vi.advanceTimersByTime(9 * MINUTE);
    clock.pause("run", Date.now());
    vi.advanceTimersByTime(3 * HOUR);
    expect(signal.aborted).toBe(false);
    clock.resume("run", Date.now());

    vi.advanceTimersByTime(MINUTE - 1);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBe(true);
    expect(aborted()).toBe(1);
  });

  it("aborts a run paused for longer than the upper bound", () => {
    const { clock, signal } = armed();
    clock.pause("run", Date.now());
    vi.advanceTimersByTime(25 * HOUR);
    expect(signal.aborted).toBe(true);
  });
});

describe("waiting for a person's decision is not working time", () => {
  it("stops the clock while any tool waits, also beside a pause", () => {
    const clock = new CodingRunActiveClock();
    clock.awaitDecision("run", true, 1 * MINUTE);
    clock.awaitDecision("run", true, 2 * MINUTE);
    clock.awaitDecision("run", false, 3 * MINUTE);
    expect(clock.isStopped("run")).toBe(true);
    clock.pause("run", 4 * MINUTE);
    clock.awaitDecision("run", false, 5 * MINUTE);
    expect(clock.isStopped("run")).toBe(true);
    clock.resume("run", 8 * MINUTE);
    expect(clock.isStopped("run")).toBe(false);
    expect(clock.pausedMs("run", 20 * MINUTE)).toBe(7 * MINUTE);
  });
});
