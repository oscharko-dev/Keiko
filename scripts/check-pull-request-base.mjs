#!/usr/bin/env node
// Refuses an edited pull request whose base branch changed after its last CI run started.
//
// ci.yml does not run for `edited` events (ADR-0178 D6): a title or a description changes nothing it
// measures. A new base branch arrives as the same event, and it does: another merge candidate, other
// changed-file ranges. GitHub cannot tell the two apart in a workflow trigger, so the required
// `workflow hygiene` context stays red here until a push or a reopen starts CI against the new base.
// Later text edits ask again, so they cannot turn that red green.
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

const STALE_BASE =
  "the base branch changed after the last CI run of this head started. Push a commit, or close " +
  "and reopen the pull request, so that CI measures the new base.";

const SHARED_HEAD =
  "the base branch changed, and another pull request has the same head commit, so nobody can tell " +
  "which of the two CI measured. Push a commit, so that CI measures the new base.";

function timeOf(value, label) {
  const time = Date.parse(String(value));
  if (Number.isNaN(time)) throw new Error(`${label} carries no usable time`);
  return time;
}

function listOf(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} is not a list`);
  return value;
}

/** The time of the newest base change, or undefined when the base never changed. */
function newestBaseChange(runGh, repository, number) {
  const times = [];
  for (let page = 1; page <= PAGE_LIMIT; page += 1) {
    const path = `repos/${repository}/issues/${String(number)}/events?per_page=${String(PAGE_SIZE)}&page=${String(page)}`;
    const events = listOf(readFound(runGh, path, "the pull-request events"), "the event answer");
    for (const event of events) {
      if (BASE_CHANGES.has(event?.event)) times.push(timeOf(event.created_at, "a base change"));
    }
    if (events.length < PAGE_SIZE) return times.length === 0 ? undefined : Math.max(...times);
  }
  throw new Error(`the pull request has more than ${String(PAGE_LIMIT)} pages of events`);
}

/** The time the newest CI run of this head was created; a re-run keeps its old time and base. */
function newestCiRun(runGh, repository, headSha) {
  const path = `repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${headSha}&event=pull_request&per_page=${String(PAGE_SIZE)}`;
  const answer = readFound(runGh, path, "the CI runs of this head");
  const runs = listOf(answer?.workflow_runs, "the CI run answer");
  return Math.max(...runs.map((run) => timeOf(run?.created_at, "a CI run")));
}

/**
 * Whether another pull request, open or closed, has this head commit. GitHub files its CI runs under
 * the same commit and names no pull request that started them.
 */
function sharesHead(runGh, repository, number, headSha) {
  const path = `repos/${repository}/commits/${headSha}/pulls?per_page=${String(PAGE_SIZE)}`;
  const pulls = listOf(readFound(runGh, path, "the pull requests of this head"), "the pull list");
  return pulls.some((pull) => pull?.number !== number && pull?.head?.sha === headSha);
}

function identityOf(event, repository) {
  const number = event?.pull_request?.number;
  const headSha = event?.pull_request?.head?.sha;
  if (!Number.isSafeInteger(number) || number <= 0 || !COMMIT_SHA.test(String(headSha))) {
    throw new Error("the event names no usable pull request");
  }
  if (!REPOSITORY.test(String(repository))) throw new Error("GITHUB_REPOSITORY is not owner/name");
  return { headSha, number };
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

/** The problem with the measured base of this pull-request event, or undefined. */
export function staleBaseProblem(event, repository, runGh) {
  const { headSha, number } = identityOf(event, repository);
  if (event.action !== "edited") {
    const named = event.pull_request.base?.ref;
    return currentBase(runGh, repository, number) === named ? undefined : STALE_BASE;
  }
  if (event.changes?.base !== undefined) return STALE_BASE;
  const changed = newestBaseChange(runGh, repository, number);
  if (changed === undefined) return undefined;
  if (sharesHead(runGh, repository, number, headSha)) return SHARED_HEAD;
  // The same second proves no order, so only a CI run created later has read the new base.
  return newestCiRun(runGh, repository, headSha) > changed ? undefined : STALE_BASE;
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
