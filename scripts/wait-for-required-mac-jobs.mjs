#!/usr/bin/env node
// The boundary proofs of a pull request are not required for its merge, yet they ask GitHub for the
// same hosted Mac as two jobs behind the required `ci` check. GitHub has no priority, so this waits on
// Linux until those jobs of the pull request's run no longer ask for a Mac, and only then the boundary
// asks for its own. A release is not held back: its publish reads this proof. This is a matter of order and never a
// gate: whatever cannot be read, and any wait beyond the limit, lets the boundary start.

import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";

import { startedDirectly } from "./lib/started-directly.mjs";
import {
  api,
  MAC_PROOF_JOB,
  MAC_SMOKE_JOB,
  requireEnv,
} from "./resolve-verified-tree-evidence.mjs";

export const REQUIRED_MAC_JOBS = Object.freeze([MAC_SMOKE_JOB, MAC_PROOF_JOB]);

const POLL_MS = 2 * 60_000;
const LIMIT_MS = 60 * 60_000;
const UNREADABLE_LIMIT = 5;
const JOBS_PER_PAGE = 30;
const MAX_JOB_PAGES = 10;

// A leg our Mac answers runs on Linux, where it waits for the proof: it asks for no hosted Mac.
const onLinux = (job) => (job.labels ?? []).some((label) => label.startsWith("ubuntu-"));

/** True once no required job of the run can still ask for a hosted Mac. */
export function requiredMacJobsEnded(run, jobs) {
  if (run.status === "completed") return true;
  return REQUIRED_MAC_JOBS.every((name) =>
    jobs.some((job) => job.name === name && (job.status === "completed" || onLinux(job))),
  );
}

async function latestJobs(repo, runId, read) {
  const jobs = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const path = `/repos/${repo}/actions/runs/${String(runId)}/jobs?filter=latest&per_page=${String(JOBS_PER_PAGE)}&page=${String(page)}`;
    const listed = (await read(path)).jobs; // NOSONAR javascript:S9382 -- one page after another
    jobs.push(...listed);
    if (listed.length < JOBS_PER_PAGE) break;
  }
  return jobs;
}

/** The newest pull-request run of ci.yml for the head, asked until it exists. */
async function requiredJobsAreOver({ repo, head }, read) {
  const path = `/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${head}&event=pull_request&per_page=1`;
  const [run] = (await read(path)).workflow_runs;
  if (run === undefined) return false;
  return requiredMacJobsEnded(run, await latestJobs(repo, run.id, read));
}

async function versionAt(repo, ref, read) {
  const file = await read(`/repos/${repo}/contents/package.json?ref=${ref}`);
  return JSON.parse(Buffer.from(file.content, "base64").toString("utf8")).version;
}

// Against the merge candidate, as the verifier judges it: a branch behind dev across a release cut
// differs from the base in its version without releasing anything.
async function releasesAVersion({ repo, base, merge }, read) {
  return (await versionAt(repo, base, read)) !== (await versionAt(repo, merge, read));
}

/** Waits, and says in one line why the boundary may start now. */
export async function waitForRequiredMacJobs(change, { read, now = Date.now, wait = delay }) {
  const deadline = now() + LIMIT_MS;
  let unreadable = 0;
  try {
    if (await releasesAVersion(change, read)) return "A release is not held back.";
  } catch (error) {
    return `The version could not be read (${error.message}); nothing is held back.`;
  }
  while (now() < deadline) {
    try {
      if (await requiredJobsAreOver(change, read)) {
        return "The required macOS jobs of this head ask for no more Macs.";
      }
      unreadable = 0;
    } catch (error) {
      unreadable += 1;
      if (unreadable >= UNREADABLE_LIMIT) {
        return `The run of ci.yml could not be read (${error.message}); no longer waiting.`;
      }
    }
    await wait(POLL_MS); // NOSONAR javascript:S9382 -- a poll: it follows the previous answer
  }
  return "The required macOS jobs did not end within an hour; no longer waiting.";
}

export async function main(env = process.env, clock = {}) {
  const change = {
    repo: env.GITHUB_REPOSITORY,
    base: env.BASE_SHA,
    head: env.HEAD_SHA,
    merge: env.GITHUB_SHA,
  };
  if (!Object.values(change).every(Boolean)) {
    console.error(
      "wait-for-required-mac-jobs: GITHUB_REPOSITORY, GITHUB_SHA, BASE_SHA and HEAD_SHA are needed",
    );
    return 2;
  }
  const token = env.GITHUB_TOKEN ?? requireEnv("GITHUB_TOKEN");
  console.log(await waitForRequiredMacJobs(change, { read: (path) => api(path, token), ...clock }));
  return 0;
}

if (startedDirectly(import.meta.url)) process.exitCode = await main();
