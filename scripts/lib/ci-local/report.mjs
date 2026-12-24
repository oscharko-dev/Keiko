// The verdict of a local CI run (docs/qa/local-ci.md). It names what failed, what passed and what
// was not checked here, and never calls a run with unchecked parts green.

import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

import { NOT_SELECTED } from "./plan.mjs";

const EXIT = Object.freeze({ passed: 0, failed: 1, nothing: 2 });

function minutes(milliseconds) {
  return `${(milliseconds / 60_000).toFixed(1)} min`;
}

function failedSteps(job) {
  if (job.crashed !== undefined) return [job.crashed];
  return job.steps.filter((step) => step.outcome === "failure").map((step) => step.name);
}

function uncheckedSteps(job) {
  return (job.steps ?? [])
    .filter((step) => step.unchecked !== undefined)
    .map((step) => `${job.name}: ${step.name} (${step.unchecked})`);
}

/** A job with a step this machine could not answer. It has no verdict, whatever else passed. */
export function isPartial(job) {
  return (job.steps ?? []).some((step) => step.unchecked !== undefined);
}

/** True when the job answered something: all of it, or at least one command of a partial job. */
function hasAnswer(job) {
  return !isPartial(job) || job.steps.some((step) => step.command && step.outcome === "success");
}

/** Jobs the caller left out share one line; every job this machine cannot answer has its own. */
function uncheckedJobs(jobs) {
  const open = jobs.filter((job) => job.result === undefined);
  const left = open.filter((job) => job.reason === NOT_SELECTED);
  const rows = open
    .filter((job) => job.reason !== NOT_SELECTED)
    .map((job) => `${job.name}: whole job (${job.reason})`);
  if (left.length > 0) rows.push(`${String(left.length)} job(s) ${NOT_SELECTED}`);
  return rows;
}

function verdictOf(failed, green) {
  if (failed.length > 0) return "failed";
  return green.length > 0 ? "passed" : "nothing";
}

/** Splits the jobs into the lists a reader needs. `names` tells the jobs asked for with `--job`. */
export function summarize(jobs, names = () => true) {
  const ran = jobs.filter((job) => job.result !== undefined);
  const failed = ran.filter((job) => job.result === "failure");
  const green = ran.filter((job) => job.result === "success");
  return {
    failed,
    passed: green.filter((job) => !isPartial(job)),
    partial: green.filter(isPartial),
    skipped: ran.filter((job) => job.result === "skipped"),
    unchecked: [...uncheckedJobs(jobs), ...ran.flatMap(uncheckedSteps)],
    verdict: verdictOf(failed, green.filter(names).filter(hasAnswer)),
  };
}

export function exitCode(summary) {
  return EXIT[summary.verdict];
}

/** The last lines of a job's log, without colour codes, for the failure list. */
export function logTail(path, count = 25) {
  return stripVTControlCharacters(readFileSync(path, "utf8")).trimEnd().split("\n").slice(-count);
}

function headline(summary) {
  if (summary.failed.length > 0) return `RED: ${String(summary.failed.length)} job(s) failed.`;
  if (summary.verdict === "nothing")
    return "NOTHING CHECKED: none of the jobs you asked for ran here.";
  if (summary.unchecked.length === 0) return "PASSED: every job of this pull request ran here.";
  return "PASSED HERE, BUT NOT COMPLETE: the items under NOT CHECKED still need GitHub.";
}

function peakLine(peak) {
  const percent = (value) => `${String(Math.round(value * 100))} %`;
  const jobs = peak.cpuWhile ?? [];
  const during = jobs.length === 0 ? "" : ` (while ${jobs.join(", ")})`;
  return `Peak load: CPU ${percent(peak.cpu)}${during}, memory ${percent(peak.memory)}, ${String(peak.openFiles)} open files.`;
}

/** The printed report. `run` is `{ identity, jobs, names, elapsed, peak, directory }`. */
export function renderReport(run) {
  const summary = summarize(run.jobs, run.names);
  const rows = [
    `ci-local: ${headline(summary)}`,
    `Head ${run.identity.head}, base ${run.identity.base}, tree ${run.identity.tree}.`,
    `${minutes(run.elapsed)}. ${peakLine(run.peak)} Logs: ${run.directory}`,
  ];
  if (summary.failed.length > 0) {
    rows.push("", "FAILED");
    for (const job of summary.failed) {
      rows.push(`  ${job.name} (${minutes(job.elapsed)}): ${failedSteps(job).join("; ")}`);
      if (job.log !== undefined) rows.push(`    ${job.log}`);
    }
  }
  if (summary.unchecked.length > 0) {
    rows.push("", "NOT CHECKED", ...summary.unchecked.map((entry) => `  ${entry}`));
  }
  for (const [title, jobs] of [
    ["PARTLY CHECKED (the missing steps are listed above)", summary.partial],
    ["PASSED", summary.passed],
  ]) {
    if (jobs.length === 0) continue;
    rows.push("", title, ...jobs.map((job) => `  ${job.name} (${minutes(job.elapsed)})`));
  }
  if (summary.skipped.length > 0) {
    const names = summary.skipped.map(({ name }) => `  ${name}`);
    rows.push("", "SKIPPED (the job's condition is false, or a job it needs failed)", ...names);
  }
  return `${rows.join("\n")}\n`;
}
