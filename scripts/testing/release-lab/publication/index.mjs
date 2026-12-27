import { lstatSync } from "node:fs";
import { join } from "node:path";
import { FIRST_CLASS_ARCHIVE_NAME } from "../../../lib/folder-package-release.mjs";
import { mustReject } from "../desktop/proof.mjs";
import { digest, directory, json, requireProof, single } from "../workbench/evidence.mjs";
import { advance } from "./advance.mjs";
import { partial } from "./archives.mjs";
import { coordinates } from "./capture.mjs";
import { integration } from "./integration.mjs";
import { registry } from "./registry.mjs";
import { releaseTree } from "./release-tree.mjs";

export { requireActionCounts, requireActionTiming, requireAdvanceConcurrency } from "./advance.mjs";
export { requireAttemptMix } from "./archives.mjs";
export { requireLegs } from "./integration.mjs";
export { requireObservation } from "./registry.mjs";
export { requireProofLoss } from "./release-tree.mjs";

const CASES = new Map([
  ["LAB-0128", advance],
  ["LAB-0129", partial],
  ["LAB-0130", registry],
  ["LAB-0131", integration],
  ["LAB-0132", releaseTree],
]);

export async function run({ id, root }) {
  const check = CASES.get(id);
  requireProof(check !== undefined, "unknown publication case");
  requireProof(typeof root === "string" && root.trim().length > 0, "private capture root required");
  try {
    const publication = await check(directory(root, id));
    return { status: "passed", negativeControl: "passed", publication };
  } catch (error) {
    throw new Error("Publication proof unavailable or rejected for " + id, { cause: error });
  }
}

const platformRelease = {
  id: 490207902,
  runId: 50647984814,
  sha: "a45e891f50028f0abb61d29681695532c25eec42",
  tag: "v1.7.0",
  publication: "2026-12-20T16:45:24Z",
  path: ".github/workflows/portable-assets.yml",
};
const linuxQualification = {
  runId: 50643209520,
  jobId: 156268644798,
  sha: "69e09a71edbfa5164aacbb7665107ec03d60dfda",
  path: ".github/workflows/ci.yml",
};
const platformRepository = { id: 1252566272, name: "oscharko-dev/Keiko" };
const platformTree = "055dabef81916472970f57d6e2e25f5af4b8fd88";
// Projection of independently fetched GitHub REST metadata for these immutable subjects.
const platformCapturePin = "0957e6ab5c0ca20a023bd724575e09bbd4f66f1a39d4b6832465b5da37b47361";
const nativeLegs = [
  { target: "macos-arm64", runner: "macos-15", id: 156282830314 },
  { target: "macos-x64", runner: "macos-15-intel", id: 156282830304 },
  { target: "windows-x64", runner: "windows-2025", id: 156282830313 },
];
const nativeJobPrefix = "Stage and smoke portable asset (";
const nativeSteps = [
  "Verify checked-out commit",
  "Run executable secure-read adversarial harness",
  "Stage stable unsigned runtime for Keiko release trust",
  "Smoke test the staged artifact",
  "Functionally smoke the unsigned secure-read helper",
  "Upload staged target artifact",
];
const linuxSteps = [
  "Verify pull-request merge candidate consistency",
  "Compile and functionally qualify the real secure-read helper",
];
const linuxName = /(?:^|[-_.])linux(?=[-_.]|$)/iu;

function platformJson(root, name) {
  const file = lstatSync(join(root, name), { throwIfNoEntry: false });
  requireProof(
    file?.isFile() && file.size > 0 && file.size <= 2 * 1024 ** 2,
    "desktop-platform-metadata",
  );
  return json(root, name);
}

function platformListing(root, name, key) {
  const response = platformJson(root, name);
  const values = response[key];
  requireProof(
    Array.isArray(values) &&
      values.length > 0 &&
      response.total_count === values.length &&
      new Set(values.map(({ id }) => id)).size === values.length,
    "desktop-platform-incomplete-listing",
  );
  return values;
}

function platformCapture(root) {
  return {
    releaseRun: platformJson(root, "release-run.json"),
    releaseJobs: platformListing(root, "release-jobs.json", "jobs"),
    releaseArtifacts: platformListing(root, "release-artifacts.json", "artifacts"),
    linuxRun: platformJson(root, "linux-run.json"),
    linuxJob: platformJson(root, "linux-job.json"),
    releaseCommit: platformJson(root, "release-commit.json"),
    linuxCommit: platformJson(root, "linux-commit.json"),
    release: platformJson(root, "release.json"),
  };
}

function requirePlatformRun(run, expected, event) {
  const { repository, sha } = coordinates(run);
  requireProof(
    repository === platformRepository.name &&
      sha === expected.sha &&
      run.id === expected.runId &&
      run.run_attempt === 1 &&
      run.event === event &&
      run.path === expected.path,
    "desktop-platform-run",
  );
  requireProof(
    run.repository.id === platformRepository.id && run.head_repository.id === platformRepository.id,
    "desktop-platform-repository",
  );
}

function requirePlatformTree({ releaseRun, releaseCommit, linuxRun, linuxCommit }) {
  requirePlatformRun(releaseRun, platformRelease, "push");
  requirePlatformRun(linuxRun, linuxQualification, "pull_request");
  requireProof(releaseRun.head_branch === platformRelease.tag, "desktop-platform-tag");
  requireProof(
    [releaseRun, linuxRun].every(
      ({ status, conclusion }) => status === "completed" && conclusion === "success",
    ),
    "desktop-platform-run-execution",
  );
  requireProof(
    releaseCommit.sha === releaseRun.head_sha &&
      linuxCommit.sha === linuxRun.head_sha &&
      releaseCommit.tree?.sha === platformTree &&
      linuxCommit.tree?.sha === platformTree,
    "desktop-platform-tree",
  );
}

function requirePlatformSteps(job, names) {
  let prior = 0;
  for (const name of names) {
    const step = single(
      job.steps.filter((entry) => entry.name === name),
      "desktop-platform-step",
    );
    requireProof(
      step.status === "completed" && step.conclusion === "success" && step.number > prior,
      "desktop-platform-step-execution",
    );
    prior = step.number;
  }
}

function requirePlatformJob(job, run, name, runner) {
  requireProof(
    job.name === name &&
      job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.head_sha === run.head_sha &&
      job.workflow_name === run.name &&
      job.labels?.length === 1 &&
      job.labels[0] === runner,
    "desktop-platform-job-identity",
  );
  requireProof(
    job.status === "completed" && job.conclusion === "success",
    "desktop-platform-job-execution",
  );
  requireProof(platformJobWithinRun(job, run), "desktop-platform-job-timing");
}

function platformJobWithinRun(job, run) {
  const start = Date.parse(job.started_at);
  const end = Date.parse(job.completed_at);
  return (
    Date.parse(run.run_started_at) <= start && start <= end && end <= Date.parse(run.updated_at)
  );
}

function requirePlatformJobs({ releaseRun, releaseJobs, linuxRun, linuxJob }) {
  const stages = releaseJobs.filter(({ name }) => name.startsWith(nativeJobPrefix));
  requireProof(stages.length === nativeLegs.length, "desktop-platform-native-roster");
  for (const leg of nativeLegs) {
    const job = single(
      stages.filter(({ id }) => id === leg.id),
      "desktop-platform-native-roster",
    );
    requirePlatformJob(job, releaseRun, `${nativeJobPrefix}${leg.target})`, leg.runner);
    requirePlatformSteps(job, nativeSteps);
  }
  requireProof(linuxJob.id === linuxQualification.jobId, "desktop-platform-job-identity");
  requirePlatformJob(linuxJob, linuxRun, "Portable secure-read smoke (linux-x64)", "ubuntu-latest");
  requirePlatformSteps(linuxJob, linuxSteps);
}

function requirePlatformArtifactRoster(releaseArtifacts) {
  const expected = [
    "portable-release-assets",
    ...nativeLegs.map(({ target }) => `portable-stage-${target}`),
  ];
  const actual = new Set(releaseArtifacts.map(({ name }) => name));
  requireProof(
    releaseArtifacts.length === expected.length && expected.every((name) => actual.has(name)),
    "desktop-platform-artifact-roster",
  );
}

function requirePlatformRelease(release, releaseRun) {
  requireProof(
    release.id === platformRelease.id &&
      release.tag_name === platformRelease.tag &&
      release.target_commitish === releaseRun.head_sha &&
      release.immutable === true &&
      release.draft === false &&
      release.prerelease === false &&
      release.published_at === platformRelease.publication,
    "desktop-platform-release",
  );
  requireProof(
    release.assets.every(({ name }) => !linuxName.test(name)),
    "desktop-platform-linux-archive",
  );
  const archives = release.assets.filter(({ name }) => FIRST_CLASS_ARCHIVE_NAME.test(name));
  requireProof(
    archives.length === nativeLegs.length &&
      nativeLegs.every(({ target }) => archives.some(({ name }) => name === `keiko-${target}.zip`)),
    "desktop-platform-native-archives",
  );
}

function projectPlatformRun(run) {
  return [
    run.id,
    run.run_attempt,
    run.name,
    run.path,
    run.head_sha,
    run.head_branch,
    run.event,
    run.status,
    run.conclusion,
    run.url,
    run.repository.id,
    run.head_repository.id,
    run.run_started_at,
    run.updated_at,
  ];
}

function projectPlatformJob(job) {
  const steps = job.steps.toSorted((one, two) => one.number - two.number);
  return [
    job.id,
    job.run_id,
    job.run_attempt,
    job.head_sha,
    job.name,
    job.workflow_name,
    job.status,
    job.conclusion,
    job.labels,
    job.started_at,
    job.completed_at,
    steps.map(({ name, status, conclusion, number }) => [name, status, conclusion, number]),
  ];
}

function byPlatformId(one, two) {
  return one.id - two.id;
}

function projectPlatformArtifact(artifact) {
  const run = artifact.workflow_run;
  return [
    artifact.id,
    artifact.name,
    artifact.size_in_bytes,
    artifact.digest,
    run.id,
    run.head_sha,
    run.head_branch,
    run.repository_id,
    run.head_repository_id,
  ];
}

function projectPlatformRelease(release) {
  return [
    release.id,
    release.tag_name,
    release.target_commitish,
    release.published_at,
    release.immutable,
    release.draft,
    release.prerelease,
    release.url,
    release.assets
      .toSorted(byPlatformId)
      .map(({ id, name, size, state, digest }) => [id, name, size, state, digest]),
  ];
}

function desktopPlatformCaptureDigest(capture) {
  return digest(
    JSON.stringify({
      runs: [capture.releaseRun, capture.linuxRun].map(projectPlatformRun),
      commits: [capture.releaseCommit, capture.linuxCommit].map(({ sha, tree }) => [sha, tree.sha]),
      releaseJobs: capture.releaseJobs.toSorted(byPlatformId).map(projectPlatformJob),
      linuxJob: projectPlatformJob(capture.linuxJob),
      artifacts: capture.releaseArtifacts.toSorted(byPlatformId).map(projectPlatformArtifact),
      release: projectPlatformRelease(capture.release),
    }),
  );
}

export function assertDesktopPlatformEvidence(capture) {
  requirePlatformTree(capture);
  requirePlatformJobs(capture);
  requirePlatformArtifactRoster(capture.releaseArtifacts);
  requirePlatformRelease(capture.release, capture.releaseRun);
  const sha256 = desktopPlatformCaptureDigest(capture);
  requireProof(sha256 === platformCapturePin, "desktop-platform-capture-pin");
  return sha256;
}

export async function rejectDesktopPlatformMutations(capture) {
  const [leg] = nativeLegs;
  const others = capture.releaseJobs.filter(({ id }) => id !== leg.id);
  const native = single(
    capture.releaseJobs.filter(({ id }) => id === leg.id),
    "desktop-platform-native-roster",
  );
  await mustReject("desktop-platform-native-roster", () =>
    assertDesktopPlatformEvidence({ ...capture, releaseJobs: others }),
  );
  await mustReject("desktop-platform-job-execution", () =>
    assertDesktopPlatformEvidence({
      ...capture,
      releaseJobs: [...others, { ...native, conclusion: "failure" }],
    }),
  );
  await mustReject("desktop-platform-job-execution", () =>
    assertDesktopPlatformEvidence({
      ...capture,
      linuxJob: { ...capture.linuxJob, conclusion: "skipped" },
    }),
  );
  const steps = native.steps.map((step) =>
    step.name === "Smoke test the staged artifact" ? { ...step, conclusion: "skipped" } : step,
  );
  await mustReject("desktop-platform-step-execution", () =>
    assertDesktopPlatformEvidence({ ...capture, releaseJobs: [...others, { ...native, steps }] }),
  );
  await mustReject("desktop-platform-tree", () =>
    assertDesktopPlatformEvidence({
      ...capture,
      linuxCommit: {
        ...capture.linuxCommit,
        tree: { sha: capture.linuxCommit.sha },
      },
    }),
  );
  await rejectImpossiblePlatformRelease(capture);
}

async function rejectImpossiblePlatformRelease(capture) {
  const [asset, ...remaining] = capture.release.assets;
  await mustReject("desktop-platform-linux-archive", () =>
    assertDesktopPlatformEvidence({
      ...capture,
      release: {
        ...capture.release,
        assets: [{ ...asset, name: "keiko-linux-x64.zip" }, ...remaining],
      },
    }),
  );
  await mustReject("desktop-platform-capture-pin", () =>
    assertDesktopPlatformEvidence({
      ...capture,
      release: {
        ...capture.release,
        assets: [{ ...asset, size: asset.size + 1 }, ...remaining],
      },
    }),
  );
}

export async function desktopPlatformEvidence({ evidence }) {
  requireProof(
    typeof evidence === "string" && evidence.length > 0,
    "desktop-platform-capture-missing",
  );
  const capture = platformCapture(directory(evidence, "."));
  const captureSha256 = assertDesktopPlatformEvidence(capture);
  await rejectDesktopPlatformMutations(capture);
  return {
    status: "passed",
    negativeControl: "passed",
    desktopPlatforms: {
      captureSha256,
      releaseId: platformRelease.id,
      releaseRunId: platformRelease.runId,
      tag: platformRelease.tag,
      releaseSha: platformRelease.sha,
      qualificationTree: platformTree,
      nativeJobs: nativeLegs.map(({ id, target }) => ({ id, target })),
      linuxSecureReadJobId: linuxQualification.jobId,
      linuxCiRunId: linuxQualification.runId,
      linuxStageArtifactCount: 0,
      publishedLinuxArchiveCount: 0,
      linuxUnsupportedUiAndCli: "open",
      changedFeatureParity: "open",
    },
  };
}
