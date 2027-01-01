#!/usr/bin/env node
// Measurement system analysis (MSA) for Keiko's quality instruments (#4858).
//
//   node scripts/instrument-msa.mjs stability-power [--repeats 3] [--nights 7] [--rates 0.01,0.2]
//   node scripts/instrument-msa.mjs perf-coding-runtime [--draws 5000] [--seed 4858]
//   node scripts/instrument-msa.mjs process-control
//
// An instrument is only worth its verdict if it can tell a good tree from a bad one. This tool
// answers that question for three instruments without re-running them, from their own production
// rules and committed data:
//
//   - stability-power: how likely the nightly shuffle run (scripts/report-unstable-tests.mjs) is to
//     name a test that fails with probability p per run. Every verdict sequence of `repeats` runs is
//     enumerated and judged by the production `classify`, so the answer moves with the rule.
//   - perf-coding-runtime: how often a re-measurement of the SAME build would exceed the committed
//     p95 budget, estimated by resampling the committed calibration samples and applying the
//     production nearest-rank percentile. A high share means the budget sits inside the
//     measurement's own repeatability: the gate would fail a build that did not change.
//   - process-control: how many merges or runs pass until the control charts signal, at the accepted
//     rate (a false alarm) and at higher ones, and whether they signal on the recorded history.
//
// Output is a Markdown table on stdout. The tool reports; it never judges a tree (ADR-0156).

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { computeD12NearestRankPercentile } from "./check-perf-evidence.mjs";
import {
  CODING_PERFORMANCE_METRICS,
  CODING_PERFORMANCE_PROCEDURE,
} from "./coding-runtime-performance-evidence.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { runLength, walkCusum } from "./lib/process-control-charts.mjs";
import { PLAN_PATH } from "./lib/process-control-plan.mjs";
import { classify } from "./report-unstable-tests.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CALIBRATION = "docs/release/2952-coding-runtime-calibration.json";
const BUDGET = "scripts/coding-runtime-performance-budget.json";
export const PROCESS_HISTORY = "docs/qa/instruments/msa/process-control-history.json";
export const STABILITY_FAILURE_RATES = Object.freeze([0.01, 0.02, 0.05, 0.1, 0.2, 0.5]);

function probability(value, label) {
  if (typeof value !== "number" || !(value >= 0 && value <= 1)) {
    throw new TypeError(`${label} must be a probability between 0 and 1`);
  }
}

function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

/**
 * The probability that one nightly comparison of `repeats` runs names a test that fails with
 * probability `failureRate` per run, judged by the production `classify` over every verdict
 * sequence. A test failing every time is "consistently failing", not unstable, so it is no hit.
 */
export function stabilityDetectionProbability(failureRate, repeats) {
  probability(failureRate, "failure rate");
  positiveInteger(repeats, "repeats");
  // Every one of the 2^repeats verdict sequences is enumerated; 16 keeps that under 65,536.
  if (repeats > 16) throw new TypeError("repeats above 16 are not enumerated");
  let detected = 0;
  for (let mask = 0; mask < 2 ** repeats; mask += 1) {
    const statuses = Array.from({ length: repeats }, (_, run) =>
      (mask >> run) & 1 ? "failed" : "passed",
    );
    const failures = statuses.filter((status) => status === "failed").length;
    const chance = failureRate ** failures * (1 - failureRate) ** (repeats - failures);
    const { unstable } = classify(new Map([["probe", statuses]]), repeats);
    if (unstable.length > 0) detected += chance;
  }
  return detected;
}

/** The probability that at least one of `nights` independent comparisons names the test. */
export function cumulativeDetectionProbability(failureRate, repeats, nights) {
  positiveInteger(nights, "nights");
  return 1 - (1 - stabilityDetectionProbability(failureRate, repeats)) ** nights;
}

/** A small, seeded, deterministic generator (mulberry32): the same seed gives the same draws. */
export function seededRandom(seed) {
  positiveInteger(seed, "seed");
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * The share of bootstrap resamples whose production p95 exceeds `ceiling`: an estimate of how
 * often a re-measurement of the same build would fail a p95 budget. It covers only the spread
 * inside one run; spread between runs and hosts adds to it, so the estimate is a lower bound.
 */
export function bootstrapExceedance(samples, ceiling, { draws = 5000, seed = 4858 } = {}) {
  if (!Array.isArray(samples) || samples.length < 2 || !samples.every(Number.isFinite)) {
    throw new TypeError("samples must hold at least two finite numbers");
  }
  if (!Number.isFinite(ceiling)) throw new TypeError("ceiling must be a finite number");
  positiveInteger(draws, "draws");
  const random = seededRandom(seed);
  let exceeded = 0;
  for (let draw = 0; draw < draws; draw += 1) {
    const resample = samples.map(() => samples[Math.floor(random() * samples.length)]);
    if (computeD12NearestRankPercentile(resample, 95) > ceiling) exceeded += 1;
  }
  return exceeded / draws;
}

function validateStudyInputs(calibration, budget) {
  if (!isDeepStrictEqual(calibration?.procedure, CODING_PERFORMANCE_PROCEDURE))
    throw new TypeError("calibration procedure differs from the production procedure");
  const { batches, samplesPerBatch } = calibration.procedure;
  const count = batches * samplesPerBatch;
  if (!Array.isArray(calibration.samples) || calibration.samples.length !== count)
    throw new TypeError(`calibration sample count must be ${String(count)}`);
  for (const metric of CODING_PERFORMANCE_METRICS)
    validateMetricInputs(calibration.samples, budget, metric);
}

function validateMetricInputs(samples, budget, metric) {
  if (!Number.isFinite(budget?.maximumP95Ms?.[metric]))
    throw new TypeError(`missing or invalid budget metric: ${metric}`);
  for (const [index, sample] of samples.entries()) {
    if (!Number.isFinite(sample?.[metric]))
      throw new TypeError(`missing or invalid ${metric} in sample ${String(index + 1)}`);
  }
}

/** One row per coding-runtime metric: calibration p95, budget, headroom, same-build failure share. */
export function codingRuntimeRepeatability(calibration, budget, options = {}) {
  validateStudyInputs(calibration, budget);
  return CODING_PERFORMANCE_METRICS.map((metric) => {
    const values = calibration.samples.map((sample) => sample[metric]);
    const p95 = computeD12NearestRankPercentile(values, 95);
    const ceiling = budget.maximumP95Ms[metric];
    return {
      metric,
      p95,
      ceiling,
      headroom: ceiling - p95,
      sameBuildFailureShare: bootstrapExceedance(values, ceiling, options),
    };
  });
}

function percent(value) {
  return `${(value * 100).toFixed(1)} %`;
}

function number(value) {
  return Number(value.toPrecision(4)).toString();
}

function rateLabel(rate) {
  if (Number.isInteger(rate * 1000)) return percent(rate);
  return rate
    .toLocaleString("en-US", { style: "percent", maximumSignificantDigits: 17 })
    .replaceAll("%", " %");
}

export function formatStabilityPower(repeats, nights, rates = STABILITY_FAILURE_RATES) {
  const lines = [
    `| Failure rate per run | Named in one night (${repeats} runs) | Named within ${nights} nights |`,
    "| --- | --- | --- |",
  ];
  for (const rate of rates) {
    lines.push(
      `| ${rateLabel(rate)} | ${percent(stabilityDetectionProbability(rate, repeats))} | ${percent(cumulativeDetectionProbability(rate, repeats, nights))} |`,
    );
  }
  return lines.join("\n");
}

export function formatCodingRuntimeRepeatability(rows) {
  const lines = [
    "| Metric | Calibration p95 (ms) | Budget (ms) | Headroom (ms) | Same build fails |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${row.metric} | ${number(row.p95)} | ${number(row.ceiling)} | ${number(row.headroom)} | ${percent(row.sameBuildFailureShare)} |`,
    );
  }
  return lines.join("\n");
}

/** The accepted rate, the midpoint, the rate to detect and one beyond it. */
function studiedRates({ accepted, detect }) {
  return [accepted, (accepted + detect) / 2, detect, detect + (detect - accepted) / 2];
}

/** Opportunities until each chart signals, from an empty account and right after a gate change. */
export function processControlPower(plan) {
  return plan.characteristics.flatMap((characteristic) =>
    studiedRates(characteristic).map((rate) => ({
      title: characteristic.title,
      rate,
      steady: runLength(characteristic, rate),
      afterChange: runLength(characteristic, rate, { start: characteristic.limit / 2 }),
    })),
  );
}

const HISTORY_EVENTS = {
  "escaped-defects": ({ merges }) => [...merges].map(Number),
  "red-pull-request-runs": ({ runs }) => [...runs].map((letter) => (letter === "r" ? 1 : 0)),
  "unstable-tests": ({ recovered }) => [...recovered].map((letter) => (letter === "u" ? 1 : 0)),
};

/** Each recorded period walked from an empty account by the production chart. */
export function replayHistory(plan, history) {
  return plan.characteristics.flatMap((characteristic) =>
    history.periods.map((period) => {
      const counts = HISTORY_EVENTS[characteristic.id](period);
      const { points } = walkCusum(
        characteristic,
        counts.map((count, index) => ({
          at: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
          label: String(index + 1),
          events: Array.from({ length: count }, () => "event"),
        })),
      );
      const first = points.findIndex(({ value }) => value >= characteristic.limit);
      return {
        title: characteristic.title,
        period: period.id,
        opportunities: counts.length,
        events: counts.reduce((sum, count) => sum + count, 0),
        signalAfter: first === -1 ? null : first + 1,
      };
    }),
  );
}

export function formatProcessControl(power, replay) {
  const spread = ({ mean, median, p90 }) =>
    `${mean.toFixed(0)} / ${String(median ?? "-")} / ${String(p90 ?? "-")}`;
  return [
    "| Chart | Event rate | Signals after (mean / median / 90 %) | Right after a gate change |",
    "| --- | --- | --- | --- |",
    ...power.map(
      (row) =>
        `| ${row.title} | ${row.rate.toFixed(2)} | ${spread(row.steady)} | ${spread(row.afterChange)} |`,
    ),
    "",
    "| Chart | Recorded period | Events | First signal after |",
    "| --- | --- | --- | --- |",
    ...replay.map(
      (row) =>
        `| ${row.title} | ${row.period} | ${String(row.events)} in ${String(row.opportunities)} | ${row.signalAfter === null ? "none" : String(row.signalAfter)} |`,
    ),
  ].join("\n");
}

function parseRates(value) {
  return (value ?? "").split(",").map((part) => {
    const decimal = part.trim();
    if (!/^(?:\d+|\d*\.\d+)$/u.test(decimal)) {
      throw new TypeError("--rates needs comma-separated probabilities");
    }
    const rate = Number(decimal);
    probability(rate, "--rates");
    return rate;
  });
}

function options(argv, defaults) {
  const values = { ...defaults };
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    if (!Object.hasOwn(defaults, name)) throw new TypeError(`unknown argument ${String(name)}`);
    if (name === "--rates") {
      values[name] = parseRates(argv[index + 1]);
      continue;
    }
    const value = Number(argv[index + 1]);
    positiveInteger(value, name);
    values[name] = value;
  }
  return values;
}

function readJson(root, path) {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

/** Runs one study and returns its Markdown table; throws on an unknown study or a bad option. */
export function runStudy(argv, root = ROOT) {
  const [study, ...rest] = argv;
  if (study === "stability-power") {
    const chosen = options(rest, {
      "--repeats": 3,
      "--nights": 7,
      "--rates": STABILITY_FAILURE_RATES,
    });
    return formatStabilityPower(chosen["--repeats"], chosen["--nights"], chosen["--rates"]);
  }
  if (study === "perf-coding-runtime") {
    const chosen = options(rest, { "--draws": 5000, "--seed": 4858 });
    const rows = codingRuntimeRepeatability(readJson(root, CALIBRATION), readJson(root, BUDGET), {
      draws: chosen["--draws"],
      seed: chosen["--seed"],
    });
    return formatCodingRuntimeRepeatability(rows);
  }
  if (study === "process-control") {
    options(rest, {});
    const plan = readJson(root, PLAN_PATH);
    return formatProcessControl(
      processControlPower(plan),
      replayHistory(plan, readJson(root, PROCESS_HISTORY)),
    );
  }
  throw new TypeError("study must be stability-power, perf-coding-runtime or process-control");
}

export function cli(
  argv,
  { write = (text) => process.stdout.write(text), error = console.error } = {},
) {
  try {
    write(`${runStudy(argv)}\n`);
    return 0;
  } catch (error_) {
    error(`instrument-msa: ${error_ instanceof Error ? error_.message : String(error_)}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = cli(process.argv.slice(2));
}
