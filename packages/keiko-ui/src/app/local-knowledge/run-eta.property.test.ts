import { expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
} from "../../../../../tests/support/property-testing";
import {
  observedLongEnough,
  recordReading,
  remainingMs,
  roundRemaining,
  type RunMeasure,
} from "./run-eta";

// Knowledge Pods, “Rules for long runs”. A change to the estimator must still
// meet what the page promises, even if its internal thresholds change.
const pollMs = 2_000;

interface Series {
  readonly total: number;
  readonly steps: readonly { readonly gap: number; readonly add: number }[];
}

function measureOf(series: Series): RunMeasure | undefined {
  let measure: RunMeasure | undefined;
  let at = 0;
  let done = 0;
  for (const step of series.steps) {
    at += step.gap;
    done = Math.min(series.total, done + step.add);
    measure = recordReading(measure, "doc:search", series.total, { at, done });
  }
  return measure;
}

// A change of counting unit preserves both visibility and time. A shift of the
// clock origin must also leave every estimate unchanged.
function expectSameEstimate(series: Series, ms: number | undefined): void {
  const doubled = measureOf({
    total: 2 * series.total,
    steps: series.steps.map(({ gap, add }) => ({ gap, add: 2 * add })),
  });
  expect(remainingMs(doubled)).toBe(ms);
  const shifted = measureOf({
    ...series,
    steps: series.steps.map(({ gap, add }, index) => ({
      gap: index === 0 ? gap + 90_000 : gap,
      add,
    })),
  });
  expect(remainingMs(shifted)).toBe(ms);
}

it("doubling all counts or shifting the clock preserves the estimate or its absence", async () => {
  const name = "run estimate only under the long-run rules";
  const { runs } = propertySettings({ name });
  let shown = 0;
  let hidden = 0;
  await checkProperty({
    name,
    generate: (random): Series => {
      const total = random.integer(1, 50_000);
      const length = random.integer(1, 160);
      const base = random.integer(0, 40);
      return {
        total,
        steps: Array.from({ length }, () => ({
          gap: random.pick([1_000, 2_000, 2_000, 3_000, 5_000]),
          add: random.chance(0.15) ? random.integer(0, base * 4) : base,
        })),
      };
    },
    property: (series) => {
      const measure = measureOf(series);
      const ms = measure === undefined ? undefined : remainingMs(measure);
      expectSameEstimate(series, ms);
      if (ms === undefined || measure === undefined) {
        hidden += 1;
        return;
      }
      shown += 1;
      expect(ms).toBeGreaterThan(0);
      expect(Number.isFinite(ms)).toBe(true);
      expect(observedLongEnough(measure)).toBeDefined();
    },
  });
  assertFrequencyFloor({
    what: "an estimate shown",
    count: shown,
    runs,
    share: 0.05,
    validatedRuns: 200,
  });
  assertFrequencyFloor({
    what: "an estimate hidden",
    count: hidden,
    runs,
    share: 0.2,
    validatedRuns: 200,
  });
});

it("starts at the first qualifying poll and still hides an earlier or smaller sample", () => {
  const steps = Array.from({ length: 61 }, (_, poll) => ({ gap: pollMs, add: poll === 0 ? 0 : 1 }));
  expect(remainingMs(measureOf({ total: 1_000, steps: steps.slice(0, 60) }))).toBeUndefined();
  expect(remainingMs(measureOf({ total: 1_201, steps }))).toBeUndefined();
  expect(remainingMs(measureOf({ total: 1_200, steps }))).toBe(2_280_000);
});

it("withdraws a steady estimate after a stall or a sustained slowdown", () => {
  const steady = Array.from({ length: 70 }, () => ({ gap: 2_000, add: 10 }));
  const total = 4_000;
  expect(remainingMs(measureOf({ total, steps: steady }))).toBeDefined();
  for (const add of [0, 1, 30]) {
    const changed = Array.from({ length: 30 }, () => ({ gap: 2_000, add }));
    expect(remainingMs(measureOf({ total, steps: [...steady, ...changed] }))).toBeUndefined();
  }
});

it("rounds every span to minutes, quarter hours or hours, never seconds, and never shrinks", async () => {
  const name = "rounded remaining time";
  await checkProperty({
    name,
    generate: (random): readonly [number, number] => {
      const a = random.integer(0, 12 * 3_600_000);
      return [a, a + random.integer(0, 3_600_000)];
    },
    property: ([shorter, longer]) => {
      const span = roundRemaining(shorter);
      if (span.unit === "minutes") {
        expect(span.minutes).toBeGreaterThanOrEqual(1);
        expect(span.minutes).toBeLessThan(60);
      } else if (span.unit === "hours") {
        expect([0, 15, 30, 45]).toContain(span.minutes);
        if (span.hours >= 4) expect(span.minutes).toBe(0);
      } else {
        throw new Error("a remaining time is never under a minute");
      }
      const total = (s: ReturnType<typeof roundRemaining>): number =>
        s.unit === "minutes" ? s.minutes : s.unit === "hours" ? s.hours * 60 + s.minutes : 0;
      expect(total(roundRemaining(longer))).toBeGreaterThanOrEqual(total(span));
    },
  });
});

it("shows the estimate of a steady run whose count advances in batches", async () => {
  const name = "run estimate for batched counts";
  const { runs } = propertySettings({ name });
  let checked = 0;
  await checkProperty({
    name,
    generate: (random): { batch: number; every: number; phase: number; batches: number } => ({
      batch: random.integer(8, 128),
      every: random.integer(2, 45) * pollMs,
      phase: random.integer(0, 44) * 1_000,
      batches: random.integer(40, 120),
    }),
    property: ({ batch, every, phase, batches }) => {
      const total = batch * batches;
      let measure: RunMeasure | undefined;
      let rises = 0;
      let previous = 0;
      for (let at = 0; at <= every * batches; at += pollMs) {
        const done = Math.min(total, batch * Math.floor((at + (phase % every)) / every));
        if (at > 0 && done > previous) rises += 1;
        previous = done;
        measure = recordReading(measure, "doc:search", total, { at, done });
        if (observedLongEnough(measure) === undefined) continue;
        if (rises < 2) continue;
        checked += 1;
        // A plain comparison per reading: thousands of readings per run make `expect` here the
        // test's whole cost, which under coverage instrumentation outran the test timeout.
        const ms = remainingMs(measure);
        const truth = (total - done) / (batch / every);
        if (ms === undefined || !(Math.abs(ms - truth) <= truth / 3)) {
          expect.fail(`Unreliable estimate: ${JSON.stringify({ at, done, total, ms, truth })}`);
        }
      }
    },
  });
  assertFrequencyFloor({
    what: "a batched reading checked",
    count: checked,
    runs,
    share: 1,
    validatedRuns: 200,
  });
});
