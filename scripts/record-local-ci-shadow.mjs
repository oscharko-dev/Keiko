#!/usr/bin/env node
// Compares one local CI run with GitHub's runs of the same pull-request head (docs/qa/local-ci.md).
//
//   node scripts/record-local-ci-shadow.mjs --result <run directory>/result.json --pull 123 --out <file>
//
// It appends one JSON line per job to the file: what this machine answered and what GitHub answered.
// The lines are only evidence about the local run. Nothing is skipped or reused because of them.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { permittedJsonPath, permittedNewPath } from "./lib/json-argument.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const REPOSITORY = "repos/oscharko-dev/keiko";
const PAGE = 100;
const DECIDED = new Set(["success", "failure"]);

function githubResult(job) {
  if (job.conclusion === "timed_out") return "failure";
  return DECIDED.has(job.conclusion) ? job.conclusion : "not-run";
}

function localResult(job) {
  return DECIDED.has(job?.result) || job?.result === "partial" ? job.result : "not-run";
}

function githubSeconds(job) {
  return Math.round((Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000);
}

/** GitHub's answers per job name, oldest first. A job that was skipped or cancelled gave none. */
function answersByJob(runs) {
  const answers = new Map();
  // By time, not by run: an older run can be started again after a newer one.
  const jobs = runs
    .flatMap(({ id, attempts }) => attempts.flat().map((job) => ({ id, job })))
    .toSorted(
      (left, right) => Date.parse(left.job.completed_at) - Date.parse(right.job.completed_at),
    );
  for (const { id, job } of jobs) {
    const result = githubResult(job);
    if (result === "not-run") continue;
    const earlier = answers.get(job.name) ?? [];
    answers.set(job.name, [...earlier, { id, result, seconds: githubSeconds(job) }]);
  }
  return answers;
}

/**
 * The last answer counts. A later run can repeat an earlier answer in seconds without doing the work,
 * so the duration is the longest one that led to this answer.
 */
function githubSide(answers = []) {
  const github = answers.at(-1)?.result ?? "not-run";
  const [work] = answers
    .filter(({ result }) => result === github)
    .toSorted((left, right) => right.seconds - left.seconds);
  const githubFirst = answers[0]?.result ?? "not-run";
  return { github, githubFirst, githubSeconds: work?.seconds ?? 0, githubRun: work?.id ?? null };
}

/**
 * One line per job that either side decided. `runs` holds GitHub's runs that judged the same merge,
 * each as `{ id, attempts }` with the jobs of every attempt.
 */
export function shadowLines({ record, runs, pull, at }) {
  const { head, base, tree } = record.identity;
  const local = new Map(record.jobs.map((job) => [job.name, job]));
  const answers = answersByJob(runs);
  return [...new Set([...answers.keys(), ...local.keys()])]
    .map((name) => ({
      schema: 1,
      at,
      pr: pull,
      head,
      base,
      tree,
      job: name,
      local: localResult(local.get(name)),
      localSeconds: Math.round((local.get(name)?.elapsed ?? 0) / 1000),
      ...githubSide(answers.get(name)),
    }))
    .filter((line) => line.local !== "not-run" || line.github !== "not-run");
}

/** The runs of a head, or an error while one has not finished and could still change an answer. */
export function finishedRuns(runs) {
  const open = runs.filter(({ status }) => status !== "completed");
  if (open.length === 0) return runs;
  throw new Error(`GitHub is still running: ${open.map(({ name }) => name).join(", ")}`);
}

/** A job's log. GitHub deletes old ones, and another job of the run can name the merge as well. */
function jobLog(id, read) {
  try {
    return read(`actions/jobs/${String(id)}/logs`);
  } catch (error) {
    // Any other failure could hide the run that answered differently, so it ends the comparison.
    if (!/HTTP (?:404|410)/u.test(String(error.stderr))) throw error;
    console.log(`GitHub no longer has the log of job ${String(id)}.`);
    return "";
  }
}

/**
 * The tree GitHub's run judged, or undefined when no job names it. The head alone does not say it:
 * `dev` can move between two runs. A checkout prints the merge commit it judged.
 */
export function judgedTree({ attempts }, head, read) {
  const merge = new RegExp(`HEAD is now at (?<sha>[0-9a-f]{7,40}) Merge ${head} into `, "u");
  const ran = attempts.flat().filter((job) => githubResult(job) !== "not-run");
  for (const { id } of ran) {
    const sha = merge.exec(jobLog(id, read))?.groups.sha;
    if (sha !== undefined) return JSON.parse(read(`commits/${sha}`)).commit.tree.sha;
  }
  return undefined;
}

function decidedJobs(runs) {
  const jobs = runs.flatMap(({ attempts }) => attempts.flat());
  return new Set(jobs.filter((job) => githubResult(job) !== "not-run").map(({ name }) => name));
}

/**
 * Splits off the runs that judged another tree; a difference to them would say nothing. `open` names
 * the jobs only those runs answered: GitHub did run them, so "not-run" would be wrong as well.
 */
function sameMerge(runs, { head, tree }, read) {
  const worked = runs.filter(({ attempts }) =>
    attempts.flat().some((job) => githubResult(job) !== "not-run"),
  );
  const same = worked.filter((run) => judgedTree(run, head, read) === tree);
  for (const { id, name } of worked.filter((run) => !same.includes(run))) {
    console.log(`Left out: ${name} run ${String(id)} does not show that it judged this merge.`);
  }
  const kept = decidedJobs(same);
  const open = decidedJobs(worked).difference(kept);
  if (same.length > 0) return { runs: same, open };
  throw new Error(`GitHub has no finished run that judged the tree ${tree}.`);
}

function text(path) {
  const executable = resolveHostExecutable("gh");
  const options = { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 };
  return execFileSync(executable, ["api", `${REPOSITORY}/${path}`], options);
}

function pages(path, key, read) {
  const found = [];
  for (let page = 1; ; page += 1) {
    const part = JSON.parse(read(`${path}per_page=${String(PAGE)}&page=${String(page)}`))[key];
    found.push(...part);
    if (part.length < PAGE) return found;
  }
}

function options(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { result: { type: "string" }, pull: { type: "string" }, out: { type: "string" } },
  });
  const { result, pull, out } = values;
  if (result === undefined || out === undefined || !/^[1-9]\d*$/u.test(pull ?? "")) {
    throw new Error("Usage: --result <result.json> --pull <number> --out <file>");
  }
  const record = permittedJsonPath(result);
  const list = permittedNewPath(out);
  if (record === undefined || list === undefined) {
    throw new Error(
      "--result (a .json file) and --out must lie in the working directory, the home folder or the temporary folder",
    );
  }
  return { result: record, pull: Number(pull), out: list };
}

function withAttempts({ id, name, run_attempt: count }, read) {
  const attempts = Array.from({ length: count }, (_, index) =>
    pages(`actions/runs/${String(id)}/attempts/${String(index + 1)}/jobs?`, "jobs", read),
  );
  return { id, name, attempts };
}

export function main(argv, read = text) {
  const { result, pull, out } = options(argv);
  const record = JSON.parse(readFileSync(result, "utf8"));
  const query = `actions/runs?event=pull_request&head_sha=${record.identity.head}&`;
  const finished = finishedRuns(pages(query, "workflow_runs", read));
  const all = finished.map((run) => withAttempts(run, read));
  const { runs, open } = sameMerge(all, record.identity, read);
  const at = new Date().toISOString();
  const lines = shadowLines({ record, runs, pull, at }).filter(({ job }) => !open.has(job));
  if (open.size > 0) console.log(`Not compared: ${[...open].join(", ")}.`);
  appendFileSync(out, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const missed = lines.filter(({ local, github }) => local === "success" && github === "failure");
  console.log(`${String(lines.length)} job(s) recorded, ${String(missed.length)} green only here.`);
  for (const { job } of missed) console.log(`  ${job}`);
}

if (startedDirectly(import.meta.url)) main(process.argv.slice(2));
