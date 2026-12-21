// #4804: the release qualifications a pull request already proved on the byte-identical tree.
//
// Two release jobs run the same committed qualification as a pull-request workflow on the same tree:
// the staged customer-shape Workbench journey and the macOS native boundary. Both need a hosted macOS
// arm64 runner, which GitHub often cannot assign (1.5.17 lost three publish attempts to it), and both
// already passed on the pull request whose head carries the released tree (ADR-0178). The release
// reuses that proof instead of executing it again, and runs the job as before whenever the proof
// cannot be bound exactly. The release workflow decides with this module and the publisher decides
// again with a fresh read of the same facts, so neither trusts the other's output.

import { readFound, readGithub } from "./github-api.mjs";
import {
  DEV_CHECKS,
  previousCiProofForCheck,
  proofForCheck,
  readDevTreeContext,
  recordedTree,
} from "./verified-dev-tree.mjs";

export const TREE_PROVEN_RELEASE_JOBS = Object.freeze([
  Object.freeze({
    output: "customer-shape",
    releaseJob: "Qualify staged Coding Workbench on customer shape",
    pullRequestCheck: "Prove PR customer shape / Qualify staged Coding Workbench on macOS 15",
    workflowPath: ".github/workflows/ci.yml",
    receiptWorkflow: "coding-workbench-customer-shape",
  }),
  Object.freeze({
    output: "native-boundary",
    releaseJob: "Prove the macOS native boundary / macOS native boundary from the model's shell",
    pullRequestCheck: "Prove PR macOS boundary / macOS native boundary from the model's shell",
    workflowPath: ".github/workflows/ci.yml",
    receiptWorkflow: "macos-native-boundary",
  }),
]);

const SECURE_READ_TARGETS = [
  {
    platform_target: "windows-x64",
    runner: "windows-2025",
    check: "Cross-platform smoke (windows-latest)",
  },
  {
    platform_target: "macos-arm64",
    runner: "macos-15",
    check: "Portable secure-read smoke (macos-arm64)",
  },
  {
    platform_target: "macos-x64",
    runner: "macos-15-intel",
    check: "Portable secure-read smoke (macos-x64)",
  },
];

export function secureReadTargetsForTag({ repository, sha, read }) {
  const context = readDevTreeContext({ repository, sha, read });
  return SECURE_READ_TARGETS.filter(({ platform_target, check }) => {
    const receipt = `secure-read-protocol-${platform_target}-${context.treeSha}`;
    return (
      !proofForCheck(check, DEV_CHECKS.ci, context, receipt) &&
      !previousCiProofForCheck(context, check, receipt)
    );
  }).map(({ platform_target, runner }) => ({ platform_target, runner }));
}

export function previewSecureReadMatrix() {
  const targets = SECURE_READ_TARGETS.map(({ platform_target, runner }) => ({
    platform_target,
    runner,
  }));
  return {
    line: "Release preview exercises the secure-read protocol on every native target.",
    outputs: `secure-read-matrix=${JSON.stringify(targets)}\n`,
  };
}

const JOB_URL = /\/actions\/runs\/(\d+)\/job\/(\d+)$/u;

function found(runGh, path) {
  const read = readGithub(runGh, path);
  return read.kind === "found" ? read.value : undefined;
}

function uniqueCheck(checkRuns, name) {
  const matching = checkRuns.filter((run) => run?.name === name);
  return matching.length === 1 && matching[0].app?.id === DEV_CHECKS.ci[0]
    ? matching[0]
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
function boundToWorkflow(runGh, repository, check, entry, context) {
  const [, runId, jobId] = JOB_URL.exec(String(check.details_url ?? "")) ?? [];
  if (runId === undefined) return false;
  const job = found(runGh, `repos/${repository}/actions/jobs/${jobId}`);
  if (!successfulJobOf(job, runId, check)) return false;
  const run = found(runGh, `repos/${repository}/actions/runs/${runId}`);
  if (!pullRequestRunOf(run, job, check, entry.workflowPath, repository)) return false;
  return recordedTree(context, runId, qualificationReceiptName(entry, context));
}

function qualificationReceiptName(entry, { treeSha, pull }) {
  return `${entry.receiptWorkflow}-candidate-${treeSha}-base-${pull.base.sha}`;
}

function provedQualification(runGh, repository, entry, context) {
  const check = uniqueCheck(context.checks, entry.pullRequestCheck);
  const { pull } = context;
  if (check?.head_sha !== pull.head.sha || check.status !== "completed") return false;
  if (check.conclusion === "skipped") {
    return previousCiProofForCheck(
      context,
      entry.pullRequestCheck,
      qualificationReceiptName(entry, context),
    );
  }
  return (
    check.conclusion === "success" &&
    Date.parse(check.completed_at) <= Date.parse(pull.merged_at) &&
    boundToWorkflow(runGh, repository, check, entry, context)
  );
}

/**
 * The release jobs whose qualification a same-repository pull request proved on the tree of `sha`:
 * one successful GitHub Actions check of the expected name, whose job ran in the committed
 * pull-request workflow on that head. Every unreadable or ambiguous fact proves nothing.
 *
 * @returns {Set<string>} release job names
 */
export function treeProvenReleaseJobs({ runGh, repository, sha }) {
  const proven = new Set();
  let context;
  try {
    context = readDevTreeContext({ repository, sha, read: (path) => readFound(runGh, path, path) });
  } catch {
    return proven;
  }
  for (const entry of TREE_PROVEN_RELEASE_JOBS) {
    try {
      if (provedQualification(runGh, repository, entry, context)) proven.add(entry.releaseJob);
    } catch {
      // An unreadable receipt leaves this qualification to the stable tag build.
      continue;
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
  const matrix =
    env.KEIKO_SECURE_READ_TAG_PLAN === "true"
      ? `secure-read-matrix=${JSON.stringify(
          secureReadTargetsForTag({
            repository,
            sha,
            read: (path) => readFound(runGh, path, path),
          }),
        )}\n`
      : "";
  return {
    line:
      names.length === 0
        ? `Release tree proof: no pull-request proof binds to ${sha}; every qualification runs.`
        : `Release tree proof: reusing the pull-request proof of ${names.join(", ")} for ${sha}.`,
    outputs: treeProofOutputs(proven) + matrix,
  };
}
