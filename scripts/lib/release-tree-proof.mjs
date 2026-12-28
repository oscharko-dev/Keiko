// The authorization job and the publisher independently read the scheduled
// qualification on the publication commit. Missing evidence runs the release job.
import { readGithub } from "./github-api.mjs";
import { readQualificationChecks } from "./release-automation.mjs";

// The same display names must bind the job and the result.
export const TREE_PROVEN_RELEASE_JOBS = Object.freeze([
  Object.freeze({
    output: "customer-shape",
    releaseJob: "Qualify staged Coding Workbench on customer shape",
    nightlyCheck: "Qualify staged Coding Workbench on macOS 26",
    workflowPath: ".github/workflows/coding-workbench-customer-shape.yml",
  }),
  Object.freeze({
    output: "native-boundary",
    releaseJob: "Prove the macOS native boundary / macOS native boundary from the model's shell",
    nightlyCheck: "macOS native boundary from the model's shell",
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

function currentAttempt(run, job) {
  return (
    Number.isSafeInteger(job.run_attempt) &&
    job.run_attempt > 0 &&
    run.run_attempt === job.run_attempt
  );
}

function nightlyRunOf(run, job, check, workflowPath, repository) {
  return (
    run?.id === job.run_id &&
    run.event === "schedule" &&
    run.head_branch === "dev" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    currentAttempt(run, job) &&
    run.head_sha === check.head_sha &&
    run.path === workflowPath &&
    sameRepository(run, repository)
  );
}

/** The check run's job and workflow run, bound to the committed nightly workflow. */
function boundToWorkflow(runGh, repository, check, workflowPath) {
  const [, runId, jobId] = JOB_URL.exec(String(check.details_url ?? "")) ?? [];
  if (runId === undefined) return false;
  const job = found(runGh, `repos/${repository}/actions/jobs/${jobId}`);
  if (!successfulJobOf(job, runId, check) || job.name !== check.name || String(job.id) !== jobId) {
    return false;
  }
  const run = found(runGh, `repos/${repository}/actions/runs/${runId}`);
  return nightlyRunOf(run, job, check, workflowPath, repository);
}

/**
 * Each hosted qualification binds to the published SHA. A pre-squash result
 * has a different identity even if its files are identical. Treat an unreadable
 * or ambiguous listing on this SHA as an instruction to measure.
 * @returns {Set<string>} release job names
 */
export function treeProvenReleaseJobs({ runGh, repository, sha }) {
  const proven = new Set();
  let checkRuns;
  try {
    checkRuns = readQualificationChecks(runGh, repository, sha);
  } catch {
    // The existing paged reader rejects incomplete answers.
    return proven;
  }
  for (const entry of TREE_PROVEN_RELEASE_JOBS) {
    const check = uniqueSuccessfulCheck(checkRuns, entry.nightlyCheck);
    if (check?.head_sha === sha && boundToWorkflow(runGh, repository, check, entry.workflowPath)) {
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
 * the scheduled checks proved on the exact release commit. Its outputs only skip a job; the publisher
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
        ? `Release tree proof: no nightly proof binds to ${sha}; every qualification runs.`
        : `Release tree proof: reusing the nightly proof of ${names.join(", ")} for ${sha}.`,
    outputs: treeProofOutputs(proven),
  };
}
