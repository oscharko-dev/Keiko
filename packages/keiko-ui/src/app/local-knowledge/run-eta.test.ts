import { describe, expect, it } from "vitest";
import {
  ETA_MIN_OBSERVED_MS,
  ETA_MIN_READING_GAP_MS,
  recordReading,
  remainingMs,
  roundElapsed,
  roundRemaining,
  type RunMeasure,
} from "./run-eta";

const MIN = 60_000;

/** Readings every two seconds at a steady rate, through the production recorder. */
function steady(total: number, perMs: number, spanMs: number, key = "doc:search"): RunMeasure {
  let measure: RunMeasure | undefined;
  for (let at = 0; at <= spanMs; at += ETA_MIN_READING_GAP_MS) {
    measure = recordReading(measure, key, total, { at, done: Math.floor(at * perMs) });
  }
  if (measure === undefined) throw new Error("no readings");
  return measure;
}

describe("remainingMs", () => {
  it("estimates a steady run once two minutes and five percent are seen", () => {
    // 18,400 passages at 10 a second: 3 minutes in, 1,800 done, 16,600 left = 27.7 minutes.
    const measure = steady(18_400, 10 / 1000, 3 * MIN);
    expect(remainingMs(measure)).toBeCloseTo((18_400 - 1_800) / (10 / 1000), -3);
  });

  it("stays hidden before two minutes", () => {
    expect(remainingMs(steady(1_000, 1 / 1000, ETA_MIN_OBSERVED_MS - 2_000))).toBeUndefined();
  });

  it("stays hidden below five percent", () => {
    // 3 minutes at 0.1 a second is 18 of 1,000: under 5 %.
    expect(remainingMs(steady(1_000, 0.1 / 1000, 3 * MIN))).toBeUndefined();
  });

  it("hides again while the rate jumps by more than a third (a stall)", () => {
    let measure = steady(10_000, 10 / 1000, 3 * MIN);
    const last = measure.readings.at(-1);
    if (last === undefined) throw new Error("no readings");
    for (let at = last.at + 2_000; at <= last.at + MIN; at += 2_000) {
      measure = recordReading(measure, measure.key, measure.total, { at, done: last.done });
    }
    expect(remainingMs(measure)).toBeUndefined();
  });

  it("hides again while the rate jumps by more than a third (a burst)", () => {
    let measure = steady(100_000, 10 / 1000, 3 * MIN);
    const last = measure.readings.at(-1);
    if (last === undefined) throw new Error("no readings");
    for (let at = last.at + 2_000; at <= last.at + MIN; at += 2_000) {
      measure = recordReading(measure, measure.key, measure.total, {
        at,
        done: last.done + Math.floor((at - last.at) * (30 / 1000)),
      });
    }
    expect(remainingMs(measure)).toBeUndefined();
  });

  it("is undefined without a measure, a total, or when the step is done", () => {
    expect(remainingMs(undefined)).toBeUndefined();
    expect(remainingMs({ key: "k", total: 0, readings: [{ at: 0, done: 0 }] })).toBeUndefined();
    expect(
      remainingMs({
        key: "k",
        total: 10,
        readings: [
          { at: 0, done: 1 },
          { at: 5 * MIN, done: 10 },
        ],
      }),
    ).toBeUndefined();
  });
});

describe("recordReading", () => {
  it("starts over for another step, another total, or a count that went back", () => {
    const measure = steady(100, 1 / 1000, 10_000);
    expect(recordReading(measure, "other", 100, { at: 20_000, done: 5 }).readings).toHaveLength(1);
    expect(recordReading(measure, measure.key, 200, { at: 20_000, done: 5 }).readings).toHaveLength(
      1,
    );
    expect(recordReading(measure, measure.key, 100, { at: 20_000, done: 0 }).readings).toHaveLength(
      1,
    );
  });

  it("relearns the rate after the clock moves back", () => {
    const before = steady(1000, 1 / 1000, 3 * MIN);
    const restarted = recordReading(before, before.key, before.total, { at: 0, done: 181 });
    expect(remainingMs(restarted)).toBeUndefined();
    const next = recordReading(restarted, before.key, before.total, { at: 2_000, done: 183 });
    expect(next.readings).toEqual([
      { at: 0, done: 181 },
      { at: 2_000, done: 183 },
    ]);
  });

  it("ignores a reading closer than two seconds to the last one", () => {
    const measure = recordReading(undefined, "k", 10, { at: 0, done: 0 });
    expect(recordReading(measure, "k", 10, { at: 1_999, done: 1 })).toBe(measure);
  });
});

describe("roundRemaining and roundElapsed", () => {
  it.each([
    [10_000, { unit: "minutes", minutes: 1 }],
    [25 * MIN, { unit: "minutes", minutes: 25 }],
    [59 * MIN, { unit: "minutes", minutes: 59 }],
    [75 * MIN, { unit: "hours", hours: 1, minutes: 15 }],
    [3 * 60 * MIN + 50 * MIN, { unit: "hours", hours: 3, minutes: 45 }],
    [5 * 60 * MIN + 20 * MIN, { unit: "hours", hours: 5, minutes: 0 }],
  ] as const)("rounds %d ms left to %o", (ms, span) => {
    expect(roundRemaining(ms)).toEqual(span);
  });

  it.each([
    [0, { unit: "under-minute" }],
    [59_999, { unit: "under-minute" }],
    [18 * MIN + 59_000, { unit: "minutes", minutes: 18 }],
    [67 * MIN, { unit: "hours", hours: 1, minutes: 7 }],
  ] as const)("rounds %d ms run down to %o", (ms, span) => {
    expect(roundElapsed(ms)).toEqual(span);
  });
});

describe("remainingMs — a count that advances in batches", () => {
  // The indexer stores passages in batches of 64, so the count the page reads every two seconds
  // stands still between batches and then jumps.
  function batched(
    total: number,
    batch: number,
    everyMs: number,
    spanMs: number,
    phaseMs = 7_000,
  ): RunMeasure {
    let measure: RunMeasure | undefined;
    for (let at = 0; at <= spanMs; at += ETA_MIN_READING_GAP_MS) {
      const done = Math.min(total, batch * Math.floor((at + phaseMs) / everyMs));
      measure = recordReading(measure, "doc:search", total, { at, done });
    }
    if (measure === undefined) throw new Error("no readings");
    return measure;
  }

  it("shows the estimate at every reading once two minutes and five percent are seen", () => {
    // A slow search model: one batch of 64 every 90 seconds. Five percent of 12,800 is ten batches.
    const total = 12_800;
    const perMs = 64 / 90_000;
    for (let span = 16 * MIN; span <= 30 * MIN; span += ETA_MIN_READING_GAP_MS) {
      const measure = batched(total, 64, 90_000, span);
      const last = measure.readings.at(-1);
      if (last === undefined) throw new Error("no readings");
      const truth = (total - last.done) / perMs;
      const ms = remainingMs(measure);
      expect(ms, `after ${String(span)} ms`).toBeDefined();
      expect(Math.abs((ms ?? 0) - truth)).toBeLessThanOrEqual(truth / 3);
    }
  });

  it("still hides it while the batches stop coming", () => {
    const measure = batched(12_800, 64, 90_000, 20 * MIN);
    const last = measure.readings.at(-1);
    if (last === undefined) throw new Error("no readings");
    let stalled = measure;
    for (let at = last.at + 2_000; at <= last.at + 3 * MIN; at += 2_000) {
      stalled = recordReading(stalled, stalled.key, stalled.total, { at, done: last.done });
    }
    expect(remainingMs(stalled)).toBeUndefined();
  });
});
