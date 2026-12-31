// The release files a release pull request already built (ADR-0178 D10).
//
// A release pull request (one that raises the root package version) runs the stage jobs and the npm
// root job of portable-assets.yml on its head, next to its CI, and attests a digest list of the
// files. After the merge, the stable tag build takes exactly those files when the released tree is
// identical to that head and the attestation holds (release-prebuild-files.mjs).
// A stable tag refuses a missing or unusable prebuild. The publisher binds the
// manifest commit and run again before accepting the measured npm bytes.
//
// An unreadable or ambiguous fact is never permission to promote. Only the
// attestation can establish which run produced the release files.

import { measuredPullRequest } from "../check-pull-request-base.mjs";
import { readFound } from "./github-api.mjs";
import { DIGEST_ARTIFACT_NAME } from "./release-prebuild-files.mjs";
import { compareStableVersions, parseStableVersion } from "./stable-version.mjs";

const PREBUILD_WORKFLOW_PATH = ".github/workflows/portable-assets.yml";
const PREBUILD_BASE_BRANCH = "dev";
const PREBUILD_TARGETS = Object.freeze(["windows-x64", "macos-arm64", "macos-x64"]);
export const PREBUILD_JOB_NAMES = Object.freeze([
  ...PREBUILD_TARGETS.map((target) => `Stage and smoke portable asset (${target})`),
  "Stage the single root npm tarball",
  "Attest the release files",
]);

const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const PAGE_SIZE = 100;

class NoPrebuild extends Error {}

function refuse(reason) {
  throw new NoPrebuild(reason);
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function matches(pairs) {
  return pairs.every(([actual, expected]) => actual === expected);
}

function mergedFromThisRepository(pull, repository, sha) {
  return (
    matches([
      [typeof pull?.merged_at, "string"],
      [pull?.merge_commit_sha, sha],
      [pull?.base?.ref, PREBUILD_BASE_BRANCH],
      [pull?.head?.repo?.full_name, repository],
    ]) &&
    positive(pull.number) &&
    COMMIT_SHA.test(String(pull.head.sha))
  );
}

function mergedPull(runGh, repository, sha) {
  const pulls = readFound(runGh, `repos/${repository}/commits/${sha}/pulls`, "the merged PR");
  const matching = Array.isArray(pulls)
    ? pulls.filter((pull) => mergedFromThisRepository(pull, repository, sha))
    : [];
  if (matching.length !== 1) refuse("no single merged pull request into dev resolves to it");
  return matching[0];
}

function treeSha(runGh, repository, sha) {
  const tree = readFound(runGh, `repos/${repository}/commits/${sha}`, "a commit")?.commit?.tree
    ?.sha;
  if (!COMMIT_SHA.test(String(tree))) refuse(`commit ${sha} has no readable tree`);
  return tree;
}

function fromThisRepository(run, repository) {
  return matches([
    [run?.repository?.full_name, repository],
    [run?.head_repository?.full_name, repository],
  ]);
}

function measuredRun(run, repository, pull) {
  const measured = measuredPullRequest(run);
  return (
    fromThisRepository(run, repository) &&
    matches([
      [run.event, "pull_request"],
      [run.head_sha, pull.head.sha],
      [String(run.path).split("@")[0], PREBUILD_WORKFLOW_PATH],
      [measured?.number, String(pull.number)],
      [measured?.base, PREBUILD_BASE_BRANCH],
    ]) &&
    positive(run.id) &&
    positive(run.run_attempt)
  );
}

function rootResult(run, rootOnly) {
  return rootOnly && run.status === "completed";
}

function building(run) {
  return (
    ["queued", "waiting", "pending", "requested", "in_progress"].includes(run.status) &&
    run.conclusion === null
  );
}

/** Only the newest run counts, so an older success never outvotes a newer failure or a running one. */
function prebuildRun(runGh, repository, pull, rootOnly = false) {
  const path = `repos/${repository}/actions/workflows/portable-assets.yml/runs?event=pull_request&head_sha=${pull.head.sha}&per_page=${String(PAGE_SIZE)}`;
  const runs = readFound(runGh, path, "the pull request's build runs")?.workflow_runs;
  if (!Array.isArray(runs) || runs.length >= PAGE_SIZE) refuse("its build runs cannot be judged");
  const own = runs.filter((run) => measuredRun(run, repository, pull));
  if (own.length === 0) refuse("its pull request has no build run");
  const newest = own.reduce((first, run) => (run.id > first.id ? run : first));
  // The PR root has its own credential-free staging and its own attestation.
  // Only the root jobs authorize npm. Native companion results belong to the separate draft check.
  if (building(newest) || rootResult(newest, rootOnly)) return newest;
  requireCompletedBuild(newest);
  return newest;
}

function requireCompletedBuild(newest) {
  if (newest.status !== "completed" || newest.conclusion !== "success") {
    refuse(`build run ${String(newest.id)} did not succeed`);
  }
}

function listed(runGh, path, key, label) {
  const listing = readFound(runGh, path, label);
  const entries = listing?.[key];
  if (!Array.isArray(entries) || listing.total_count !== entries.length) {
    refuse(`${label} cannot be read completely`);
  }
  return entries;
}

// GitHub can carry successful jobs forward with a new attempt number and the
// original execution times. Bind the execution as well as the displayed number.
function successfulJobOf(job, run) {
  return (
    job?.run_id === run.id &&
    job.run_attempt === run.run_attempt &&
    job.head_sha === run.head_sha &&
    inCurrentAttempt(job.started_at, run) &&
    job.status === "completed" &&
    job.conclusion === "success"
  );
}

function assertEveryBuildJobSucceeded(runGh, repository, run) {
  const path = `repos/${repository}/actions/runs/${String(run.id)}/jobs?filter=latest&per_page=${String(PAGE_SIZE)}`;
  const jobs = listed(runGh, path, "jobs", "the build jobs");
  for (const name of PREBUILD_JOB_NAMES) {
    const matching = jobs.filter((job) => job?.name === name);
    if (matching.length !== 1 || !successfulJobOf(matching[0], run)) {
      refuse(
        `job "${name}" did not succeed in build run ${String(run.id)} in this attempt. Re-run all jobs of Portable assets on the release PR.`,
      );
    }
  }
}

function requireRootEvidence(runGh, repository, run) {
  const base = `repos/${repository}/actions/runs/${String(run.id)}`;
  const jobs = listed(
    runGh,
    base + "/jobs?filter=latest&per_page=" + String(PAGE_SIZE),
    "jobs",
    "the root jobs",
  );
  for (const name of ["Stage the single root npm tarball", "Attest the reviewed npm root"]) {
    const matches = jobs.filter((job) => job.name === name);
    if (matches.length !== 1 || !successfulJobOf(matches[0], run))
      refuse(
        "missing successful root job " +
          name +
          ". Re-run all jobs of Portable assets on the release PR.",
      );
  }
  return reviewedArtifact(runGh, base, run);
}

function reviewedArtifact(runGh, base, run) {
  const expected = "npm-root-release-" + String(run.run_attempt);
  const items = listed(
    runGh,
    base + "/artifacts?per_page=" + String(PAGE_SIZE),
    "artifacts",
    "the npm uploads",
  );
  const selected = items.filter((entry) => entry.name === expected);
  const artifact = selected[0];
  if (
    selected.length !== 1 ||
    !artifactBoundToRun(artifact, run) ||
    !inCurrentAttempt(artifact.created_at, run)
  )
    refuse(
      "no immutable root in this PR attempt. Re-run all jobs of Portable assets on the release PR.",
    );
  return artifact.id;
}

function inCurrentAttempt(timestamp, run) {
  const created = Date.parse(timestamp);
  const started = Date.parse(run.run_started_at);
  return Number.isFinite(created) && Number.isFinite(started) && created >= started;
}

// An attested root is ready independently of the three portable stages.
// A missing or malformed fact here is a hard refusal, never a request to pack.
export function reviewedRoot({ runGh, repository, sha }) {
  const pull = releasedPull({ runGh, repository, sha });
  const run = prebuildRun(runGh, repository, pull, true);
  return {
    found: true,
    number: pull.number,
    commitSha: pull.head.sha,
    runId: run.id,
    runAttempt: run.run_attempt,
    npmArtifactId: requireRootEvidence(runGh, repository, run),
  };
}

/** An unexpired, digest-bearing upload of this run and head. */
function artifactBoundToRun(artifact, run) {
  return [
    positive(artifact?.id),
    artifact?.expired === false,
    DIGEST.test(String(artifact?.digest)),
    artifact?.workflow_run?.id === run.id,
    artifact?.workflow_run?.head_sha === run.head_sha,
  ].every(Boolean);
}

/** The id of every file set, in the order of `names`. An id names one immutable upload. */
function artifactIds(runGh, repository, run, names) {
  const path = `repos/${repository}/actions/runs/${String(run.id)}/artifacts?per_page=${String(PAGE_SIZE)}`;
  // A re-run keeps the uploads of earlier attempts listed; only the current attempt's count.
  const artifacts = listed(runGh, path, "artifacts", "the build artifacts").filter((artifact) =>
    inCurrentAttempt(artifact?.created_at, run),
  );
  const unexpected = artifacts.filter((artifact) => !names.includes(artifact?.name));
  if (unexpected.length > 0) refuse("the build run carries files no build job names");
  return names.map((name) => {
    const matching = artifacts.filter((artifact) => artifact?.name === name);
    if (matching.length !== 1 || !artifactBoundToRun(matching[0], run)) {
      refuse(`artifact "${name}" is missing, expired, or not from this attempt`);
    }
    return matching[0].id;
  });
}

export function releasedPull({ runGh, repository, sha }) {
  if (!REPOSITORY.test(String(repository)) || !COMMIT_SHA.test(String(sha))) {
    refuse("the repository or the commit is malformed");
  }
  const pull = mergedPull(runGh, repository, sha);
  if (treeSha(runGh, repository, sha) !== treeSha(runGh, repository, pull.head.sha)) {
    refuse(`its tree differs from the head of pull request #${String(pull.number)}`);
  }
  return pull;
}

function provenPrebuild({ runGh, repository, sha }) {
  const pull = releasedPull({ runGh, repository, sha });
  const run = prebuildRun(runGh, repository, pull);
  if (building(run))
    return {
      found: false,
      waitingFor: run.id,
      reason: "current build run did not succeed yet, waiting for portable jobs",
    };
  assertEveryBuildJobSucceeded(runGh, repository, run);
  const npmArtifact = `npm-root-release-${String(run.run_attempt)}`;
  const stages = PREBUILD_TARGETS.map((target) => `portable-stage-${target}`);
  const names = [...stages, npmArtifact, DIGEST_ARTIFACT_NAME];
  const ids = artifactIds(runGh, repository, run, names);
  return {
    found: true,
    number: pull.number,
    commitSha: pull.head.sha,
    runId: run.id,
    runAttempt: run.run_attempt,
    stageArtifactIds: ids.slice(0, stages.length),
    npmArtifactId: ids[stages.length],
    digestArtifactId: ids[stages.length + 1],
  };
}

function refusal(error) {
  return { found: false, reason: error instanceof Error ? error.message : "unreadable" };
}

/**
 * What the merged pull request of `sha` built, or why its files may not be released. Never throws:
 * an unreadable answer is a refusal.
 */
export function resolveReleasePrebuild({ runGh, repository, sha }) {
  try {
    return provenPrebuild({ runGh, repository, sha });
  } catch (error) {
    return refusal(error);
  }
}

/**
 * For the publisher: whether run `runId` is a build of the release pull request whose head carries
 * the tree of `sha`. The tag build judged the files; this binds the commit and run its manifests
 * name, whatever happened to that run since.
 */
export function namedReleaseBuild({ runGh, repository, sha, runId }) {
  try {
    const pull = releasedPull({ runGh, repository, sha });
    if (!positive(runId)) refuse("the manifests name no build run");
    const path = `repos/${repository}/actions/runs/${String(runId)}`;
    const run = readFound(runGh, path, "the build run the manifests name");
    if (!measuredRun(run, repository, pull)) refuse(`run ${String(runId)} did not build it`);
    return { found: true, commitSha: pull.head.sha, runId, runAttempt: run.run_attempt };
  } catch (error) {
    return refusal(error);
  }
}

function isMaintenancePatch(base, head) {
  return head[0] === base[0] && head[1] + 1 === base[1] && head[2] > 0;
}

/** Whether a pull request is a release pull request of this repository: a normal cut, a correction of a cut npm does not have yet, or a declared maintenance patch. */
export function prebuildOwed({
  repository,
  headRepository,
  baseVersion,
  headVersion,
  maintenance,
  unpublished,
}) {
  const base = parseStableVersion(baseVersion);
  const head = parseStableVersion(headVersion);
  if (headRepository !== repository || base === undefined || head === undefined) return false;
  const step = compareStableVersions(head, base);
  if (step > 0) return true;
  // A correction before publication keeps the version, and the tag moves onto its tree, so it owes
  // the same files as the cut.
  if (step === 0) return unpublished?.() === true;
  return isMaintenancePatch(base, head) && maintenance?.() === true;
}
