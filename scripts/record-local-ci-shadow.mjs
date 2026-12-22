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
import { isMainModule } from "./lib/is-main-module.mjs";

const REPOSITORY = "repos/oscharko-dev/keiko";
const PAGE = 100;
const CANDIDATE_STEP = "Verify pull-request merge candidate consistency";
const DECIDED = new Set(["success", "failure"]);

function githubResult(job) {
  if (job?.conclusion === "timed_out") return "failure";
  return DECIDED.has(job?.conclusion) ? job.conclusion : "not-run";
}

function localResult(job) {
  return DECIDED.has(job?.result) || job?.result === "partial" ? job.result : "not-run";
}

function githubSeconds(job) {
  return Math.round((Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000);
}

/**
 * One line per job that either side decided. `runs` holds GitHub's finished runs, each as
 * `{ id, jobs, firstJobs }` with the jobs of the last and of the first attempt.
 */
export function shadowLines({ record, runs, pull, at }) {
  const { head, base, tree } = record.identity;
  const local = new Map(record.jobs.map((job) => [job.name, job]));
  const pairs = runs.flatMap(({ id, jobs, firstJobs }) =>
    jobs.map((job) => ({ id, job, first: firstJobs.find(({ name }) => name === job.name) })),
  );
  const seen = new Set(pairs.map(({ job }) => job.name));
  const onlyLocal = record.jobs.filter(({ name }) => !seen.has(name)).map((job) => ({ job }));
  return [...pairs, ...onlyLocal]
    .map(({ id, job, first }) => {
      const own = local.get(job.name);
      const github = id === undefined ? "not-run" : githubResult(job);
      return {
        ...{ schema: 1, at, pr: pull, head, base, tree, job: job.name },
        ...{ local: localResult(own), github, githubFirst: githubResult(first) },
        localSeconds: Math.round((own?.elapsed ?? 0) / 1000),
        githubSeconds: github === "not-run" ? 0 : githubSeconds(job),
        githubRun: id ?? null,
      };
    })
    .filter((line) => line.local !== "not-run" || line.github !== "not-run");
}

/** The newest run of each workflow, or an error while a run has not finished. */
export function finishedRuns(runs) {
  const newest = new Map();
  for (const run of runs) {
    const other = newest.get(run.workflow_id);
    if (other === undefined || run.run_number > other.run_number) newest.set(run.workflow_id, run);
  }
  const open = [...newest.values()].filter(({ status }) => status !== "completed");
  if (open.length > 0) {
    throw new Error(`GitHub is still running: ${open.map(({ name }) => name).join(", ")}`);
  }
  return [...newest.values()];
}

/**
 * Both sides must have judged the same merge; otherwise a difference would say nothing. The base is
 * read from a job's log: the run itself no longer names it once the pull request is merged.
 */
export function requireSameCandidate(identity, jobs, readLog) {
  const witness = jobs.find(({ steps }) =>
    steps.some(({ name, conclusion }) => name === CANDIDATE_STEP && conclusion === "success"),
  );
  if (witness === undefined) throw new Error(`GitHub has no finished CI run for ${identity.head}.`);
  const base = /KEIKO_CANDIDATE_BASE_SHA: (?<sha>[0-9a-f]{40})/u.exec(readLog(witness.id))?.groups
    .sha;
  if (base !== identity.base) {
    throw new Error(`GitHub used base ${String(base)}, this run used ${identity.base}.`);
  }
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

export function main(argv, read = text) {
  const { values } = parseArgs({
    args: argv,
    options: { result: { type: "string" }, pull: { type: "string" }, out: { type: "string" } },
  });
  const record = JSON.parse(readFileSync(values.result, "utf8"));
  const query = `actions/runs?event=pull_request&head_sha=${record.identity.head}&`;
  const runs = finishedRuns(pages(query, "workflow_runs", read));
  const withJobs = runs.map(({ id, run_attempt: attempt }) => {
    const jobs = (number) =>
      pages(`actions/runs/${String(id)}/attempts/${String(number)}/jobs?`, "jobs", read);
    const last = jobs(attempt);
    return { id, jobs: last, firstJobs: attempt === 1 ? last : jobs(1) };
  });
  const jobs = withJobs.flatMap((run) => run.jobs);
  requireSameCandidate(record.identity, jobs, (id) => read(`actions/jobs/${String(id)}/logs`));
  const at = new Date().toISOString();
  const lines = shadowLines({ record, runs: withJobs, pull: Number(values.pull), at });
  appendFileSync(values.out, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const missed = lines.filter(({ local, github }) => local === "success" && github === "failure");
  console.log(`${String(lines.length)} job(s) recorded, ${String(missed.length)} green only here.`);
  for (const { job } of missed) console.log(`  ${job}`);
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
