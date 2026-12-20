import { expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
} from "../../../../../tests/support/property-testing";
import {
  ETA_MAX_RATE_DEVIATION,
  ETA_MIN_FRACTION,
  ETA_MIN_OBSERVED_MS,
  ETA_MIN_READING_GAP_MS,
  ETA_RECENT_WINDOW_MS,
  recordReading,
  remainingMs,
  roundRemaining,
  type RunMeasure,
  type RunReading,
} from "./run-eta";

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

function rate(from: RunReading, to: RunReading): number {
  return (to.done - from.done) / (to.at - from.at);
}

// Restates the rule from its published constants only, so a change to the module's arithmetic
// that lets an estimate through outside the rule turns this red. Rates are read between the
// readings at which the count rose, starting at the first rise.
function expectAllowed(measure: RunMeasure): void {
  const first = measure.readings[0];
  const last = measure.readings.at(-1);
  if (first === undefined || last === undefined) throw new Error("estimate without readings");
  expect(last.at - first.at).toBeGreaterThanOrEqual(ETA_MIN_OBSERVED_MS);
  expect(last.done).toBeGreaterThanOrEqual(measure.total * ETA_MIN_FRACTION);
  expect(last.done).toBeLessThan(measure.total);
  const rises = measure.readings.filter((reading, index) => {
    const before = measure.readings.slice(0, index).reduce((top, r) => Math.max(top, r.done), -1);
    return index > 0 && reading.done > before;
  });
  expect(rises.length).toBeGreaterThanOrEqual(2);
  const from = rises[0];
  const lastRise = rises.at(-1);
  if (from === undefined || lastRise === undefined) throw new Error("estimate without a rate");
  const recent = rises.findLast((r) => r.at <= lastRise.at - ETA_RECENT_WINDOW_MS) ?? from;
  const steady = rate(from, lastRise);
  expect(Math.abs(rate(recent, lastRise) - steady)).toBeLessThanOrEqual(
    steady * ETA_MAX_RATE_DEVIATION + 1e-12,
  );
  const meanGap = (lastRise.at - from.at) / (rises.length - 1);
  expect(last.at - lastRise.at).toBeLessThanOrEqual(
    meanGap * (1 + ETA_MAX_RATE_DEVIATION) + ETA_MIN_READING_GAP_MS + 1e-9,
  );
}

it("shows an estimate only after two minutes, five percent and a steady rate", async () => {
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
      if (ms === undefined || measure === undefined) {
        hidden += 1;
        return;
      }
      shown += 1;
      expect(ms).toBeGreaterThan(0);
      expectAllowed(measure);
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
      every: random.integer(2, 45) * ETA_MIN_READING_GAP_MS,
      phase: random.integer(0, 44) * 1_000,
      batches: random.integer(40, 120),
    }),
    property: ({ batch, every, phase, batches }) => {
      const total = batch * batches;
      let measure: RunMeasure | undefined;
      let rises = 0;
      let previous = 0;
      for (let at = 0; at <= every * batches; at += ETA_MIN_READING_GAP_MS) {
        const done = Math.min(total, batch * Math.floor((at + (phase % every)) / every));
        if (at > 0 && done > previous) rises += 1;
        previous = done;
        measure = recordReading(measure, "doc:search", total, { at, done });
        if (at < ETA_MIN_OBSERVED_MS || done < total * ETA_MIN_FRACTION || done >= total) continue;
        if (rises < 2) continue;
        checked += 1;
        // A plain comparison per reading: thousands of readings per run make `expect` here the
        // test's whole cost, which under coverage instrumentation outran the test timeout.
        const ms = remainingMs(measure);
        const truth = (total - done) / (batch / every);
        if (ms === undefined || !(Math.abs(ms - truth) <= truth * ETA_MAX_RATE_DEVIATION)) {
          expect({ at, done, total, ms, truth }).toBeUndefined();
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
