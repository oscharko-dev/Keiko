#!/usr/bin/env node
// Unstable-test report (quality-gate hardening plan 2026-11-21, P3):
//
//   node scripts/report-unstable-tests.mjs vitest --shard 1/8 [--repeats 3] [-- <file filter>...]
//   node scripts/report-unstable-tests.mjs playwright <report.json>
//
// A test whose verdict changes between runs of the same tree is non-deterministic: it fails pull
// requests that did not touch it and passes ones that broke it. The `vitest` mode runs one shard of
// the unit suites several times, each with a different shuffle seed, and compares every test's
// verdicts; the `playwright` mode reads one JSON report of a `--repeat-each` run. Both print the
// unstable tests and the consistently failing ones, append the table to the job summary in CI, and
// exit 1 when either list is not empty, or 2 when no verdict could be read or no test executed.

import { Buffer } from "node:buffer";
import { spawn as spawnProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compareStrings } from "./lib/compare-strings.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

import StabilityReporter from "./lib/vitest-stability-reporter.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_BIN = join(ROOT, "node_modules", "vitest", "vitest.mjs");
const DECIDED = new Set(["passed", "failed"]);
// The key suffix of a file's own verdict, which no test executed to produce.
const FILE_VERDICT = " (file)";

/** One verdict per test of a vitest JSON report, keyed by file and full name. */
export function vitestVerdicts(report, root = ROOT) {
  const verdicts = new Map();
  for (const file of report.testResults ?? []) {
    const path = relative(root, file.name);
    if (file.status === "failed" || (file.assertionResults ?? []).length === 0) {
      // A file that failed to load has no test results; its own status is its only verdict. A
      // file-level failure, such as a failed hook, is a verdict even when every test passed.
      verdicts.set(`${path}${FILE_VERDICT}`, file.status === "failed" ? "failed" : "passed");
    }
    for (const test of file.assertionResults ?? []) {
      verdicts.set(`${path} > ${test.fullName}`, test.status);
    }
  }
  return verdicts;
}

const PLAYWRIGHT_STATUS = Object.freeze({
  expected: "passed",
  unexpected: "failed",
  flaky: "flaky",
  skipped: "skipped",
});

function collectSpecs(suite, titles, samples) {
  const path = suite.title ? [...titles, suite.title] : titles;
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      const id = `${spec.file} > ${[...path, spec.title].join(" > ")} [${test.projectName}]`;
      const status = PLAYWRIGHT_STATUS[test.status] ?? "failed";
      samples.set(id, [...(samples.get(id) ?? []), status]);
    }
  }
  for (const child of suite.suites ?? []) collectSpecs(child, path, samples);
}

/**
 * Every verdict per test of a Playwright JSON report: a `--repeat-each` run reports one test entry
 * per repetition. The file-level suite title is the file name, so it is left out of the id.
 */
export function playwrightSamples(report) {
  const samples = new Map();
  for (const fileSuite of report.suites ?? []) {
    collectSpecs({ ...fileSuite, title: "" }, [], samples);
  }
  return samples;
}

/** Folds the verdict maps of several runs into every test's list of verdicts. */
export function mergeVerdicts(runs) {
  const samples = new Map();
  for (const verdicts of runs) {
    for (const [id, status] of verdicts) samples.set(id, [...(samples.get(id) ?? []), status]);
  }
  return samples;
}

/**
 * Unstable: a test that both passed and failed, that Playwright itself reported flaky, or that was
 * missing from some runs. Consistently failing: it failed every time it ran. Skipped or pending
 * verdicts decide nothing.
 */
export function classify(samples, runCount) {
  const unstable = [];
  const failing = [];
  for (const [id, statuses] of [...samples].sort(([a], [b]) => a.localeCompare(b))) {
    const decided = statuses.filter((status) => DECIDED.has(status) || status === "flaky");
    if (decided.length === 0) continue;
    const kinds = new Set(decided);
    if (kinds.has("flaky") || kinds.size > 1 || statuses.length < runCount) {
      unstable.push({ id, statuses });
    } else if (kinds.has("failed")) {
      failing.push({ id, statuses });
    }
  }
  return { unstable, failing };
}

/**
 * How many tests reached a decided verdict at least once. A skipped-only report tests nothing, and
 * a file's own verdict is no executed test: a file with no assertions "passes" without running any.
 */
export function executedTestCount(samples) {
  let executed = 0;
  for (const [id, statuses] of samples) {
    if (id.endsWith(FILE_VERDICT)) continue;
    if (statuses.some((status) => DECIDED.has(status) || status === "flaky")) executed += 1;
  }
  return executed;
}

const TABLE_SEPARATOR = String.raw`\|`;

export function formatReport(label, testCount, runCount, { unstable, failing }) {
  const rows = (entries) =>
    entries.length === 0
      ? ["| none | |"]
      : entries.map(({ id, statuses }) => {
          const cell = id.replaceAll("|", TABLE_SEPARATOR);
          return `| ${cell} | ${statuses.join(", ")} |`;
        });
  return [
    `### Unstable tests: ${label}`,
    "",
    `${String(testCount)} tests, ${String(runCount)} runs each.`,
    "",
    "| Unstable test | Verdicts |",
    "| --- | --- |",
    ...rows(unstable),
    "",
    "| Consistently failing test | Verdicts |",
    "| --- | --- |",
    ...rows(failing),
    "",
  ].join("\n");
}

function option(argv, name, fallback) {
  const end = argv.indexOf("--");
  const index = (end === -1 ? argv : argv.slice(0, end)).indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
}

/**
 * `--shard i/n`, `--repeats r` (default 3, at least 2: one run compares nothing), and vitest file
 * filters after `--`, which reproduce one suspect locally.
 */
export function vitestPlan(argv) {
  const shard = option(argv, "--shard", "1/1");
  const match = /^(\d+)\/(\d+)$/u.exec(shard);
  if (match === null || Number(match[1]) < 1 || Number(match[1]) > Number(match[2])) {
    throw new TypeError(`--shard must be i/n with 1 <= i <= n, got ${String(shard)}`);
  }
  const repeats = Number(option(argv, "--repeats", "3"));
  if (!Number.isInteger(repeats) || repeats < 2) {
    throw new TypeError("--repeats must be an integer of at least 2");
  }
  // One seed per repetition, distinct across shards so the nightly matrix covers more orders.
  const seeds = Array.from({ length: repeats }, (_, run) => Number(match[1]) * 1000 + run + 1);
  const end = argv.indexOf("--");
  return { shard, seeds, filters: end === -1 ? [] : argv.slice(end + 1) };
}

/**
 * The verdicts of one run, once its exit is explained. Vitest exits 1 when a test failed, which the
 * report carries; an exit without a failed verdict (an unhandled error, a teardown failure) or a
 * killed run is a measurement failure, since its report can show every test passed.
 */
export function explainedVerdicts(result, verdicts, seed) {
  if (result.error) throw result.error;
  const failed = [...verdicts.values()].includes("failed");
  if (result.status === 0 || (result.status === 1 && failed)) return verdicts;
  const exit =
    result.status === null ? `signal ${String(result.signal)}` : `exit ${String(result.status)}`;
  throw new Error(
    `the run with seed ${String(seed)} ended with ${exit} that no failed test explains`,
  );
}

function vitestProgress(journal) {
  const started = new Map();
  const errors = [];
  // When the process is killed mid-write, the journal still has every complete event.
  for (const line of readFileSync(journal, "utf8").split("\n").slice(0, -1)) {
    const { event, id, path, message } = JSON.parse(line);
    if (event === "started") started.set(id, path);
    if (event === "finished") started.delete(id);
    if (event === "error") errors.push(message);
  }
  return { unfinished: [...new Set(started.values())].sort(compareStrings), errors };
}

function readVitestResult(output, result, seed) {
  try {
    const report = JSON.parse(readFileSync(output, "utf8"));
    const verdicts = vitestVerdicts(report);
    const failures = report.testResults
      .flatMap((file) => [
        file.message,
        ...(file.assertionResults ?? []).flatMap((test) => test.failureMessages ?? []),
      ])
      .filter(Boolean);
    return { verdicts, failures, measurementError: vitestMeasurementError(result, verdicts, seed) };
  } catch (error) {
    const verdicts = new Map();
    const exit = vitestMeasurementError(result, verdicts, seed);
    return {
      verdicts,
      failures: [],
      measurementError: [exit, error.message].filter(Boolean).join("\n"),
    };
  }
}

function vitestMeasurementError(result, verdicts, seed) {
  try {
    explainedVerdicts(result, verdicts, seed);
    if (executedTestCount(mergeVerdicts([verdicts])) === 0)
      return "no test executed in this repetition";
    return undefined;
  } catch (error) {
    return error.message;
  }
}

const STDERR_TAIL_BYTES = 8_000;

function spawnVitest(node, args, options) {
  return new Promise((resolveExit) => {
    const child = spawnProcess(node, args, { ...options, stdio: ["inherit", "inherit", "pipe"] });
    let tail = Buffer.alloc(0);
    let error;
    child.stderr.on("data", (chunk) => {
      const suffix = chunk.subarray(-STDERR_TAIL_BYTES);
      const remaining = STDERR_TAIL_BYTES - suffix.length;
      const prefix = remaining === 0 ? Buffer.alloc(0) : tail.subarray(-remaining);
      tail = Buffer.concat([prefix, suffix]);
    });
    child.stderr.pipe(process.stderr, { end: false });
    child.on("error", (failure) => {
      error = failure;
    });
    child.on("close", (status, signal) => {
      resolveExit({ status, signal, error, stderr: tail.toString("utf8").trim() });
    });
  });
}

async function runVitest({ shard, filters }, seed, directory, spawn) {
  const output = join(directory, `run-${String(seed)}.json`);
  const journal = join(directory, `run-${String(seed)}.jsonl`);
  writeFileSync(journal, "");
  const result = await spawn(
    process.execPath,
    [
      VITEST_BIN,
      "run",
      `--shard=${shard}`,
      "--sequence.shuffle",
      `--sequence.seed=${String(seed)}`,
      "--reporter=dot",
      "--reporter=json",
      `--reporter=${StabilityReporter.modulePath}`,
      `--outputFile.json=${output}`,
      ...filters,
    ],
    {
      cwd: ROOT,
      stdio: "inherit",
      env: { ...process.env, KEIKO_VITEST_STABILITY_JOURNAL: journal },
    },
  );
  const progress = vitestProgress(journal);
  const reading = readVitestResult(output, result, seed);
  const stderr =
    progress.errors.length === 0 && reading.measurementError ? result.stderr : undefined;
  return { seed, ...progress, ...reading, stderr };
}

async function measureVitest(argv, { log, spawn }) {
  const plan = vitestPlan(argv);
  const { shard, seeds } = plan;
  const directory = mkdtempSync(join(tmpdir(), "keiko-unstable-"));
  try {
    // Finish each repetition before starting the next seed to keep its load independent.
    const runs = await Array.fromAsync(seeds, (seed) => {
      log("Starting Vitest seed " + String(seed));
      return runVitest(plan, seed, directory, spawn);
    });
    return {
      label: `unit suites, shard ${shard}`,
      samples: mergeVerdicts(runs.map(({ verdicts }) => verdicts)),
      runCount: seeds.length,
      runs,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function incomplete({ unfinished, errors, measurementError }) {
  return unfinished.length > 0 || errors.length > 0 || measurementError !== undefined;
}

function formatVitestRun(run, excerptLimit) {
  const { seed, unfinished, errors, failures, measurementError, stderr } = run;
  const red = incomplete(run) || [...run.verdicts.values()].includes("failed");
  const heading = `#### Vitest seed ${String(seed)} · ${red ? "red" : "green"}`;
  const files =
    unfinished.length === 0
      ? []
      : ["", "Started without a file result", "", ...unfinished.map((path) => "- " + path)];
  const diagnostics = [...errors, stderr, measurementError, ...failures]
    .filter(Boolean)
    .join("\n\n");
  const excerpt = diagnostics
    .slice(0, excerptLimit)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const details = excerpt.length === 0 ? [] : ["", `<pre>${excerpt}</pre>`];
  if (diagnostics.length > excerptLimit) details.push("", "Full error text is in the job log.");
  return [heading, ...files, ...details, ""].join("\n");
}

function measurePlaywright(argv) {
  const [path] = argv;
  if (path === undefined) throw new TypeError("playwright mode needs the JSON report path");
  const report = JSON.parse(readFileSync(path, "utf8"));
  const samples = playwrightSamples(report);
  const runCount = Number(report.config?.projects?.[0]?.repeatEach ?? 1);
  return { label: "smoke journeys", samples, runCount };
}

const MEASURES = Object.freeze({ vitest: measureVitest, playwright: measurePlaywright });

/**
 * Measures one mode and publishes the report; 0 is a stable suite, 1 an unstable or failing one.
 * `env`, `log` and `spawn` are seams for the in-process tests; the command line uses the process
 * environment, the console and an output-streaming child process.
 */
export async function main(argv, deps = {}) {
  const { env, log, spawn } = { env: process.env, log: console.log, spawn: spawnVitest, ...deps };
  const [mode, ...rest] = argv;
  if (!Object.hasOwn(MEASURES, mode)) throw new TypeError("mode must be vitest or playwright");
  const { label, samples, runCount, runs = [] } = await MEASURES[mode](rest, { log, spawn });
  if (runs.some(incomplete)) {
    publishReport(
      "### Unstable tests: " + label + "\n\nCould not measure every repetition.\n",
      runs,
      log,
      env,
    );
    return 2;
  }
  if (samples.size === 0) throw new Error("no test verdict was reported");
  // A report in which every test was skipped proves nothing about stability.
  if (executedTestCount(samples) === 0)
    throw new Error("no test executed: every verdict was skipped or file-level");
  const result = classify(samples, runCount);
  const report = formatReport(label, samples.size, runCount, result);
  publishReport(report, runs, log, env);
  return result.unstable.length === 0 && result.failing.length === 0 ? 0 : 1;
}

// The public Checks API carries annotations when the run log and step
// summary require a signed-in reader. Publish only source coordinates and
// the reproduction seed. Titles and stacks may contain fixture data.
function annotateRun(run, log) {
  const failed = new Set();
  for (const [name, status] of run.verdicts) {
    if (status === "failed") failed.add(name.split(" > ", 1)[0].replace(FILE_VERDICT, ""));
  }
  for (const file of failed) annotateModule(file, run.seed, "failed", log);
  for (const file of run.unfinished) annotateModule(file, run.seed, "unfinished", log);
  if (incomplete(run))
    log(
      `::error::Vitest seed ${String(run.seed)} incomplete, ${String(run.errors.length)} runner errors`,
    );
}

function annotateModule(file, seed, reason, log) {
  if (
    /^(?:scripts|src|tests|packages)\/[a-zA-Z0-9_./-]+\.test\.[cm]?[jt]sx?$/u.test(file) &&
    !file.includes("..")
  ) {
    log(`::error file=${file}::Vitest seed ${String(seed)} ${reason}`);
  }
}

function publishReport(report, runs, log, env) {
  if (env.GITHUB_ACTIONS === "true") {
    for (const run of runs) annotateRun(run, log);
  }
  const formatRuns = (limit) => runs.map((run) => formatVitestRun(run, limit)).join("\n");
  log(report + formatRuns(Infinity));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, report + formatRuns(8_000));
}

/** The exit code of one command-line run; 2 is a measurement that could not be made at all. */
export async function cli(argv, { error = console.error, ...deps } = {}) {
  try {
    return await main(argv, deps);
  } catch (error_) {
    error(`report-unstable-tests: could not measure — ${error_.message}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await cli(process.argv.slice(2));
}
