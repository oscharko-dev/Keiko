// #4804: the release qualifications a pull request already proved on the byte-identical tree.
//
// Two release jobs run the same committed qualification as a pull-request workflow on the same tree:
// the staged customer-shape Workbench journey and the macOS native boundary. Both need a hosted macOS
// arm64 runner, which GitHub often cannot assign (1.5.17 lost three publish attempts to it), and both
// already passed on the pull request whose head carries the released tree (ADR-0178). The release
// reuses that proof instead of executing it again, and runs the job as before whenever the proof
// cannot be bound exactly. The release workflow decides with this module and the publisher decides
// again with a fresh read of the same facts, so neither trusts the other's output.

import { readGithub } from "./github-api.mjs";
import { readTreeIdenticalCheckRuns } from "./release-automation.mjs";

export const TREE_PROVEN_RELEASE_JOBS = Object.freeze([
  Object.freeze({
    output: "customer-shape",
    releaseJob: "Qualify staged Coding Workbench on customer shape",
    pullRequestCheck: "Qualify staged Coding Workbench on macOS 26",
    workflowPath: ".github/workflows/coding-workbench-customer-shape.yml",
  }),
  Object.freeze({
    output: "native-boundary",
    releaseJob: "Prove the macOS native boundary / macOS native boundary from the model's shell",
    pullRequestCheck: "macOS native boundary from the model's shell",
    workflowPath: ".github/workflows/macos-native-boundary.yml",
  }),
]);

const JOB_URL = /\/actions\/runs\/(\d+)\/job\/(\d+)$/u;

function found(runGh, path) {
  const read = readGithub(runGh, path);
  return read.kind === "found" ? read.value : undefined;
}

function uniqueSuccessfulCheck(checkRuns, name) {
  const matching = checkRuns.filter((run) => run?.name === name);
  if (matching.length !== 1) return undefined;
  const [check] = matching;
  return check.status === "completed" &&
    check.conclusion === "success" &&
    check.app?.slug === "github-actions"
    ? check
    : undefined;
}

function sameRepository(run, repository) {
  return run?.repository?.full_name === repository && run.head_repository?.full_name === repository;
}

function successfulJobOf(job, runId, check) {
  return (
    String(job?.run_id) === runId &&
    job.head_sha === check.head_sha &&
    job.status === "completed" &&
    job.conclusion === "success"
  );
}

function pullRequestRunOf(run, job, check, workflowPath, repository) {
  return (
    run?.id === job.run_id &&
    run.event === "pull_request" &&
    run.head_sha === check.head_sha &&
    run.path === workflowPath &&
    sameRepository(run, repository)
  );
}

/** The check run's job and workflow run, bound to the committed pull-request workflow. */
function boundToWorkflow(runGh, repository, check, workflowPath) {
  const [, runId, jobId] = JOB_URL.exec(String(check.details_url ?? "")) ?? [];
  if (runId === undefined) return false;
  const job = found(runGh, `repos/${repository}/actions/jobs/${jobId}`);
  if (!successfulJobOf(job, runId, check)) return false;
  const run = found(runGh, `repos/${repository}/actions/runs/${runId}`);
  return pullRequestRunOf(run, job, check, workflowPath, repository);
}

/**
 * The release jobs whose qualification a same-repository pull request proved on the tree of `sha`:
 * one successful GitHub Actions check of the expected name, whose job ran in the committed
 * pull-request workflow on that head. Every unreadable or ambiguous fact proves nothing.
 *
 * @returns {Set<string>} release job names
 */
export function treeProvenReleaseJobs({ runGh, repository, sha }) {
  const checkRuns = readTreeIdenticalCheckRuns(runGh, repository, sha);
  const proven = new Set();
  for (const entry of TREE_PROVEN_RELEASE_JOBS) {
    const check = uniqueSuccessfulCheck(checkRuns, entry.pullRequestCheck);
    if (check !== undefined && boundToWorkflow(runGh, repository, check, entry.workflowPath)) {
      proven.add(entry.releaseJob);
    }
  }
  return proven;
}

/** GitHub step outputs for release.yml: `<output>=proven` or `<output>=run` per job. */
function treeProofOutputs(proven) {
  return TREE_PROVEN_RELEASE_JOBS.map(
    (entry) => `${entry.output}=${proven.has(entry.releaseJob) ? "proven" : "run"}\n`,
  ).join("");
}

/**
 * The run behind scripts/release-tree-proof.mjs in the authorize job: which release qualifications
 * the pull request already proved on this tag's tree. Its outputs only skip a job; the publisher
 * re-derives the same facts itself before it accepts a skipped qualification.
 */
export function runReleaseTreeProof({ env, runGh }) {
  const repository = env.GITHUB_REPOSITORY;
  const sha = env.GITHUB_SHA;
  if (!/^[\w.-]+\/[\w.-]+$/u.test(String(repository)) || !/^[0-9a-f]{40}$/u.test(String(sha))) {
    throw new Error("GITHUB_REPOSITORY and GITHUB_SHA must name the release commit.");
  }
  const proven = treeProvenReleaseJobs({ runGh, repository, sha });
  const names = [...proven];
  return {
    line:
      names.length === 0
        ? `Release tree proof: no pull-request proof binds to ${sha}; every qualification runs.`
        : `Release tree proof: reusing the pull-request proof of ${names.join(", ")} for ${sha}.`,
    outputs: treeProofOutputs(proven),
  };
}
