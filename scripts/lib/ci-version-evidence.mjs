import {
  acceptMergedPullCandidate,
  correctionEntries,
  MAC_PROOF_JOB,
  MAC_SMOKE_JOB,
} from "../resolve-verified-tree-evidence.mjs";
import { samePull } from "../resolve-ci-correction.mjs";

async function measurements(root, run, read) {
  const { jobs, total_count: total } = await read(
    `${root}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (jobs.length !== total || total > 100) return new Map();
  const results = new Map();
  for (const job of jobs) {
    if (
      job.head_sha !== run.head_sha ||
      job.run_id !== run.id ||
      job.run_attempt !== run.run_attempt ||
      results.has(job.name)
    )
      return new Map();
    results.set(job.name, job.status === "completed" ? job.conclusion : "unknown");
  }
  return results;
}

function matchingProducer(run, repo) {
  return (
    Number.isSafeInteger(run?.id) &&
    run.repository?.full_name === repo &&
    run.head_repository?.full_name === repo &&
    Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

function fromDev(run, repo, base) {
  return (
    matchingProducer(run, repo) &&
    run.event === "push" &&
    run.path === ".github/workflows/ci.yml" &&
    run.head_branch === "dev" &&
    run.head_sha === base &&
    run.status === "completed" &&
    run.conclusion === "success"
  );
}

async function exactTree(root, base, pull, read) {
  const first = await read(`${root}/git/commits/${base}`);
  const second = await read(`${root}/git/commits/${pull.headSha}`);
  if (
    first.sha !== base ||
    second.sha !== pull.headSha ||
    !first.tree?.sha ||
    first.tree.sha !== second.tree?.sha
  )
    return false;
  return true;
}

async function originOf(root, repo, base, read) {
  const pulls = await read(`${root}/commits/${base}/pulls?per_page=100`);
  if (pulls.length !== 1) return null;
  const [pr] = pulls;
  const pull = acceptMergedPullCandidate(pr, base);
  if (
    !pull ||
    pull.base !== "dev" ||
    pr.head.repo?.full_name !== repo ||
    pr.base.repo?.full_name !== repo
  )
    return null;
  if (!(await exactTree(root, base, pull, read))) return null;
  return pull;
}

async function mergedMeasurements(root, repo, base, read) {
  const pull = await originOf(root, repo, base, read);
  if (!pull) return new Map();
  const page = await read(
    `${root}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pull.headSha}&per_page=1`,
  );
  const [producer] = page.workflow_runs;
  if (
    !producer ||
    !samePull(producer, { ...pull, repo }) ||
    producer.head_sha !== pull.headSha ||
    producer.status !== "completed" ||
    !Number.isSafeInteger(producer.run_attempt) ||
    producer.run_attempt < 1
  )
    return new Map();
  return measurements(root, producer, read);
}

function missingChecks(results) {
  // These two hosted contexts can only report a deferred measurement. Their
  // real native checks belong to the separate Mac receipt and nightly control.
  return correctionEntries().filter(
    ({ name }) =>
      name !== MAC_PROOF_JOB && name !== MAC_SMOKE_JOB && results.get(name) !== "success",
  );
}

// The green dev push is mandatory. Some jobs on it only report measurements
// from the merged head. Bind each missing result to a successful producer leg
// of that exact tree. A partial producer never lends a failed or absent job.
export async function greenBase(repo, base, read) {
  const root = `/repos/${repo}`;
  const page = await read(
    `${root}/actions/workflows/ci.yml/runs?event=push&branch=dev&head_sha=${base}&per_page=1`,
  );
  if (page.workflow_runs?.length !== 1) return false;
  const [run] = page.workflow_runs;
  if (!fromDev(run, repo, base)) return false;
  const current = await measurements(root, run, read);
  if (current.get("ci") !== "success" || current.get("Verified tree") !== "success") return false;
  const missing = missingChecks(current);
  if (!missing.length) return true;
  if (!missing.every(({ name }) => current.get(name) === "skipped" || !current.has(name)))
    return false;
  const prior = await mergedMeasurements(root, repo, base, read);
  return missing.every(({ name }) => prior.get(name) === "success");
}
