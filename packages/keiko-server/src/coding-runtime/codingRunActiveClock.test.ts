import { describe, expect, it } from "vitest";
import { CODING_RUN_PAUSE_CREDIT_MAX_MS, CodingRunActiveClock } from "./codingRunActiveClock.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-07-11T12:00:00.000Z");

describe("CodingRunActiveClock (FU-1214-13.1)", () => {
  it("moves a limit by exactly the time the run was paused, a running pause included", () => {
    const clock = new CodingRunActiveClock();
    const limit = T0 + 8 * HOUR;
    clock.pause("run-1", T0 + HOUR);
    expect(clock.deadlineMs("run-1", limit, T0 + 2 * HOUR)).toBe(limit + HOUR);
    clock.pause("run-1", T0 + 2 * HOUR);
    clock.resume("run-1", T0 + 4 * HOUR);
    clock.resume("run-1", T0 + 5 * HOUR);
    expect(clock.deadlineMs("run-1", limit, T0 + 6 * HOUR)).toBe(limit + 3 * HOUR);
    expect(clock.expiresAt("run-1", "2026-07-11T20:00:00.000Z", T0 + 6 * HOUR)).toBe(
      "2026-07-11T23:00:00.000Z",
    );
    expect(clock.deadlineMs("run-2", limit, T0 + 6 * HOUR)).toBe(limit);
  });

  // The limit and the pause are read from one clock, so what the run had left when it paused is
  // what it has when it resumes, whatever the clock did in between.
  it.each([
    ["the computer slept", 9 * HOUR],
    ["the clock was set forwards", 20 * HOUR],
    ["the clock was set backwards", -5 * HOUR],
  ])("leaves the run its remaining time when %s during a pause", (_case, jumpMs) => {
    const clock = new CodingRunActiveClock();
    const limit = T0 + 8 * HOUR;
    clock.pause("run-1", T0 + HOUR);
    const resumedAt = T0 + HOUR + jumpMs;
    clock.resume("run-1", resumedAt);
    expect(clock.deadlineMs("run-1", limit, resumedAt) - resumedAt).toBe(7 * HOUR);
  });

  it("never moves a limit further than its upper bound", () => {
    const clock = new CodingRunActiveClock();
    clock.pause("run-1", T0);
    clock.resume("run-1", T0 + 20 * HOUR);
    clock.pause("run-1", T0 + 21 * HOUR);
    expect(clock.pausedMs("run-1", T0 + 400 * HOUR)).toBe(CODING_RUN_PAUSE_CREDIT_MAX_MS);
  });

  it("forgets a run", () => {
    const clock = new CodingRunActiveClock();
    clock.pause("run-1", T0);
    clock.forget("run-1");
    expect(clock.pausedMs("run-1", T0 + HOUR)).toBe(0);
  });
});
