import { vi } from "vitest";

/**
 * A `sleep` that moves the monotonic clock instead of waiting for it. A sleep that only resolves at
 * once leaves a poll with a time budget spinning on the real clock until the whole budget passed.
 * The caller restores the clock with `vi.useRealTimers()`.
 */
export function virtualSleep(): (ms: number) => Promise<void> {
  vi.useFakeTimers({ toFake: ["performance"] });
  return (ms) => {
    vi.advanceTimersByTime(ms);
    return Promise.resolve();
  };
}
