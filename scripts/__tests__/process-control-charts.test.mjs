import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { seededRandom } from "../instrument-msa.mjs";
import {
  flowSignals,
  phaseRates,
  rateInterval,
  referenceValue,
  runLength,
  walkCusum,
  walkFlow,
} from "../lib/process-control-charts.mjs";
import { PLAN_PATH } from "../lib/process-control-plan.mjs";

// The charts are an instrument: the committed plan is walked over seeded simulated deliveries whose
// defect rate is known, so a chart that no longer sees a rise fails here (the negative control).
const root = resolve(import.meta.dirname, "..", "..");
const plan = JSON.parse(readFileSync(resolve(root, PLAN_PATH), "utf8"));
const [escaped, red, unstable] = plan.characteristics;

const DAY = Date.UTC(2026, 0, 1);
const at = (index) => new Date(DAY + index * 60_000).toISOString();
const opportunity = (count, index) => ({
  at: at(index),
  label: `#${String(index)}`,
  events: Array.from({ length: count }, () => "defect"),
});
const deliver = (counts) => counts.map(opportunity);

function poisson(random, rate) {
  let count = 0;
  for (let product = random(); product > Math.exp(-rate); product *= random()) count += 1;
  return count;
}

const draw = {
  poisson,
  bernoulli: (random, rate) => (random() < rate ? 1 : 0),
};

/** How many opportunities one simulated delivery at `rate` lasts before the chart signals. */
function simulatedRunLength(characteristic, rate, random, horizon = 400) {
  const counts = Array.from({ length: horizon }, () => draw[characteristic.model](random, rate));
  const { points } = walkCusum(characteristic, deliver(counts));
  const first = points.findIndex(({ value }) => value >= characteristic.limit);
  return first === -1 ? counts.length : first + 1;
}

function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

const newestSignals = ({ points }) => points.at(-1).signals;

describe("reference value", () => {
  it("lies between the accepted rate and the rate to detect", () => {
    for (const characteristic of plan.characteristics) {
      const k = referenceValue(characteristic);
      expect(k).toBeGreaterThan(characteristic.accepted);
      expect(k).toBeLessThan(characteristic.detect);
    }
  });

  it("refuses rates that cannot be told apart and an unknown model", () => {
    expect(() => referenceValue({ model: "poisson", accepted: 0.5, detect: 0.5 })).toThrow(
      RangeError,
    );
    expect(() => referenceValue({ model: "poisson", accepted: 0, detect: 0.5 })).toThrow(
      RangeError,
    );
    expect(() => referenceValue({ model: "bernoulli", accepted: 0.5, detect: 1 })).toThrow(
      RangeError,
    );
    expect(() => referenceValue({ model: "normal", accepted: 0.1, detect: 0.2 })).toThrow(
      TypeError,
    );
  });
});

describe("account of one characteristic", () => {
  it("stays silent without defects and never drops below zero", () => {
    const walked = walkCusum(escaped, deliver(Array(200).fill(0)));
    expect(walked).toMatchObject({ value: 0, signal: false, contributors: [] });
  });

  it("signals on a burst and names exactly the opportunities behind it", () => {
    const walked = walkCusum(escaped, deliver([1, 0, 0, 0, 0, 0, 2, 0, 1, 2]));
    expect(walked.signal).toBe(true);
    expect(walked.contributors.map(({ label }) => label)).toEqual(["#6", "#8", "#9"]);
  });

  it("still signals when clean opportunities follow the crossing, and names what crossed", () => {
    const late = walkCusum(escaped, deliver([...Array(6).fill(1), ...Array(40).fill(0), 1]));
    expect(late.value).toBeLessThan(escaped.limit);
    expect(late.signal).toBe(true);
    expect(late.contributors.map(({ label }) => label)).toEqual([
      ...["#0", "#1", "#2", "#3", "#4", "#5"],
      "#46",
    ]);
    // An excursion that stayed below the limit is no part of the alarm.
    const calm = walkCusum(escaped, deliver([1, 1, ...Array(20).fill(0), 1]));
    expect(calm).toMatchObject({ signal: false });
    expect(calm.contributors.map(({ label }) => label)).toEqual(["#22"]);
  });

  it("orders opportunities by time, not by the order they arrive in", () => {
    const forward = deliver([0, 2, 0, 1]);
    expect(walkCusum(escaped, [...forward].reverse())).toEqual(walkCusum(escaped, forward));
  });

  it("starts a gate change at half the limit and never lowers the account", () => {
    const change = { at: at(1) };
    expect(walkCusum(escaped, deliver([0]), [change]).value).toBe(escaped.limit / 2);
    const high = walkCusum(escaped, deliver([3]));
    expect(walkCusum(escaped, deliver([3]), [change]).value).toBe(high.value);
    expect(high.value).toBeGreaterThan(escaped.limit / 2);
  });

  it("needs fewer defects for a signal right after a gate change", () => {
    const counts = [0, 0, 1, 1, 1];
    const change = { at: at(1.5) };
    expect(walkCusum(escaped, deliver(counts)).signal).toBe(false);
    expect(walkCusum(escaped, deliver(counts), [change]).signal).toBe(true);
  });
});

describe("negative control: a simulated rise in defects", () => {
  // Doubled escapes, and the red and unstable shares the plan promises to detect.
  it.each([
    [escaped, 41],
    [red, 108],
    [unstable, 210],
  ])("$id signals within the promised number in nine of ten deliveries", (chart, promised) => {
    const random = seededRandom(4858);
    const lengths = Array.from({ length: 300 }, () =>
      simulatedRunLength(chart, chart.detect, random),
    );
    const caught = lengths.filter((length) => length <= promised).length / lengths.length;
    expect(caught).toBeGreaterThan(0.85);
    expect(runLength(chart, chart.detect).p90).toBeLessThanOrEqual(promised);
  });

  it("finds a rise of unstable runs to 15 % at least as soon as the first plan promised", () => {
    expect(runLength(unstable, 0.15).p90).toBeLessThanOrEqual(109);
  });

  it.each([escaped, red, unstable])("$id rarely signals when nothing got worse", (chart) => {
    const random = seededRandom(4858);
    const lengths = Array.from({ length: 200 }, () =>
      simulatedRunLength(chart, chart.accepted, random),
    );
    expect(median(lengths)).toBeGreaterThan(90);
    expect(runLength(chart, chart.accepted).mean).toBeGreaterThan(150);
  });

  it("does not let the grid move the reference value", () => {
    // Simulated with 60,000 deliveries: 1,570 runs, standard error 6.
    expect(Math.abs(runLength(red, red.accepted).mean / 1570 - 1)).toBeLessThan(0.015);
  });

  it("computes the run length the simulation observes", () => {
    const random = seededRandom(7);
    const lengths = Array.from({ length: 1500 }, () =>
      simulatedRunLength(escaped, 0.5, random, 200),
    );
    const observed = lengths.reduce((sum, length) => sum + length, 0) / lengths.length;
    expect(Math.abs(observed - runLength(escaped, 0.5).mean)).toBeLessThan(2);
  });

  it("reacts sooner right after a gate change, and reports no quantile it did not reach", () => {
    const steady = runLength(escaped, escaped.detect);
    const changed = runLength(escaped, escaped.detect, { start: escaped.limit / 2 });
    expect(changed.mean).toBeLessThan(steady.mean);
    expect(runLength(escaped, escaped.accepted, { horizon: 3 })).toMatchObject({
      median: null,
      p90: null,
    });
  });
});

describe("rates before and after a gate change", () => {
  it("matches the published exact intervals", () => {
    // Garwood's Poisson interval for 4 events and Clopper-Pearson for 2 of 10.
    const counted = rateInterval("poisson", 4, 1);
    expect(counted.lower).toBeCloseTo(1.0899, 3);
    expect(counted.upper).toBeCloseTo(10.2416, 3);
    const share = rateInterval("bernoulli", 2, 10);
    expect(share.lower).toBeCloseTo(0.0252, 3);
    expect(share.upper).toBeCloseTo(0.5561, 3);
    expect(rateInterval("poisson", 0, 10)).toMatchObject({ lower: 0 });
    expect(rateInterval("bernoulli", 5, 5).upper).toBeCloseTo(1, 6);
    expect(rateInterval("poisson", 0, 0)).toBeNull();
  });

  it.each([
    ["bernoulli", 800, 1500],
    ["bernoulli", 2650, 5000],
    ["bernoulli", 20, 5000],
    ["poisson", 800, 1600],
    ["poisson", 2500, 5000],
  ])("stays right in a long %s phase of %i in %i", (model, events, opportunities) => {
    // The normal approximation: an independent formula, good to two thousandths at this size.
    const share = events / opportunities;
    const spread = model === "poisson" ? share : share * (1 - share);
    const half = 1.96 * Math.sqrt(spread / opportunities);
    const { lower, upper } = rateInterval(model, events, opportunities);
    expect(Math.abs(lower - (share - half))).toBeLessThan(0.002);
    expect(Math.abs(upper - (share + half))).toBeLessThan(0.002);
  });

  it("splits at the change and says when the data is too thin", () => {
    const calm = Array(60).fill(0);
    const bad = Array(20).fill(1);
    const phases = phaseRates(
      escaped,
      deliver([...calm, ...bad, 0]),
      [{ at: at(59.5) }, { at: at(79.5) }, { at: at(500) }],
      at(-1),
    );
    expect(phases.map(({ opportunities, events }) => [opportunities, events])).toEqual([
      [60, 0],
      [20, 20],
      [1, 0],
      [0, 0],
    ]);
    expect(phases.map(({ verdict }) => verdict)).toEqual(["holds", "worse", "too-few", "too-few"]);
  });
});

describe("flow charts", () => {
  const limits = { centre: 10, warning: 14, action: 16 };

  it("knows the four upper-side rules and ignores falling values", () => {
    expect(flowSignals([17], limits)).toEqual(["above the action limit"]);
    expect(flowSignals([15, 9, 15], limits)).toEqual(["two of three above the warning limit"]);
    expect(flowSignals(Array(7).fill(11), limits)).toEqual(["7 in a row above the centre"]);
    expect(flowSignals([1, 2, 3, 4, 5, 6], limits)).toEqual(["6 in a row rising"]);
    expect(flowSignals([9, 8, 7, 6, 5, 4, 3], limits)).toEqual([]);
  });

  it("raises nothing at a normal newest group, whatever came before it", () => {
    expect(flowSignals([15, 15, 2], limits)).toEqual([]);
    expect(flowSignals([15, 15, 14], limits)).toEqual([]);
    expect(flowSignals([15, 2, 15], limits)).toEqual(["two of three above the warning limit"]);
  });

  it("does not take a single step for an alarm after groups without any difference", () => {
    const attempts = { centre: 1.22, warning: 1.56, action: 1.74 };
    const steady = Array(100).fill(1);
    expect(newestSignals(walkFlow(attempts, [...steady, 1, 1, 2, 1, 1]))).toEqual([]);
    const [step, none] = [[1, 1, 2, 1, 1], Array(5).fill(1)];
    expect(newestSignals(walkFlow(attempts, [...steady, ...step, ...none, ...step]))).toEqual([]);
    expect(newestSignals(walkFlow(attempts, [...steady, 1, 2, 2, 1, 1]))).toEqual([
      "above the action limit",
    ]);
    // A centre of zero, where two thirds of the floor is rounded to just below one step.
    const threads = { centre: 30, warning: 61, action: 77 };
    const silent = Array(100).fill(0);
    const single = [0, 0, 0, 0, 1];
    expect(
      newestSignals(walkFlow(threads, [...silent, ...single, ...silent.slice(95), ...single])),
    ).toEqual([]);
    expect(walkFlow(attempts, steady, { ownLimits: false }).limits).toEqual(attempts);
  });

  it("averages five pull requests, judges none with a missing reading and leaves a rest waiting", () => {
    const [missing, high] = [[90, null, 90, 90, 90], Array(5).fill(20)];
    const { points } = walkFlow(limits, [...missing, 10, 8, 12, 10, 10, ...high, 99]);
    expect(points.map(({ mean }) => mean)).toEqual([null, 10, 20]);
    expect(points.at(-1).signals).toEqual(["above the action limit"]);
    // The signal belongs to the five before; the newest five say nothing.
    expect(newestSignals(walkFlow(limits, [...high, ...missing]))).toEqual([]);
    expect(walkFlow(limits, [1, 2])).toMatchObject({ points: [] });
  });

  it("takes its own limits after twenty means and only tightens them until fifty", () => {
    const steady = [8, 9, 10, 9, 8];
    const means = (count) => Array.from({ length: count }, () => steady).flat();
    expect(walkFlow(limits, means(19)).limits).toEqual(limits);
    const own = walkFlow(limits, means(20)).limits;
    expect(own.centre).toBeCloseTo(8.8, 6);
    expect(own.action).toBeLessThan(limits.action);
    const loose = Array.from({ length: 30 }, () => [1, 30, 2, 25, 3]).flat();
    expect(walkFlow({ centre: 10, warning: 20, action: 25 }, loose).limits.action).toBe(25);
    // A tighter action limit must not carry a looser centre or warning limit with it.
    const alternating = Array.from({ length: 30 }, () => [13, 14, 13, 14, 13]).flat();
    expect(walkFlow(limits, alternating).limits).toMatchObject({ centre: 10 });
    expect(walkFlow(limits, alternating).limits.warning).toBeLessThanOrEqual(limits.warning);
    const wider = [...means(20), ...Array.from({ length: 10 }, () => [4, 14, 9, 8, 9]).flat()];
    expect(walkFlow(limits, wider).limits.action).toBeLessThanOrEqual(own.action);
    const tighter = [...means(20), ...Array.from({ length: 30 }, () => [8, 8, 8, 8, 8]).flat()];
    const frozen = walkFlow(limits, tighter).limits;
    expect(frozen.action).toBeLessThan(own.action);
    expect(walkFlow(limits, [...tighter, ...Array(50).fill(1)]).limits).toEqual(frozen);
  });
});
