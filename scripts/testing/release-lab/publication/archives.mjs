import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { CODING_RUNTIME_RELEASES_FILE } from "../../../lib/coding-runtime-releases.mjs";
import { sha256FileChunked } from "../../../lib/digest.mjs";
import { RELEASE_MAC_CHECKS, requireReleaseProofs } from "../../../lib/mac-proof/release.mjs";
import { REGISTER_PATH } from "../../../verify-mac-proof.mjs";
import { folderPackageArchiveName } from "../../../lib/folder-package-release.mjs";
import {
  extractZipArchiveEntries,
  readZipArchiveEntryNames,
  readZipArchiveUncompressedSize,
} from "../../../lib/zip-archive.mjs";
import {
  NpmFolderPublishRefusal,
  verifyNpmFolderAssets,
} from "../../../publish-npm-folder-packages.mjs";
import { copyVerifiedCapture, scratch } from "../qualification/installed.mjs";
import { control, directory, digest, json, requireProof, single } from "../workbench/evidence.mjs";
import { capturedRun, coordinates, exactJob, executed, listed } from "./capture.mjs";

const ARCHIVE = 2 * 1024 * 1024 * 1024;
const RECEIPT = 16 * 1024 * 1024;
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const STAGE = "Stage the single root npm tarball";
const QUALIFY =
  "Qualify the selected npm runtimes on their native targets / Qualify fresh npm runtime admission on ";

function extract(root, scratch, artifact, file, ceiling) {
  requireProof(Number.isSafeInteger(artifact.id) && artifact.id > 0, "artifact id");
  requireProof(
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0,
    "archive size",
  );
  requireProof(/^sha256:[a-f0-9]{64}$/u.test(artifact.digest), "archive digest");
  const name = artifact.id + ".zip";
  const { file: path } = copyVerifiedCapture(
    { file: join(root, name), size: artifact.size_in_bytes, sha256: artifact.digest.slice(7) },
    join(scratch, name),
    { maximum: ceiling, code: "archive digest" },
  );
  const options = { requireRegularEntries: true };
  const entry = single(readZipArchiveEntryNames(path, options), "one file");
  requireProof(entry === file && readZipArchiveUncompressedSize(path) <= ceiling, "artifact entry");
  const dir = join(scratch, String(artifact.id));
  mkdirSync(dir);
  extractZipArchiveEntries(path, dir, options);
  rmSync(path);
  return dir;
}

function localObject(spec, operation = "show") {
  const command = spawnSync("git", ["--no-replace-objects", operation, spec], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_LAZY_FETCH: "1" },
    maxBuffer: RECEIPT,
  });
  requireProof(command.status === 0, "local release objects");
  return command.stdout;
}

function committed(sha, file) {
  const bytes = localObject(sha + ":" + file);
  return { sha: digest(bytes), value: JSON.parse(bytes.toString("utf8")) };
}

function signedInputs(commit) {
  const register = committed(commit, REGISTER_PATH);
  requireProof(register.sha === committed("HEAD", REGISTER_PATH).sha, "reviewed Mac register");
  const tree = localObject(commit + "^{tree}", "rev-parse")
    .toString("utf8")
    .trim();
  const files = new Map();
  const read = (file) => {
    if (!files.has(file)) files.set(file, localObject(commit + ":" + file).toString("utf8"));
    return files.get(file);
  };
  return { register: register.value, read, tree };
}

function verificationTime({ releaseRun, releaseJobs }, name, lost = false) {
  const job = exactJob(releaseJobs, releaseRun, name, releaseRun.run_attempt);
  const stepName = proofStep(job, lost);
  const step = single(
    job.steps.filter((item) => item.name === stepName),
    "Mac verification step",
  );
  const now = Date.parse(step.completed_at);
  const expected = lost ? "failure" : "success";
  requireProof(
    job.status === "completed" &&
      job.conclusion === expected &&
      step.conclusion === expected &&
      Date.parse(job.started_at) <= Date.parse(step.started_at) &&
      Date.parse(step.started_at) <= now &&
      now <= Date.parse(job.completed_at),
    "Mac verification time",
  );
  return now;
}

function proofStep(job, lost) {
  if (job.name !== "Publish to npm")
    return "Verify the signed statements against the staged npm root";
  const draft = single(
    job.steps.filter(
      (step) => step.name === "Authenticate the new empty draft before writing to the registry",
    ),
    "draft verification",
  );
  if (lost && draft.conclusion === "failure") {
    const publish = single(
      job.steps.filter((step) => step.name === "Publish package"),
      "publish step",
    );
    requireProof(publish.conclusion === "skipped", "publication after refusal");
    return draft.name;
  }
  requireProof(
    draft.conclusion === "skipped" || (!lost && draft.conclusion === "success"),
    "draft authorization",
  );
  return "Publish package";
}

async function verifyBytes(root, run, selection, scratch) {
  const { assertNpmReleaseTarball } = await import("../../../lib/customer-shape-evidence.mjs");
  const commit = run.head_sha;
  const manifest = committed(commit, "package.json");
  const lockfile = committed(commit, "package-lock.json");
  requireProof(run.head_branch === "v" + manifest.value.version, "staged version");
  const staged = extract(root, scratch, selection.stage, "keiko-root.tgz", ARCHIVE);
  const tarball = join(staged, "keiko-root.tgz");
  const productSha256 = sha256FileChunked(tarball);
  const receipts = selection.receipts.map(({ target, artifact }) => {
    const dir = extract(root, scratch, artifact, "npm-runtime-receipt.json", RECEIPT);
    const receipt = json(dir, "npm-runtime-receipt.json");
    requireProof(receipt.target === target, "native receipt");
    return receipt;
  });
  assertNpmReleaseTarball(tarball, productSha256);
  return {
    source: {
      manifest: manifest.value,
      lockfile: lockfile.value,
      register: committed(commit, CODING_RUNTIME_RELEASES_FILE).value,
      commit,
      manifestSha256: manifest.sha,
      lockfileSha256: lockfile.sha,
      productSha256,
    },
    receipts,
  };
}

export async function replayDispatch(root, input, measured, signed, publication = "stage") {
  const { source, receipts } = measured;
  const now = verificationTime(input, "Verify the three signed Mac release checks");
  const proofs = json(root, "mac-release.json");
  await verifyAdmission(source, receipts, { ...signed, proofs, now });
  if (publication === "stage") return;
  const lost = publication === "lost";
  const atPublish = verificationTime(input, "Publish to npm", lost);
  requireProof(now <= atPublish, "publication order");
  const publisher = json(root, "publisher-mac-release.json");
  if (publication === "identical")
    requireProof(isDeepStrictEqual(proofs, publisher), "retained statements");
  const fresh = {
    ...signed,
    now: atPublish,
    proofs: publisher,
    productSha256: source.productSha256,
  };
  if (lost) rejectMissingProof(fresh);
  else await verifyAdmission(source, receipts, fresh);
  return fresh;
}

export function rejectTreeReuse(admission, tree) {
  requireProof(admission.tree !== tree, "changed release tree");
  const failures = RELEASE_MAC_CHECKS.map((id) => id + " — another tree");
  requireMacRefusal({ ...admission, tree }, failures.join(", "));
}

function rejectMissingProof(input) {
  const missing = single(
    RELEASE_MAC_CHECKS.filter((id) => !Object.hasOwn(input.proofs, id)),
    "one missing Mac proof",
  );
  requireMacRefusal(input, missing + " — missing signed proof");
}

function requireMacRefusal(input, reason) {
  try {
    requireReleaseProofs(input);
  } catch (error) {
    requireProof(
      error.message === "Mac release qualification refused: " + reason,
      "Mac refusal reason",
    );
    return;
  }
  throw new Error("invalid Mac admission accepted");
}

export async function verifyAdmission(source, receipts, evidence) {
  const { assertNpmReleaseReceipts } = await import("../../../lib/customer-shape-evidence.mjs");
  const statements = requireReleaseProofs({ ...evidence, productSha256: source.productSha256 });
  const guest = statements["release-mac-runtime-arm64"];
  assertNpmReleaseReceipts({
    ...source,
    signedAdmission: true,
    guestCommit: guest.guestCommit,
    receipts: [...receipts, guest.receipt],
  });
}

export function verifiedRelease({ run, releaseRun }, { stage, receipts }, productSha256) {
  const verified = [stage, ...receipts.map(({ artifact }) => artifact)];
  return {
    runs: [capturedRun(run), capturedRun(releaseRun)],
    artifacts: verified.map(({ id, digest: value }) => ({ id, sha256: value.slice(7) })),
    packages: [productSha256],
  };
}

// The tag build stages and qualifies the root. A separate release dispatch publishes it and carries
// the product qualifications, so the production resolver needs both runs.
function releaseDispatch(root, expected, assertRun) {
  const releaseRun = json(root, "release-run.json");
  assertRun(releaseRun, { ...expected, releaseRunId: releaseRun.id });
  return { releaseRun, releaseJobs: listed(root, "jobs", "release-jobs") };
}

export async function selectArtifacts(root) {
  const { assertNpmQualificationRun, assertNpmReleaseRun, qualifiedNpmArtifactSet } =
    await import("../../../lib/customer-shape-evidence.mjs");
  const run = json(root, "run.json");
  const { repository, sha } = coordinates(run);
  const expected = { repository, commit: sha, tag: run.head_branch };
  assertNpmQualificationRun(run, { ...expected, runId: run.id });
  const jobs = listed(root, "jobs");
  const all = listed(root, "artifacts");
  const stage = single(
    all.filter((item) => /^npm-root-release-\d+$/u.test(item.name) && item.expired === false),
    "root artifact",
  );
  const input = {
    run,
    ...releaseDispatch(root, expected, assertNpmReleaseRun),
    stage,
    artifactId: stage.id,
    artifacts: all,
    jobs,
    archiveLimit: ARCHIVE,
    receiptLimit: RECEIPT,
    signedAdmission: true,
  };
  return { input, selected: qualifiedNpmArtifactSet(input), resolve: qualifiedNpmArtifactSet };
}

export async function artifacts(root, publication) {
  const release = await selectArtifacts(root);
  const { input, selected } = release;
  const measured = await scratch((temporary) => verifyBytes(root, input.run, selected, temporary));
  const signed = signedInputs(input.run.head_sha);
  const admission = await replayDispatch(root, input, measured, signed, publication);
  const { productSha256 } = measured.source;
  return { ...release, admission, proof: verifiedRelease(input, selected, productSha256) };
}

// The tag build admits one native leg, Windows, on a hosted runner. A claimed rerun executed it.
export function requireAttemptMix(attempts) {
  requireProof(attempts.length === 1 && attempts[0] === 2, "executing attempt");
}

function originalAttempt({ jobs, run }, { target, artifact }) {
  const name = QUALIFY + target;
  const first = exactJob(jobs, run, name, 1);
  const second = exactJob(jobs, run, name, 2);
  executed(second);
  const copied =
    second.started_at === first.started_at && second.completed_at === first.completed_at;
  if (copied) executed(first);
  else
    requireProof(
      first.conclusion === "failure" &&
        Date.parse(first.completed_at) <= Date.parse(second.started_at),
      "rerun execution",
    );
  const attempt = copied ? 1 : 2;
  requireProof(artifact.name.endsWith("-" + String(attempt) + "-" + target), "receipt producer");
  return attempt;
}

export async function partial(root) {
  const { input, selected, proof, resolve } = await artifacts(root);
  const { run, stage } = input;
  requireProof(run.run_attempt === 2 && stage.name === "npm-root-release-1", "partial rerun");
  const producers = selected.receipts.map((item) => originalAttempt(input, item));
  requireAttemptMix(producers);
  rejectRestagedRoot({ input, resolve });
  return { ...proof, producers };
}

export function rejectRestagedRoot({ input, resolve }) {
  const { run, jobs, stage } = input;
  const copy = exactJob(jobs, run, STAGE, 2);
  const reexecuted = { ...copy, started_at: run.run_started_at, completed_at: run.updated_at };
  requireProof(Date.parse(reexecuted.started_at) > Date.parse(copy.completed_at), "stage timing");
  // Even a byte-identical upload gets a fresh id. Leave the Windows receipt bound to the old one.
  const id = Math.max(...input.artifacts.map((item) => item.id)) + 1;
  requireProof(Number.isSafeInteger(id), "restaged artifact id");
  const newStage = { ...stage, id, name: "npm-root-release-2" };
  try {
    resolve({
      ...input,
      stage: newStage,
      artifactId: id,
      artifacts: [...input.artifacts, newStage],
      jobs: jobs.map((job) => (job === copy ? reexecuted : job)),
    });
  } catch (error) {
    requireProof(
      error.message ===
        "the tagged release has no unique successful native receipt for windows-x64",
      "stage control",
    );
    return;
  }
  throw new Error("old receipts accepted after restaging");
}

const npmFolderWorkflow = {
  repository: "oscharko-dev/Keiko",
  repositoryId: 1252566272,
  name: "npm folder packages",
  path: ".github/workflows/npm-folder-publish.yml",
  id: 50482251290,
  sha: "6d0c959fa16d2d362bb8a5b116bd472e611e072e",
  attempt: 1,
  authorize: 155766646704,
  publish: 155774453065,
  actor: "oscharko",
};

const npmFolderRelease = {
  id: 489056800,
  version: "1.6.0",
  tag: "npm-folder-1.6.0",
  publishedAt: "2026-12-19T12:10:49Z",
};

// Pin API artifact and asset identities independently of the files supplied to the lab.
const npmFolderTargets = [
  {
    target: "macos-arm64",
    runner: "macos-15",
    os: "darwin",
    arch: "arm64",
    job: 155768476334,
    actions: {
      id: 17308088012,
      size: 50060425,
      sha256: "33e8269fbe77660c868ccae72a7407bc8df6794c1bd23ea72f2d8b196a1da835",
    },
    zip: {
      id: 905833320,
      size: 50942793,
      sha256: "c206bac14b3a85461c83b1308d29fb8c05bfa71b661f0b9f0f965c5bfc213768",
    },
    checksum: {
      id: 905833317,
      size: 92,
      sha256: "d95130206cc68a783dbceb1a207388f426f545392ed35abcc94c225c11fa2366",
    },
  },
  {
    target: "macos-x64",
    runner: "macos-15-intel",
    os: "darwin",
    arch: "x64",
    job: 155768476328,
    actions: {
      id: 17307874074,
      size: 50828369,
      sha256: "bdfeaafe55c77323bcaaa77f5f278a21d25a677bcbf748a5560e896da82e4961",
    },
    zip: {
      id: 905833314,
      size: 51785663,
      sha256: "0358b1414898cb9d535697dbea078088513d0e4a043c2fb51e587e69a5f699c2",
    },
    checksum: {
      id: 905833321,
      size: 90,
      sha256: "466c498841356ee9b8801bb42f20a34a33c07fc5de8e49719be852e3b4875a8c",
    },
  },
  {
    target: "windows-x64",
    runner: "windows-2025",
    os: "win32",
    arch: "x64",
    job: 155768476332,
    actions: {
      id: 17307624341,
      size: 44587564,
      sha256: "6e0a2764df4a803e05844858170736047f99ebeebb262acd126d6ad78f8b1eaa",
    },
    zip: {
      id: 905833319,
      size: 45183144,
      sha256: "02b0c3784e500b0fcfa3564b4bef87eaf2393d91ec068a41d07ade81105f83d8",
    },
    checksum: {
      id: 905833373,
      size: 92,
      sha256: "075ce86117606b257a9f7a58ab88adc2749f218bf51fa5051fea8c979a44d815",
    },
  },
];

const nativeNpmSteps = [
  "Verify native hardware and the governed toolchain",
  "Build, start, check and stop the npm folder package",
  "Upload the tested ZIP, its checksum and its evidence",
];
const publishNpmSteps = [
  "Download what the three legs tested",
  "Verify that each ZIP is the exact bytes its leg tested, and write the release notes",
  "Attest build provenance for the npm folder packages",
  "Create the draft, upload, check every asset and publish the prerelease",
];

function requireNpmRun(run) {
  const { repository, sha } = coordinates(run);
  requireProof(
    repository === npmFolderWorkflow.repository &&
      run.repository.id === npmFolderWorkflow.repositoryId &&
      run.head_repository.id === npmFolderWorkflow.repositoryId &&
      sha === npmFolderWorkflow.sha &&
      run.id === npmFolderWorkflow.id &&
      run.run_attempt === npmFolderWorkflow.attempt &&
      run.path === npmFolderWorkflow.path &&
      run.name === npmFolderWorkflow.name,
    "npm-folder-run-identity",
  );
}

function requireNpmRunExecution(run) {
  requireProof(
    run.head_branch === "dev" &&
      run.event === "workflow_dispatch" &&
      run.actor?.login === npmFolderWorkflow.actor &&
      run.triggering_actor?.login === npmFolderWorkflow.actor &&
      run.status === "completed" &&
      run.conclusion === "success",
    "npm-folder-run-execution",
  );
}

function npmJob(jobs, run, id, name, steps) {
  const job = single(
    jobs.filter((entry) => entry.id === id),
    "npm-folder-job-missing",
  );
  requireProof(
    job.name === name &&
      job.run_attempt === run.run_attempt &&
      job.run_id === run.id &&
      job.head_sha === run.head_sha,
    "npm-folder-job-identity",
  );
  executed(job);
  let last = 0;
  for (const name of steps) {
    const step = single(
      job.steps.filter((entry) => entry.name === name),
      "npm-folder-step-missing",
    );
    requireProof(
      step.status === "completed" && step.conclusion === "success" && step.number > last,
      "npm-folder-step-execution",
    );
    last = step.number;
  }
  return job;
}

function requireNpmJobs(jobs, run) {
  const authorize = npmJob(
    jobs,
    run,
    npmFolderWorkflow.authorize,
    "Authorize and check the version",
    ["Refuse an existing prerelease, resolve the product release's commit"],
  );
  const publish = npmJob(
    jobs,
    run,
    npmFolderWorkflow.publish,
    "Publish the tested packages as a prerelease",
    publishNpmSteps,
  );
  for (const { target, runner, job } of npmFolderTargets) {
    const native = npmJob(
      jobs,
      run,
      job,
      `Qualify on native hardware / Qualify ${target} on ${runner}`,
      nativeNpmSteps,
    );
    requireProof(
      Date.parse(authorize.completed_at) <= Date.parse(native.started_at) &&
        Date.parse(native.completed_at) <= Date.parse(publish.started_at),
      "npm-folder-job-order",
    );
  }
  return publish;
}

function npmCaptureFile(root, name, reason) {
  const path = join(root, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  requireProof(stat?.isFile() && stat.size > 0, reason);
  return { path, size: stat.size };
}

function npmMetadata(root, name) {
  const file = npmCaptureFile(root, name, "npm-folder-metadata");
  requireProof(file.size <= RECEIPT, "npm-folder-metadata");
  return name === "jobs.json" || name === "artifacts.json"
    ? listed(root, name.slice(0, -5))
    : json(root, name);
}

function requireNpmActionArtifacts(artifacts, run) {
  const found = artifacts.filter(({ name }) => name.startsWith("npm-folder-"));
  requireProof(found.length === npmFolderTargets.length, "npm-folder-artifact-roster");
  for (const { target, actions } of npmFolderTargets) {
    const item = single(
      found.filter(({ name }) => name === `npm-folder-${target}`),
      "npm-folder-artifact-target",
    );
    requireProof(
      item.id === actions.id &&
        item.size_in_bytes === actions.size &&
        item.digest === "sha256:" + actions.sha256 &&
        item.workflow_run?.id === run.id &&
        item.workflow_run.head_sha === run.head_sha &&
        item.workflow_run.head_branch === run.head_branch &&
        item.workflow_run.repository_id === run.repository.id &&
        item.workflow_run.head_repository_id === run.head_repository.id,
      "npm-folder-artifact-identity",
    );
  }
}

function npmFolderNames(target) {
  const zip = folderPackageArchiveName(target, "npm");
  return { zip, checksum: `${zip}.sha256`, receipt: `keiko-${target}.npm.evidence.json` };
}

function requireNpmRelease(release, publish) {
  const repo = npmFolderWorkflow.repository;
  requireProof(
    release?.id === npmFolderRelease.id &&
      release.tag_name === npmFolderRelease.tag &&
      release.url === `https://api.github.com/repos/${repo}/releases/${npmFolderRelease.id}` &&
      release.immutable === true &&
      release.draft === false &&
      release.prerelease === true &&
      release.published_at === npmFolderRelease.publishedAt,
    "npm-folder-release-identity",
  );
  requireNpmReleaseTiming(release.published_at, publish);
  requireProof(
    Array.isArray(release.assets) && release.assets.length === npmFolderTargets.length * 2,
    "npm-folder-release-roster",
  );
  for (const leg of npmFolderTargets) {
    const { zip, checksum } = npmFolderNames(leg.target);
    requireNpmAsset(release.assets, zip, leg.zip);
    requireNpmAsset(release.assets, checksum, leg.checksum);
  }
}

function requireNpmReleaseTiming(publishedAt, publish) {
  const timestamp = Date.parse(publishedAt);
  requireProof(
    Date.parse(publish.started_at) <= timestamp && timestamp <= Date.parse(publish.completed_at),
    "npm-folder-release-timing",
  );
}

function requireNpmAsset(assets, name, identity) {
  const item = single(
    assets.filter((asset) => asset?.name === name),
    "npm-folder-release-asset",
  );
  const repo = npmFolderWorkflow.repository;
  requireProof(
    item.id === identity.id &&
      item.state === "uploaded" &&
      item.size === identity.size &&
      item.digest === "sha256:" + identity.sha256 &&
      item.url === `https://api.github.com/repos/${repo}/releases/assets/${identity.id}` &&
      item.browser_download_url ===
        `https://github.com/${repo}/releases/download/${npmFolderRelease.tag}/${name}`,
    "npm-folder-asset-identity",
  );
}

function sameNpmNames(actual, expected) {
  return actual.length === expected.length && expected.every((name) => actual.includes(name));
}

function extractNpmTarget(evidence, root, tested, leg) {
  const name = `${leg.actions.id}.zip`;
  const { file: archive } = copyVerifiedCapture(
    { file: join(evidence, name), size: leg.actions.size, sha256: leg.actions.sha256 },
    join(root, name),
    { maximum: ARCHIVE, code: "npm-folder-actions-bytes" },
  );
  const options = { requireRegularEntries: true };
  const expected = Object.values(npmFolderNames(leg.target));
  requireProof(
    sameNpmNames(readZipArchiveEntryNames(archive, options), expected) &&
      readZipArchiveUncompressedSize(archive) <= leg.zip.size + leg.checksum.size + RECEIPT,
    "npm-folder-artifact-entries",
  );
  extractZipArchiveEntries(archive, tested, {
    ...options,
    include: (name) => expected.includes(name),
  });
  rmSync(archive);
}

function requireNpmFile(directory, name, identity) {
  const code = "npm-folder-published-bytes";
  const { path, size } = npmCaptureFile(directory, name, code);
  requireProof(size === identity.size && sha256FileChunked(path, size) === identity.sha256, code);
}

export function verifyNpmPublicationBytes(evidence, root) {
  const published = directory(evidence, "published");
  const tested = join(root, "tested");
  mkdirSync(tested, { mode: 0o700 });
  const names = npmFolderTargets.flatMap(({ target }) => {
    const { zip, checksum } = npmFolderNames(target);
    return [zip, checksum];
  });
  requireProof(sameNpmNames(readdirSync(published), names), "npm-folder-published-roster");
  for (const leg of npmFolderTargets) extractNpmTarget(evidence, root, tested, leg);
  const packages = verifyNpmFolderAssets({ dir: tested, version: npmFolderRelease.version });
  for (const leg of npmFolderTargets) {
    const result = single(
      packages.filter(({ target }) => target === leg.target),
      "npm-folder-tested-target",
    );
    requireNpmTestedAssets(result, leg);
    const { zip, checksum } = npmFolderNames(leg.target);
    requireNpmFile(published, zip, leg.zip);
    requireNpmFile(published, checksum, leg.checksum);
  }
  return { published, tested, packages };
}

function requireNpmTestedAssets(result, leg) {
  const { zip, checksum } = npmFolderNames(leg.target);
  requireProof(
    result.zip === zip &&
      result.sizeBytes === leg.zip.size &&
      result.zipSha256 === leg.zip.sha256 &&
      result.sha === checksum &&
      result.shaSizeBytes === leg.checksum.size &&
      result.shaSha256 === leg.checksum.sha256 &&
      result.evidence.runner?.os === leg.os &&
      result.evidence.runner.arch === leg.arch,
    "npm-folder-tested-bytes",
  );
}

function changedNpmDigest(sha) {
  return (sha[0] === "0" ? "1" : "0") + sha.slice(1);
}

function rejectWrongNpmReceipt(tested, record) {
  const { receipt } = npmFolderNames(record.target);
  const wrong = { ...record.evidence, zipSha256: changedNpmDigest(record.zipSha256) };
  writeFileSync(join(tested, receipt), JSON.stringify(wrong));
  const error = npmReceiptRefusal(tested);
  requireProof(
    error instanceof NpmFolderPublishRefusal &&
      error.message ===
        `the ${record.target} evidence is refused: tested bytes differ from uploaded bytes`,
    "npm-folder-receipt-control-reason",
  );
}

function npmReceiptRefusal(tested) {
  try {
    verifyNpmFolderAssets({ dir: tested, version: npmFolderRelease.version });
  } catch (error) {
    return error;
  }
}

export function rejectBrokenNpmFolderPublication({ run, jobs, published, tested, packages }) {
  const [leg] = npmFolderTargets;
  control("npm-folder-job-missing", () =>
    requireNpmJobs(
      jobs.filter(({ id }) => id !== leg.job),
      run,
    ),
  );
  const { zip } = npmFolderNames(leg.target);
  control("npm-folder-published-bytes", () =>
    requireNpmFile(published, zip, { ...leg.zip, sha256: changedNpmDigest(leg.zip.sha256) }),
  );
  const record = single(
    packages.filter(({ target }) => target === leg.target),
    "npm-folder-tested-target",
  );
  rejectWrongNpmReceipt(tested, record);
}

export async function publishedNpmFolders({ evidence, root }) {
  requireProof(typeof evidence === "string" && evidence.length > 0, "npm-folder-capture-missing");
  const capture = directory(evidence, ".");
  const run = npmMetadata(capture, "run.json");
  const jobs = npmMetadata(capture, "jobs.json");
  requireNpmRun(run);
  requireNpmRunExecution(run);
  const publish = requireNpmJobs(jobs, run);
  requireNpmActionArtifacts(npmMetadata(capture, "artifacts.json"), run);
  requireNpmRelease(npmMetadata(capture, "release.json"), publish);
  const bytes = verifyNpmPublicationBytes(capture, root);
  rejectBrokenNpmFolderPublication({ run, jobs, ...bytes });
  return {
    status: "passed",
    negativeControl: "passed",
    npmFolderPublication: {
      ...npmFolderRelease,
      runId: run.id,
      commit: run.head_sha,
      targets: npmFolderTargets.map(({ target }) => target),
      observedOwnerRun: true,
      observedAttestationStep: true,
      attestationVerification: "open",
      unauthorizedOwnerRefusal: "open",
    },
  };
}
