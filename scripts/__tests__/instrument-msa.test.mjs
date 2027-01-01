import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { CODING_PERFORMANCE_METRICS } from "../coding-runtime-performance-evidence.mjs";
import {
  bootstrapExceedance,
  cli,
  codingRuntimeRepeatability,
  cumulativeDetectionProbability,
  formatStabilityPower,
  PROCESS_HISTORY,
  processControlPower,
  replayHistory,
  runStudy,
  seededRandom,
  stabilityDetectionProbability,
  STABILITY_FAILURE_RATES,
} from "../instrument-msa.mjs";
import { PLAN_PATH } from "../lib/process-control-plan.mjs";

// #4858 stage 1: the MSA tool must judge instruments by their OWN production rules. The stability
// power is computed through report-unstable-tests' classify, and the perf repeatability through the
// production nearest-rank p95, so these tests pin behaviour and invariants, never a restated formula.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readJson = (path) => JSON.parse(readFileSync(join(repoRoot, path), "utf8"));

describe("stability detection power", () => {
  it("never names a test that always passes or always fails", () => {
    expect(stabilityDetectionProbability(0, 3)).toBe(0);
    // A test failing every run is "consistently failing", a separate list, not unstable.
    expect(stabilityDetectionProbability(1, 3)).toBe(0);
  });

  it("is symmetric in failure and pass rate and grows with repeats", () => {
    for (const rate of STABILITY_FAILURE_RATES) {
      expect(stabilityDetectionProbability(rate, 3)).toBeCloseTo(
        stabilityDetectionProbability(1 - rate, 3),
        12,
      );
      expect(stabilityDetectionProbability(rate, 4)).toBeGreaterThan(
        stabilityDetectionProbability(rate, 3),
      );
    }
  });

  it("names a coin-flip test in half of two-run comparisons and nothing with one run", () => {
    expect(stabilityDetectionProbability(0.5, 2)).toBeCloseTo(0.5, 12);
    expect(stabilityDetectionProbability(0.5, 1)).toBe(0);
  });

  it("accumulates over nights and never exceeds certainty", () => {
    const oneNight = stabilityDetectionProbability(0.05, 3);
    expect(cumulativeDetectionProbability(0.05, 3, 1)).toBeCloseTo(oneNight, 12);
    expect(cumulativeDetectionProbability(0.05, 3, 30)).toBeGreaterThan(oneNight);
    expect(cumulativeDetectionProbability(0.5, 3, 1000)).toBeLessThanOrEqual(1);
  });

  it("rejects an impossible rate, repeat count or night count", () => {
    expect(() => stabilityDetectionProbability(-0.1, 3)).toThrow(/probability/u);
    expect(() => stabilityDetectionProbability(Number.NaN, 3)).toThrow(/probability/u);
    expect(() => stabilityDetectionProbability(0.1, 0)).toThrow(/repeats/u);
    expect(() => stabilityDetectionProbability(0.1, 17)).toThrow(/above 16/u);
    expect(() => cumulativeDetectionProbability(0.1, 3, 0)).toThrow(/nights/u);
  });

  it("formats one row per studied failure rate", () => {
    const table = formatStabilityPower(3, 7).split("\n");
    expect(table[0]).toContain("Named in one night (3 runs)");
    expect(table[0]).toContain("Named within 7 nights");
    expect(table).toHaveLength(STABILITY_FAILURE_RATES.length + 2);
  });
});

describe("bootstrap exceedance", () => {
  const samples = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

  it("is deterministic for a seed and differs between seeds", () => {
    const first = seededRandom(7);
    const second = seededRandom(7);
    const sequence = Array.from({ length: 5 }, () => first());
    expect(Array.from({ length: 5 }, () => second())).toEqual(sequence);
    expect(sequence.every((value) => value >= 0 && value < 1)).toBe(true);
    const other = seededRandom(8);
    expect(Array.from({ length: 5 }, () => other())).not.toEqual(sequence);
  });

  it("is 0 above every sample and 1 below every sample", () => {
    expect(bootstrapExceedance(samples, 19, { draws: 200 })).toBe(0);
    expect(bootstrapExceedance(samples, 9, { draws: 200 })).toBe(1);
  });

  it("falls between 0 and 1 for a ceiling inside the spread", () => {
    const share = bootstrapExceedance(samples, 17.5, { draws: 2000, seed: 3 });
    expect(share).toBeGreaterThan(0);
    expect(share).toBeLessThan(1);
    expect(bootstrapExceedance(samples, 17.5, { draws: 2000, seed: 3 })).toBe(share);
  });

  it("rejects too few samples, a non-finite ceiling and a bad seed", () => {
    expect(() => bootstrapExceedance([1], 2)).toThrow(/two finite/u);
    expect(() => bootstrapExceedance([1, Number.NaN], 2)).toThrow(/two finite/u);
    expect(() => bootstrapExceedance(samples, Number.POSITIVE_INFINITY)).toThrow(/ceiling/u);
    expect(() => bootstrapExceedance(samples, 15, { draws: 0 })).toThrow(/draws/u);
    expect(() => seededRandom(0)).toThrow(/seed/u);
  });
});

describe("coding-runtime repeatability", () => {
  const calibration = readJson("docs/release/2952-coding-runtime-calibration.json");
  const budget = readJson("scripts/coding-runtime-performance-budget.json");

  it.each([-1, 1])("rejects a sample count off by %i before resampling", (delta) => {
    const samples = [...calibration.samples];
    if (delta < 0) samples.pop();
    else samples.push(samples[0]);
    expect(() => codingRuntimeRepeatability({ ...calibration, samples }, budget)).toThrow(
      /sample count/u,
    );
  });

  it("rejects an altered procedure even if the sample count agrees with it", () => {
    const procedure = { ...calibration.procedure, batches: 1 };
    const samples = calibration.samples.slice(0, procedure.samplesPerBatch);
    expect(() => codingRuntimeRepeatability({ procedure, samples }, budget)).toThrow(/procedure/u);
  });

  it.each(CODING_PERFORMANCE_METRICS)("names a missing %s in the inputs", (key) => {
    const broken = structuredClone(calibration);
    Reflect.deleteProperty(broken.samples[1], key);
    expect(() => codingRuntimeRepeatability(broken, budget)).toThrow(key);
    const limits = structuredClone(budget);
    Reflect.deleteProperty(limits.maximumP95Ms, key);
    expect(() => codingRuntimeRepeatability(calibration, limits)).toThrow(key);
  });

  it("studies every production metric against the committed calibration and budget", () => {
    const rows = codingRuntimeRepeatability(calibration, budget, { draws: 300 });
    expect(rows.map((row) => row.metric)).toEqual([...CODING_PERFORMANCE_METRICS]);
    for (const row of rows) {
      // The p95 comes from the same production percentile that sealed the calibration document.
      expect(row.p95).toBe(calibration.aggregates[row.metric].p95);
      expect(row.ceiling).toBe(budget.maximumP95Ms[row.metric]);
      expect(row.headroom).toBeCloseTo(row.ceiling - row.p95, 12);
      expect(row.sameBuildFailureShare).toBeGreaterThanOrEqual(0);
      expect(row.sameBuildFailureShare).toBeLessThanOrEqual(1);
    }
  });

  it("keeps every committed calibration sample inside the reviewed ceilings (#4887)", () => {
    // At or below the ceiling even the largest possible resampled p95 passes, for any seed.
    for (const row of codingRuntimeRepeatability(calibration, budget)) {
      const values = calibration.samples.map((sample) => sample[row.metric]);
      expect(Math.max(...values), row.metric).toBeLessThanOrEqual(row.ceiling);
      expect(row.sameBuildFailureShare, row.metric).toBe(0);
    }
  });

  it("flags a budget set at the calibration p95 as failing the same build often", () => {
    const tight = {
      ...budget,
      maximumP95Ms: Object.fromEntries(
        CODING_PERFORMANCE_METRICS.map((metric) => [metric, calibration.aggregates[metric].p95]),
      ),
    };
    const rows = codingRuntimeRepeatability(calibration, tight, { draws: 1000 });
    for (const row of rows) expect(row.sameBuildFailureShare).toBeGreaterThan(0.1);
  });
});

describe("process control study", () => {
  const plan = readJson(PLAN_PATH);
  const history = readJson(PROCESS_HISTORY);

  it("finds a larger rise sooner, and sooner still right after a gate change", () => {
    const power = processControlPower(plan);
    expect(power).toHaveLength(plan.characteristics.length * 4);
    for (const [index, row] of power.entries()) {
      expect(row.afterChange.mean).toBeLessThan(row.steady.mean);
      if (index % 4 > 0) expect(row.steady.mean).toBeLessThan(power[index - 1].steady.mean);
    }
  });

  it("alarms on the recorded bad period and stays calm in the accepted one", () => {
    const escaped = replayHistory(plan, history).slice(0, 3);
    expect(escaped.map(({ signalAfter }) => signalAfter)).toEqual([19, null, null]);
    expect(escaped.map(({ events, opportunities }) => [events, opportunities])).toEqual([
      [37, 51],
      [9, 41],
      [4, 13],
    ]);
  });

  it("is the source of the published tables", () => {
    const published = readFileSync(
      join(repoRoot, "docs/qa/instruments/msa/2026-12-22-process-control.md"),
      "utf8",
    ).replaceAll(/ {2,}/gu, " ");
    const rows = runStudy(["process-control"], repoRoot)
      .split("\n")
      .filter((line) => line.startsWith("| ") && !line.startsWith("| ---"));
    expect(rows).toHaveLength(23);
    for (const row of rows) expect(published).toContain(row);
  });
});

describe("cli", () => {
  it("prints both studies from the committed data", () => {
    expect(runStudy(["stability-power", "--nights", "30"], repoRoot)).toContain(
      "Named within 30 nights",
    );
    expect(runStudy(["perf-coding-runtime", "--draws", "100"], repoRoot)).toContain(
      "Same build fails",
    );
  });

  it("refuses an unknown study or a bad option with exit 2", () => {
    const errors = [];
    expect(cli(["unknown"], { write: () => undefined, error: (line) => errors.push(line) })).toBe(
      2,
    );
    expect(
      cli(["stability-power", "--repeats", "x"], {
        write: () => undefined,
        error: (line) => errors.push(line),
      }),
    ).toBe(2);
    expect(
      cli(["stability-power", "--night", "30"], {
        write: () => undefined,
        error: (line) => errors.push(line),
      }),
    ).toBe(2);
    expect(errors.join("\n")).toMatch(/unknown argument --night/u);
    expect(errors.join("\n")).toMatch(/study must be/u);
    expect(errors.join("\n")).toMatch(/--repeats must be a positive integer/u);
  });

  it("writes the table and exits 0", () => {
    const written = [];
    expect(
      cli(["stability-power"], { write: (text) => written.push(text), error: () => undefined }),
    ).toBe(0);
    expect(written.join("")).toContain("| 5.0 % | 14.2 %");
  });
});

describe("custom stability failure rates", () => {
  it("uses only the requested probabilities in input order and preserves defaults", () => {
    const table = runStudy(["stability-power", "--rates", "1, 0.125,0", "--nights", "4"]);
    expect(table).toBe(formatStabilityPower(3, 4, [1, 0.125, 0]));
    expect(table.split("\n")).toHaveLength(5);
    expect(runStudy(["stability-power"])).toBe(formatStabilityPower(3, 7));
  });
  it.each([undefined, "", ",", "0.5,", "1,,0", "0x1", "NaN", "-1", "1.01"])(
    "refuses an invalid probability list %s",
    (value) => {
      expect(() => runStudy(["stability-power", "--rates", value])).toThrow(/rates/u);
    },
  );
  it("keeps the option local to the stability study", () => {
    expect(() => runStudy(["process-control", "--rates", "0.25"])).toThrow(/unknown argument/u);
  });
});

it("keeps small and near-certain rates distinct from the endpoints", () => {
  const table = runStudy(["stability-power", "--rates", "0.0001,0,1,0.99999"]);
  expect(table).toContain("| 0.01 % |");
  expect(table).toContain("| 99.999 % |");
});
