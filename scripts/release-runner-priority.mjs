#!/usr/bin/env node
// Free hosted pools have no job priorities. Clear only work this release may safely supersede.
import { readFound } from "./lib/github-api.mjs";
import { spawnHostExecutable } from "./lib/host-command.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { assertVerifiedDevTree } from "./lib/verified-dev-tree.mjs";

export const RELEASE_RUNNER_LABELS = Object.freeze([
  "ubuntu-latest",
  "macos-15",
  "macos-15-intel",
  "windows-2025",
]);
const ACTIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
const RUN_EVENTS = ["schedule", "pull_request"];

function eligibleRun(run, repository, releaseRunId, event) {
  return (
    Number.isSafeInteger(run?.id) &&
    run.id > 0 &&
    run.id !== releaseRunId &&
    run.event === event &&
    run.repository?.full_name === repository &&
    ACTIVE.has(run.status)
  );
}

function competesForRunner(job) {
  return (
    ACTIVE.has(job?.status) &&
    Array.isArray(job.labels) &&
    job.labels.some((label) =>
      RELEASE_RUNNER_LABELS.includes(label === "windows-latest" ? "windows-2025" : label),
    )
  );
}

function associatedPullNumbers(run) {
  if (!Array.isArray(run.pull_requests) || run.pull_requests.length === 0) return [];
  const numbers = run.pull_requests.map((pull) => pull?.number);
  return numbers.every((number) => Number.isSafeInteger(number) && number > 0) ? numbers : [];
}

function isStalePull(run, read, root) {
  const numbers = associatedPullNumbers(run);
  if (numbers.length === 0 || !/^[0-9a-f]{40}$/u.test(run.head_sha)) return false;
  return numbers.every((number) => {
    const pull = read(`${root}/pulls/${number}`);
    if (pull?.number !== number || pull.base?.repo?.full_name !== run.repository.full_name)
      return false;
    if (pull.state === "closed") return true;
    return (
      pull.state === "open" &&
      /^[0-9a-f]{40}$/u.test(pull.head?.sha) &&
      pull.head.sha !== run.head_sha
    );
  });
}

function priorityCandidates({ repository, read, releaseRunId }) {
  const root = `repos/${repository}`;
  return RUN_EVENTS.flatMap((event) =>
    [...ACTIVE].flatMap((status) => {
      const listing = read(`${root}/actions/runs?event=${event}&status=${status}&per_page=100`);
      if (!Array.isArray(listing?.workflow_runs))
        throw new Error("workflow runs listing is malformed");
      return listing.workflow_runs.filter((run) =>
        eligibleRun(run, repository, releaseRunId, event),
      );
    }),
  );
}

export function cancelCompetingRuns({ repository, releaseRunId, read, cancel }) {
  const root = `repos/${repository}`;
  const candidates = new Map(
    priorityCandidates({ repository, read, releaseRunId }).map((run) => [run.id, run]),
  );
  let requested = 0;
  for (const [id, run] of candidates) {
    const jobs = read(`${root}/actions/runs/${id}/jobs?filter=latest&per_page=100`)?.jobs;
    if (!Array.isArray(jobs) || !jobs.some(competesForRunner)) continue;
    if (run.event === "pull_request" && !isStalePull(run, read, root)) continue;
    if (cancel(`${root}/actions/runs/${id}/cancel`)) requested += 1;
  }
  return requested;
}

function main(env) {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GITHUB_TOKEN: token } = env;
  if (env.GITHUB_EVENT_NAME !== "push" || !/^refs\/tags\/v\d+\.\d+\.\d+$/u.test(env.GITHUB_REF)) {
    throw new Error("runner priority requires a stable tag push");
  }
  const runGh = (args) =>
    spawnHostExecutable("gh", args, { env: { ...env, GH_TOKEN: token }, timeout: 15_000 });
  const read = (path) => readFound(runGh, path, path);
  assertVerifiedDevTree({ repository, sha, release: true, read });
  const releaseRunId = Number(env.GITHUB_RUN_ID);
  if (!Number.isSafeInteger(releaseRunId) || releaseRunId <= 0)
    throw new Error("missing release run id");
  const requested = cancelCompetingRuns({
    repository,
    releaseRunId,
    read,
    cancel(path) {
      const result = runGh(["api", "--method", "POST", path]);
      if (result.status === 0) return true;
      if (/\bHTTP (?:404|409)\b/u.test(String(result.stderr))) return false;
      throw new Error(`runner-priority: cannot cancel run ${path.split("/").at(-2)}`);
    },
  });
  console.log(`runner-priority: cancellation requested for ${requested} competing runs.`);
}

if (isMainModule(import.meta.url)) {
  try {
    main(process.env);
  } catch (error) {
    console.error(`runner-priority: ${error.message}`);
    process.exitCode = 1;
  }
}
