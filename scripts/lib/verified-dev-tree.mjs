// ADR-0178: the required checks of a squash merge come from one exact, green dev PR head.
import { readFound } from "./github-api.mjs";
import { spawnHostExecutable } from "./host-command.mjs";

const SHA = /^[0-9a-f]{40}$/u;
const ACTIONS_APP = 15368;
const SOCKET_APP = 156372;
const CHECK_PAGE_SIZE = 100;
const CHECK_PAGE_LIMIT = 10;

// Keep these app bindings aligned with CONTRIBUTING.md and the dev branch protection rule.
export const DEV_CHECKS = Object.freeze({
  ci: [ACTIONS_APP, "ci.yml"],
  "workflow hygiene": [ACTIONS_APP, "workflow-hygiene.yml"],
  "Analyze (actions)": [ACTIONS_APP, "codeql.yml"],
  "Analyze (javascript-typescript)": [ACTIONS_APP, "codeql.yml"],
  "Build, scan, SBOM, smoke": [ACTIONS_APP, "ci.yml"],
  ui: [ACTIONS_APP, "ci.yml"],
  "Review dependency diff (dev/main)": [ACTIONS_APP, "dependency-review.yml"],
  "Socket Security: Project Report": [SOCKET_APP],
  "Socket Security: Pull Request Alerts": [SOCKET_APP],
});

function isSha(value) {
  return typeof value === "string" && SHA.test(value);
}

function readsWithToken(token) {
  const env = { ...process.env, GH_TOKEN: token };
  return (path) => readFound((args) => spawnHostExecutable("gh", args, { env }), path, path);
}

function readChecks(read, root, sha) {
  const checks = [];
  for (let page = 1; page <= CHECK_PAGE_LIMIT; page += 1) {
    const result = read(
      `${root}/commits/${sha}/check-runs?filter=latest&per_page=${CHECK_PAGE_SIZE}&page=${page}`,
    );
    if (!Array.isArray(result?.check_runs)) throw new Error("PR check listing is malformed");
    checks.push(...result.check_runs);
    if (result.check_runs.length < CHECK_PAGE_SIZE) return checks;
  }
  throw new Error("PR check listing exceeds the page limit");
}

function matchingPull(pulls, repository, sha) {
  if (!Array.isArray(pulls)) return undefined;
  const matches = pulls.filter(
    (pull) =>
      pull?.merge_commit_sha === sha &&
      Number.isFinite(Date.parse(pull.merged_at)) &&
      pull.base?.ref === "dev" &&
      pull.base.repo?.full_name === repository,
  );
  if (matches.length !== 1) return undefined;
  const [pull] = matches;
  return Number.isSafeInteger(pull.number) && isSha(pull.head?.sha) && isSha(pull.base.sha)
    ? pull
    : undefined;
}

function wasGreenAtMerge(check, pull) {
  const completed = Date.parse(check.completed_at);
  return (
    check.head_sha === pull.head.sha &&
    check.status === "completed" &&
    check.conclusion === "success" &&
    Number.isFinite(completed) &&
    completed <= Date.parse(pull.merged_at)
  );
}

function pullRequestRun(check, workflow, context) {
  const id = /\/actions\/runs\/(\d+)\/job\/\d+$/u.exec(check.details_url ?? "")?.[1];
  if (id === undefined) return undefined;
  const { read, root, pull, runs } = context;
  if (!runs.has(id)) runs.set(id, read(`${root}/actions/runs/${id}`));
  const run = runs.get(id);
  return run && isBoundPullRequestRun(run, id, pull, workflow) ? id : undefined;
}

function isBoundPullRequestRun(run, id, pull, workflow) {
  return (
    String(run.id) === id &&
    run.head_sha === pull.head.sha &&
    run.event === "pull_request" &&
    run.repository?.full_name === pull.base.repo.full_name &&
    run.path === `.github/workflows/${workflow}`
  );
}

export function recordedTree(context, runId, artifactName) {
  const { read, root } = context;
  const key = `${runId}/${artifactName}`;
  if (context.receipts.has(key)) return context.receipts.get(key);
  const listing = read(`${root}/actions/runs/${runId}/artifacts?name=${artifactName}&per_page=100`);
  const found =
    listing?.total_count === 1 &&
    listing.artifacts?.some(
      (artifact) =>
        artifact.name === artifactName &&
        artifact.expired === false &&
        String(artifact.workflow_run?.id) === runId,
    );
  context.receipts.set(key, found);
  return found;
}

export function codeqlTreeReceipt(language, treeSha) {
  if (!(language === "actions" || language === "javascript-typescript") || !isSha(treeSha)) {
    throw new Error("CodeQL receipt requires a governed language and Git tree SHA");
  }
  return `codeql-candidate-${language}-${treeSha}`;
}

function latestCheck(name, [appId, workflow], context) {
  const matching = context.checks
    .filter(
      (check) => check?.name === name && check.app?.id === appId && Number.isSafeInteger(check.id),
    )
    .map((check) => ({
      check,
      runId: workflow === undefined ? undefined : pullRequestRun(check, workflow, context),
    }))
    .filter(({ runId }) => workflow === undefined || runId !== undefined)
    .toSorted((left, right) => right.check.id - left.check.id);
  return matching[0];
}

export function proofForCheck(name, binding, context, receipt) {
  const [, workflow] = binding;
  const candidate = latestCheck(name, binding, context);
  if (!candidate || !wasGreenAtMerge(candidate.check, context.pull)) return false;
  const { runId } = candidate;
  if (workflow === "ci.yml") {
    const { treeSha, pull } = context;
    return (
      recordedTree(context, runId, `ci-candidate-tree-${treeSha}-base-${pull.base.sha}`) &&
      (receipt === undefined || recordedTree(context, runId, receipt))
    );
  }
  if (workflow === "codeql.yml") {
    const language = name.slice("Analyze (".length, -1);
    return recordedTree(context, runId, codeqlTreeReceipt(language, context.treeSha));
  }
  if (workflow === undefined) return true;
  const { treeSha, pull } = context;
  return recordedTree(
    context,
    runId,
    `${workflow.slice(0, -4)}-candidate-${treeSha}-base-${pull.base.sha}`,
  );
}

function matchedSquashTree(commit, baseSha) {
  const treeSha = commit?.commit?.tree?.sha;
  if (!isSha(treeSha) || commit.parents?.length !== 1 || commit.parents[0]?.sha !== baseSha) {
    throw new Error("the merge does not have the PR base as its single parent");
  }
  return treeSha;
}

function matchTree(read, root, sha, pull) {
  const treeSha = matchedSquashTree(read(`${root}/commits/${sha}`), pull.base.sha);
  const head = read(`${root}/commits/${pull.head.sha}`);
  if (head?.commit?.tree?.sha !== treeSha) throw new Error("the squash and PR head trees differ");
  return treeSha;
}

export function readDevTreeContext({ repository, sha, read }) {
  if (!isSha(sha) || !/^[\w.-]+\/[\w.-]+$/u.test(repository)) {
    throw new Error("the repository or integration SHA is invalid");
  }
  const root = `repos/${repository}`;
  const pull = matchingPull(read(`${root}/commits/${sha}/pulls?per_page=100`), repository, sha);
  if (!pull) throw new Error("no unique merged PR to dev points to this SHA");
  const treeSha = matchTree(read, root, sha, pull);
  const checks = readChecks(read, root, pull.head.sha);
  return { checks, pull, read, root, runs: new Map(), receipts: new Map(), treeSha };
}

/** Resolve all required checks together. A fresh dev check can never replace an incomplete PR. */
export function resolveVerifiedDevTree({
  repository,
  sha,
  token,
  read = readsWithToken(token),
  release,
}) {
  try {
    const context = readDevTreeContext({ repository, sha, read });
    const { pull, treeSha } = context;
    const missing = Object.entries(DEV_CHECKS)
      .filter(([name, binding]) => !proofForCheck(name, binding, context))
      .map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`PR #${pull.number} lacked green proof at merge for ${missing.join(", ")}`);
    }
    if (release && !hasReleaseInputs(context)) {
      throw new Error(`PR #${pull.number} did not prove the release evidence pins on this tree`);
    }
    return { verified: true, number: pull.number, headSha: pull.head.sha, treeSha };
  } catch (error) {
    return { verified: false, reason: `Incomplete dev PR proof for ${sha}. ${error.message}` };
  }
}

function provingCiRuns(context) {
  if (context.greenCiRuns !== undefined) return context.greenCiRuns;
  const { pull, read, root, treeSha } = context;
  const listing = read(
    `${root}/actions/workflows/ci.yml/runs?head_sha=${pull.head.sha}&event=pull_request&status=success&per_page=20`,
  );
  context.greenCiRuns = (listing?.workflow_runs ?? []).filter(
    (run) =>
      Number.isSafeInteger(run.id) &&
      run.path === ".github/workflows/ci.yml" &&
      run.repository?.full_name === pull.base.repo.full_name &&
      run.head_sha === pull.head.sha &&
      run.event === "pull_request" &&
      run.conclusion === "success" &&
      recordedTree(context, String(run.id), `ci-candidate-tree-${treeSha}-base-${pull.base.sha}`),
  );
  return context.greenCiRuns;
}

export function previousCiProofForCheck(context, name, receipt) {
  const { read, root, pull } = context;
  return provingCiRuns(context).some((run) => {
    if (run.head_repository?.full_name !== pull.base.repo.full_name) return false;
    if (!recordedTree(context, String(run.id), receipt)) return false;
    const jobs = read(`${root}/actions/runs/${run.id}/jobs?per_page=100`)?.jobs;
    return (
      Array.isArray(jobs) &&
      jobs.some((job) => job?.name === name && job.run_id === run.id && wasGreenAtMerge(job, pull))
    );
  });
}

/** A title/body replay can skip a reusable caller without creating a child check run. */
export function proofForReusableCiCheck(context, name, receipt) {
  const latest = latestCheck(name, DEV_CHECKS.ci, context);
  if (latest === undefined || latest.check.conclusion === "skipped") {
    return previousCiProofForCheck(context, name, receipt);
  }
  if (!proofForCheck(name, DEV_CHECKS.ci, context, receipt)) return false;
  const { pull, read, root, runs } = context;
  if (runs.get(latest.runId)?.head_repository?.full_name !== pull.base.repo.full_name) return false;
  const jobId = /\/job\/(\d+)$/u.exec(latest.check.details_url)?.[1];
  const job = read(`${root}/actions/jobs/${jobId}`);
  return String(job?.run_id) === latest.runId && wasGreenAtMerge(job, pull);
}

function hasReleaseInputs(context) {
  const { treeSha } = context;
  const receipt = `release-pr-inputs-${treeSha}`;
  for (const [runId, run] of context.runs) {
    if (run.path === ".github/workflows/ci.yml" && recordedTree(context, runId, receipt))
      return true;
  }
  // A title/body edit runs a new ci aggregate and reuses an earlier complete CI run.
  return provingCiRuns(context).some((run) => recordedTree(context, String(run.id), receipt));
}

export function assertVerifiedDevTree(config) {
  const proof = resolveVerifiedDevTree(config);
  if (!proof.verified) throw new Error(proof.reason);
  return proof;
}
