#!/usr/bin/env node
// Refuses an edited pull request whose base branch changed after its last CI run started.
//
// ci.yml does not run for `edited` events (ADR-0178 D6): a title or a description changes nothing it
// measures. A new base branch arrives as the same event, and it does: another merge candidate, other
// changed-file ranges. GitHub cannot tell the two apart in a workflow trigger, so the required
// `workflow hygiene` context stays red here until a push or a reopen starts CI against the new base.
// Later text edits ask again, so they cannot turn that red green.
//
// GitHub files a CI run under its commit and branch and names no pull request that started it. So a
// run counts when this pull request was reopened or marked ready after the change, or while no other
// pull request of the same branch could have started it.
//
// Every other pull-request event starts CI itself, against the base it names. A re-run of such a run
// keeps its old event, so the base it names must still be the pull request's base: a re-run from
// before a retarget cannot turn the red green either. An unreadable answer fails the check.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readFound } from "./lib/github-api.mjs";
import { spawnHostExecutable } from "./lib/host-command.mjs";

const PAGE_SIZE = 100;
const PAGE_LIMIT = 50;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

/** GitHub changes the base itself when the old base branch is merged and deleted. */
const BASE_CHANGES = new Set(["base_ref_changed", "automatic_base_change_succeeded"]);

/** Events of this pull request that start CI against the base it has at that moment (ci.yml `types`). */
const CI_STARTS = new Set(["reopened", "ready_for_review"]);

const STALE_BASE =
  "the base branch changed after the last CI run of this head started. Push a commit, or close " +
  "and reopen the pull request, so that CI measures the new base.";

const SHARED_BRANCH =
  "the base branch changed, and another pull request uses the same branch, so a CI run may belong to " +
  "either. Close and reopen this pull request, so that CI measures the new base.";

function timeOf(value, label) {
  const time = Date.parse(String(value));
  if (Number.isNaN(time)) throw new Error(`${label} carries no usable time`);
  return time;
}

function listOf(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} is not a list`);
  return value;
}

function newestTime(events, names) {
  const times = events
    .filter((event) => names.has(event?.event))
    .map((event) => timeOf(event.created_at, `the event ${event.event}`));
  return times.length === 0 ? undefined : Math.max(...times);
}

/** Every event of the pull request; an endless list fails instead of hiding a base change. */
function pullRequestEvents(runGh, repository, number) {
  const all = [];
  for (let page = 1; page <= PAGE_LIMIT; page += 1) {
    const path = `repos/${repository}/issues/${String(number)}/events?per_page=${String(PAGE_SIZE)}&page=${String(page)}`;
    const events = listOf(readFound(runGh, path, "the pull-request events"), "the event answer");
    all.push(...events);
    if (events.length < PAGE_SIZE) return all;
  }
  throw new Error(`the pull request has more than ${String(PAGE_LIMIT)} pages of events`);
}

/** Whether a CI run of this head and branch was created after `changed`; a re-run keeps its old time. */
function ranAfter(runGh, repository, head, changed) {
  const path = `repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${head.sha}&event=pull_request&per_page=${String(PAGE_SIZE)}`;
  const answer = readFound(runGh, path, "the CI runs of this head");
  return listOf(answer?.workflow_runs, "the CI run answer")
    .filter(
      (run) => run?.head_branch === head.ref && run.head_repository?.full_name === head.repository,
    )
    .some((run) => timeOf(run.created_at, "a CI run") > changed);
}

/** Whether another pull request of the same branch was still open after `changed`. */
function sharesBranch(runGh, repository, number, head, changed) {
  const branch = encodeURIComponent(`${head.repository.split("/")[0]}:${head.ref}`);
  const path = `repos/${repository}/pulls?state=all&head=${branch}&per_page=${String(PAGE_SIZE)}`;
  const pulls = listOf(readFound(runGh, path, "the pull requests of this branch"), "the pull list");
  if (pulls.length >= PAGE_SIZE) throw new Error("the branch has too many pull requests to judge");
  return pulls.some(
    (pull) =>
      pull?.number !== number &&
      (pull?.closed_at === null || timeOf(pull?.closed_at, "a closed pull request") > changed),
  );
}

function identityOf(event, repository) {
  const { number, head = {} } = event?.pull_request ?? {};
  const { ref, repo, sha } = head;
  if (!Number.isSafeInteger(number) || number <= 0 || !COMMIT_SHA.test(String(sha))) {
    throw new Error("the event names no usable pull request");
  }
  if (!REPOSITORY.test(String(repository))) throw new Error("GITHUB_REPOSITORY is not owner/name");
  return { head: { ref, repository: repo?.full_name, sha }, number };
}

function requireBranch(head) {
  if (typeof head.ref !== "string" || head.ref === "" || !REPOSITORY.test(String(head.repository)))
    throw new Error("the event names no usable head branch");
}

/** The base branch the pull request has now. */
function currentBase(runGh, repository, number) {
  const answer = readFound(
    runGh,
    `repos/${repository}/pulls/${String(number)}`,
    "the pull request",
  );
  const ref = answer?.base?.ref;
  if (typeof ref !== "string" || ref === "") throw new Error("the pull request names no base");
  return ref;
}

/** The problem with a text edit: whether CI measured the newest base this pull request received. */
function editProblem(runGh, repository, number, head) {
  const events = pullRequestEvents(runGh, repository, number);
  const changed = newestTime(events, BASE_CHANGES);
  // The same second proves no order, so only something later than the change has read the new base.
  if (changed === undefined) return undefined;
  requireBranch(head);
  // Asked first: GitHub starts no run for a pull request with a merge conflict, not even on a reopen.
  if (!ranAfter(runGh, repository, head, changed)) return STALE_BASE;
  if (newestTime(events, CI_STARTS) > changed) return undefined;
  return sharesBranch(runGh, repository, number, head, changed) ? SHARED_BRANCH : undefined;
}

/** The problem with the measured base of this pull-request event, or undefined. */
export function staleBaseProblem(event, repository, runGh) {
  const { head, number } = identityOf(event, repository);
  if (event.action !== "edited") {
    const named = event.pull_request.base?.ref;
    return currentBase(runGh, repository, number) === named ? undefined : STALE_BASE;
  }
  if (event.changes?.base !== undefined) return STALE_BASE;
  return editProblem(runGh, repository, number, head);
}

export function main({
  env = process.env,
  runGh = (args) => spawnHostExecutable("gh", args),
  log = console.log,
  error = console.error,
} = {}) {
  try {
    const event = JSON.parse(readFileSync(String(env.GITHUB_EVENT_PATH), "utf8"));
    const problem = staleBaseProblem(event, env.GITHUB_REPOSITORY, runGh);
    if (problem === undefined) {
      log("pull-request-base: PASS - CI measures the current base branch");
      return 0;
    }
    error(`pull-request-base: ${problem}`);
  } catch (failure) {
    const reason = failure instanceof Error ? failure.message : "unknown error";
    error(`pull-request-base: the base branch could not be verified (${reason})`);
  }
  return 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
