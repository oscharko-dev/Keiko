#!/usr/bin/env node
// Refuses a pull request whose base branch CI has not measured.
//
// ci.yml does not run for `edited` events (ADR-0178 D6): a title or a description changes nothing it
// measures. A new base branch arrives as the same event, and it does: another merge candidate, other
// changed-file ranges. GitHub cannot tell the two apart in a workflow trigger, so the required
// `workflow hygiene` context stays red here until a push or a reopen starts CI against the new base,
// or the pull request goes back to the base CI measured last.
//
// GitHub files a CI run under its commit and branch and names neither the pull request that started
// it nor its base. ci.yml therefore writes both into its run name. The newest CI run of this pull request
// on this head must name the base the pull request has now, and so must the one that started last,
// when somebody re-ran an older one. Comparing with the time of the base change instead would trust a
// run that GitHub created after that change for a push from before it.
//
// An event that starts CI itself cannot find its run yet, so the base it names must be the current
// one. A re-run keeps its old event and is judged by the recorded runs. An unreadable answer fails
// the check.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readFound } from "./lib/github-api.mjs";
import { spawnHostExecutable } from "./lib/host-command.mjs";

const PAGE_SIZE = 100;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

/** The start of ci.yml's `run-name`. A branch name holds no space and no colon, a title follows both. */
const RUN_NAME = /^PR (?<number>[1-9]\d*) into (?<base>[^\s:]+): /u;

/** The pull request a CI run started for and the base it measured, or undefined without that name. */
export function measuredPullRequest(run) {
  return RUN_NAME.exec(String(run?.display_title))?.groups;
}

/** The events that start CI, and every other workflow that judges the merge candidate. */
const CI_STARTS = new Set(["opened", "reopened", "synchronize"]);

const MEASURE_AGAIN =
  "Push a commit, or close and reopen the pull request, so that CI measures the current base.";

/** The base branch the pull request has now. */
function currentBase(runGh, repository, number) {
  const path = `repos/${repository}/pulls/${String(number)}`;
  const ref = readFound(runGh, path, "the pull request")?.base?.ref;
  if (typeof ref !== "string" || ref === "") throw new Error("the pull request names no base");
  return ref;
}

/** The CI runs of this pull request on this head, with the base each one measured. */
function ownRuns(runGh, repository, number, sha) {
  const path = `repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=pull_request&per_page=${String(PAGE_SIZE)}`;
  const runs = readFound(runGh, path, "the CI runs of this head")?.workflow_runs;
  if (!Array.isArray(runs)) throw new Error("the CI run answer is not a list");
  if (runs.length >= PAGE_SIZE) throw new Error("this head has too many CI runs to judge");
  const own = runs
    .map((run) => ({
      order: run?.run_number,
      started: Date.parse(String(run?.run_started_at)),
      ...measuredPullRequest(run),
    }))
    .filter((run) => run.number === String(number));
  if (own.some((run) => !Number.isSafeInteger(run.order) || Number.isNaN(run.started)))
    throw new Error("a CI run carries no usable number or start");
  return own;
}

/**
 * The bases that count as measured last. The newest run started every other workflow that judges the
 * merge candidate as well; a re-run of an older one replaces the CI results alone. So both must agree.
 */
function measuredBases(runs) {
  const newest = Math.max(...runs.map((run) => run.order));
  const last = Math.max(...runs.map((run) => run.started));
  return runs.filter((run) => run.order === newest || run.started === last).map((run) => run.base);
}

function identityOf(event, repository) {
  const { number, head } = event?.pull_request ?? {};
  if (!Number.isSafeInteger(number) || number <= 0 || !COMMIT_SHA.test(String(head?.sha))) {
    throw new Error("the event names no usable pull request");
  }
  if (!REPOSITORY.test(String(repository))) throw new Error("GITHUB_REPOSITORY is not owner/name");
  return { number, sha: head.sha };
}

/**
 * The problem with the measured base of this pull request, or undefined.
 * @param {{ event: any, repository: string | undefined, rerun: boolean, runGh: Function }} input
 */
export function staleBaseProblem({ event, repository, rerun, runGh }) {
  const { number, sha } = identityOf(event, repository);
  const current = currentBase(runGh, repository, number);
  const measured =
    CI_STARTS.has(event.action) && !rerun
      ? [event.pull_request.base?.ref]
      : measuredBases(ownRuns(runGh, repository, number, sha));
  if (measured.length > 0 && measured.every((base) => base === current)) return undefined;
  const other = measured.find((base) => base !== current);
  return measured.length === 0
    ? `no CI run of this head names this pull request. If CI has only just started, re-run this check. ${MEASURE_AGAIN}`
    : `CI measured this head against ${String(other)}, and the base branch is ${current} now. ${MEASURE_AGAIN}`;
}

export function main({
  env = process.env,
  runGh = (args) => spawnHostExecutable("gh", args),
  log = console.log,
  error = console.error,
} = {}) {
  try {
    const event = JSON.parse(readFileSync(String(env.GITHUB_EVENT_PATH), "utf8"));
    const problem = staleBaseProblem({
      event,
      repository: env.GITHUB_REPOSITORY,
      // GitHub counts the first attempt of a run as 1; a missing number is judged like a re-run.
      rerun: env.GITHUB_RUN_ATTEMPT !== "1",
      runGh,
    });
    if (problem === undefined) {
      log("pull-request-base: PASS - CI measures the current base branch");
      return 0;
    }
    error(`pull-request-base: ${problem}`);
  } catch (error_) {
    const reason = error_ instanceof Error ? error_.message : "unknown error";
    error(`pull-request-base: the base branch could not be verified (${reason})`);
  }
  return 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
