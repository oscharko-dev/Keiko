import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  cpSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { nullServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { parse } from "yaml";
import { sha256, sha256FileChunked } from "../../../lib/digest.mjs";
import { resolveHostExecutable } from "../../../lib/host-executable.mjs";
import {
  TREE_PROVEN_RELEASE_JOBS,
  runReleaseTreeProof,
  treeProvenReleaseJobs,
} from "../../../lib/release-tree-proof.mjs";
import { check, mustReject } from "../desktop/proof.mjs";
import {
  capturedPortableRelease,
  portableArchiveEvidence,
  readPortableManifest,
  requireManifestIdentity,
} from "../folders/archives.mjs";
import { installedPortableModule } from "../folders/comparison.mjs";
import { installationDigest, packagePayloadDigest } from "../qualification/installed.mjs";
import { digest, directory, json, requireProof, single } from "../workbench/evidence.mjs";
import { coordinates, exactJob, executed, records } from "./capture.mjs";
import { artifacts } from "./archives.mjs";

export function requireProofLoss(before, after) {
  requireProof(
    before.size === 2 && after.size === 1 && [...after].every((job) => before.has(job)),
    "proof loss",
  );
}

function stage(root, phase, run) {
  const { sha, repository } = coordinates(run);
  const { runGh } = records(directory(root, phase));
  const env = { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha };
  const { outputs } = runReleaseTreeProof({ env, runGh });
  const result = treeProvenReleaseJobs({ runGh, repository, sha });
  for (const { output, releaseJob } of TREE_PROVEN_RELEASE_JOBS) {
    const expected = result.has(releaseJob) ? "proven" : "run";
    requireProof(outputs.includes(output + "=" + expected + "\n"), "authorization outputs");
  }
  return result;
}

function lostProof(release, after) {
  try {
    release.resolve({ ...release.input, treeProvenJobs: after });
  } catch (error) {
    requireProof(
      error.message.includes("tagged release qualification did not succeed"),
      "missing check reason",
    );
    return;
  }
  throw new Error("unsupported skip accepted");
}

function missingAtPublication(root, run, published) {
  const { repository, sha } = coordinates(run);
  const before = records(directory(root, "authorize"));
  const after = records(directory(root, "publisher"));
  const lost = single(
    TREE_PROVEN_RELEASE_JOBS.filter((entry) => !published.has(entry.releaseJob)),
    "lost qualification",
  );
  const base = "repos/" + repository;
  const checks = base + "/commits/" + sha + "/check-runs?filter=latest&per_page=100&page=1";
  const prior = single(
    before.read(checks).body.check_runs.filter((entry) => entry.name === lost.nightlyCheck),
    "original check",
  );
  const current = after.read(checks);
  requireProof(current.status === 200, "fresh check listing");
  const latest = current.body.check_runs.find((entry) => entry.name === lost.nightlyCheck);
  if (!latest || latest.id !== prior.id || latest.conclusion !== "success") return;
  const jobId = /\/job\/(\d+)$/u.exec(prior.details_url)?.[1];
  const job = base + "/actions/jobs/" + jobId;
  requireProof(
    before.read(job).status === 200 && after.read(job).status === 404,
    "lost job record",
  );
}

async function reuse(root, lost) {
  const run = json(root, "run.json");
  const authorized = stage(root, "authorize", run);
  const published = stage(root, "publisher", run);
  requireProof(authorized.size === 2, "authorization reuse");
  const release = await artifacts(root, authorized);
  if (lost) {
    requireProofLoss(authorized, published);
    missingAtPublication(root, run, published);
    lostProof(release, published);
  } else {
    requireProof(published.size === 2, "publication reuse");
    release.resolve({ ...release.input, treeProvenJobs: published });
    requireProof(
      release.input.releaseJobs.some(
        (job) =>
          job.conclusion === "skipped" &&
          TREE_PROVEN_RELEASE_JOBS.some(
            ({ releaseJob }) => releaseJob === job.name || releaseJob.startsWith(job.name + " / "),
          ),
      ),
      "observed skip",
    );
    lostProof(release, new Set());
  }
  return release.proof;
}

function commitDiffers(root, run, phase) {
  const { repository, sha } = coordinates(run);
  const { read } = records(directory(root, phase));
  const base = "repos/" + repository + "/commits/";
  const query = "/check-runs?filter=latest&per_page=100&page=1";
  const listing = read(base + sha + query).body;
  requireProof(
    Array.isArray(listing.check_runs) &&
      listing.total_count === listing.check_runs.length &&
      listing.check_runs.length < 100,
    "complete publication inventory",
  );
  for (const entry of TREE_PROVEN_RELEASE_JOBS) {
    requireProof(
      !listing.check_runs.some(
        (check) =>
          check.name === entry.nightlyCheck &&
          check.head_sha === sha &&
          check.conclusion === "success",
      ),
      "changed publication commit",
    );
  }
  const original = read(base + sha).body.commit.tree.sha;
  const pulls = read(base + sha + "/pulls?per_page=100").body;
  requireProof(pulls.length > 0 && /^[a-f0-9]{40}$/u.test(original), "reference tree");
  for (const pull of pulls) {
    const tree = read(base + pull.head.sha).body.commit.tree.sha;
    requireProof(/^[a-f0-9]{40}$/u.test(tree) && original !== tree, "changed tree");
  }
}

export async function releaseTree(root) {
  const identical = await reuse(directory(root, "identical"), false);
  const lost = await reuse(directory(root, "lost"), true);
  const changed = directory(root, "changed");
  const run = json(changed, "run.json");
  for (const phase of ["authorize", "publisher"]) {
    commitDiffers(changed, run, phase);
    requireProof(stage(changed, phase, run).size === 0, "tree reuse");
  }
  const { input, proof } = await artifacts(changed, new Set());
  const { releaseJobs, releaseRun } = input;
  for (const { releaseJob } of TREE_PROVEN_RELEASE_JOBS) {
    executed(exactJob(releaseJobs, releaseRun, releaseJob, releaseRun.run_attempt));
  }
  const runs = [...identical.runs, ...lost.runs, ...proof.runs];
  requireProof(new Set(runs.map(({ id }) => id)).size === runs.length, "distinct tagged runs");
  return {
    runs,
    artifacts: [...identical.artifacts, ...lost.artifacts, ...proof.artifacts],
    packages: [...identical.packages, ...lost.packages, ...proof.packages],
  };
}

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const releaseRepository = "oscharko-dev/Keiko";
const releasesApi = "https://api.github.com/repos/oscharko-dev/keiko/releases";
const latestUrl = releasesApi + "/latest";
const stableUpdate = {
  id: 490207902,
  tag: "v1.7.0",
  version: "1.7.0",
  commit: "a45e891f50028f0abb61d29681695532c25eec42",
};
// Archive, manifest, and checksum identities from the immutable GitHub release.
const stableAssetPins = {
  "macos-arm64": [
    [911591592, 243452561, "04988db11cf5a0acc1393e3afb3fe32e76a2d74e4dcbf3790517873c55048005"],
    [911592975, 449117, "cc4f473a9bea73841345daa2e3c7074d2db34b88a9afbbfa0243879c5bd0df59"],
    [911592977, 88, "072a4858882c2ff77cdda043f8a05f91444c838e35e74585f69ad10e959ae523"],
  ],
  "macos-x64": [
    [911591588, 243493181, "eb1888307758b60816fdf3666dbdfb81b3d059f848944074db3ad3d3d2190459"],
    [911593009, 449041, "4c508d2a61ebfc932b085e1492afd9d514d6b073d60081721eabe50bb21cca94"],
    [911593011, 86, "457ae39dfba0467a0075def4718c9785049efed0b8bef11517b0ce0e29e64b26"],
  ],
};
const transportRelease = { id: 489056800, tag: "npm-folder-1.6.0", version: "1.6.0" };
const npmUpdaterIntegrity =
  "sha512-VGwbghmZ6/G/22trbhRzCmwOupShowEONL4yzBI4Kb6v43LzuPhekBIvJV/YLode/kH9jkgZ9/ARsst3eNAlKw==";
const npmUpdaterPackBytes = 55_202_135;
const transportArchives = {
  "macos-arm64": [
    905833320,
    50942793,
    "c206bac14b3a85461c83b1308d29fb8c05bfa71b661f0b9f0f965c5bfc213768",
  ],
  "macos-x64": [
    905833314,
    51785663,
    "0358b1414898cb9d535697dbea078088513d0e4a043c2fb51e587e69a5f699c2",
  ],
};

function releaseJson(root, name) {
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  check(stat?.isFile() && stat.size > 0 && stat.size <= 256_000, "npm-prerelease-release-capture");
  const text = readFileSync(file, "utf8");
  return { text, data: JSON.parse(text), sha256: digest(text) };
}

function assertOfficialRelease(release, identity, prerelease) {
  check(
    release.id === identity.id &&
      release.tag_name === identity.tag &&
      release.url?.toLowerCase() === `${releasesApi}/${identity.id}` &&
      release.immutable === true &&
      release.draft === false &&
      release.prerelease === prerelease &&
      Number.isFinite(Date.parse(release.published_at)),
    "npm-prerelease-release-identity",
  );
}

function releaseAssetIdentity({ assets }) {
  return assets
    .map(({ id, name, size, state, digest: sha256, browser_download_url }) => [
      id,
      name,
      size,
      state,
      sha256,
      browser_download_url,
    ])
    .sort((a, b) => a[0] - b[0]);
}

function requirePinnedMetadata(release, name, [id, size, sha256]) {
  const actual = single(
    release.assets.filter((asset) => asset.name === name),
    "npm-prerelease-asset-count",
  );
  const destination = `https://github.com/${releaseRepository}/releases/download/${release.tag_name}/${name}`;
  check(
    actual.id === id &&
      actual.size === size &&
      actual.digest === "sha256:" + sha256 &&
      actual.state === "uploaded" &&
      actual.browser_download_url?.toLowerCase() === destination.toLowerCase(),
    "npm-prerelease-asset-metadata",
  );
}

function requirePinnedBytes(root, name, [, size, sha256]) {
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  check(
    stat?.isFile() && stat.size === size && sha256FileChunked(file, size) === sha256,
    "npm-prerelease-asset-bytes",
  );
}

function companionArchive(root, release, target) {
  const name = `keiko-${target}.npm.zip`;
  const pin = transportArchives[target];
  requirePinnedMetadata(release, name, pin);
  requirePinnedBytes(directory(root, "published"), name, pin);
  return pin[2];
}

function stableArchive(root, release, snapshot) {
  const { target } = releaseJson(root, "assets.json").data;
  const archive = portableArchiveEvidence(root, target, snapshot);
  const names = [archive.name, `${target}-portable-manifest.json`, `${target}-SHA256SUMS.txt`];
  const pins = stableAssetPins[target];
  for (const [index, name] of names.entries()) {
    requirePinnedMetadata(release, name, pins[index]);
    requirePinnedBytes(root, name, pins[index]);
  }
  check(
    archive.version === stableUpdate.version && archive.sha256 === pins[0][2],
    "npm-prerelease-stable-archive-identity",
  );
  const manifest = readPortableManifest(archive);
  requireManifestIdentity(archive, manifest);
  check(
    manifest.data.release.commitSha === stableUpdate.commit &&
      manifest.data.artifact.assetId === pins[0][0],
    "npm-prerelease-stable-manifest-commit",
  );
  const checksum = {
    name: names[2],
    size: pins[2][1],
    text: readFileSync(join(root, names[2]), "utf8"),
  };
  check(
    manifest.sha256 === pins[1][2] && sha256(checksum.text) === pins[2][2],
    "npm-prerelease-stable-replay-bytes",
  );
  return { archive, manifest, checksum };
}

function capturedPrereleaseInputs(evidence, root) {
  const stable = directory(evidence, "stable");
  const companion = directory(evidence, "companion");
  const latest = releaseJson(stable, "latest.json");
  const stableRelease = releaseJson(stable, "release.json");
  const prerelease = releaseJson(companion, "release.json");
  assertOfficialRelease(latest.data, stableUpdate, false);
  assertOfficialRelease(stableRelease.data, stableUpdate, false);
  assertOfficialRelease(prerelease.data, transportRelease, true);
  check(
    latest.data.target_commitish === stableUpdate.commit &&
      stableRelease.data.target_commitish === stableUpdate.commit &&
      Date.parse(latest.data.published_at) > Date.parse(prerelease.data.published_at) &&
      isDeepStrictEqual(
        releaseAssetIdentity(latest.data),
        releaseAssetIdentity(stableRelease.data),
      ),
    "npm-prerelease-latest-stable-pair",
  );
  const { archive, manifest, checksum } = stableArchive(
    stable,
    latest.data,
    join(root, "stable.zip"),
  );
  return {
    latest,
    prerelease,
    archive,
    manifest,
    media: {
      metadata: { text: stableRelease.text, size: Buffer.byteLength(stableRelease.text) },
      checksum,
    },
    archiveSha256: companionArchive(companion, prerelease.data, archive.target),
  };
}

function jsonResponse(text) {
  return new globalThis.Response(text, {
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(text)),
    },
  });
}

function publicUpdaterRequest(request) {
  check(
    request.method === "GET" && !request.headers.has("authorization"),
    "npm-prerelease-public-fetch",
  );
}

function recordUpdaterRequest(requests, input, options) {
  const attempt = { url: undefined, method: undefined, authenticated: undefined };
  requests.push(attempt);
  const request = new globalThis.Request(input, options);
  attempt.url = request.url;
  attempt.method = request.method;
  attempt.authenticated = request.headers.has("authorization");
  publicUpdaterRequest(request);
  return request;
}

async function observeLatest(probe, updater, inputs, metadata) {
  const { archive, manifest } = inputs;
  const replay = capturedPortableRelease(archive, manifest, inputs.media);
  const stableReplay = replay.fetch("authentic");
  const requests = [];
  const gatewayReadinessFetch = (input, options) => {
    const request = recordUpdaterRequest(requests, input, options);
    const { url } = request;
    check(
      !new URL(url).pathname.endsWith("/" + archive.name),
      "npm-prerelease-updater-archive-request",
    );
    if (url === latestUrl) return Promise.resolve(jsonResponse(metadata));
    return stableReplay(request);
  };
  const report = await probe(
    { env: {}, activityLog: nullServerLogSink(), gatewayReadinessFetch },
    updater.productVersion,
    archive.target,
    randomUUID(),
  );
  return { report, requests, archiveReads: replay.archiveReads() };
}

function assertStableAsset({ asset, target }, { archive, manifest }) {
  check(target === archive.target && asset, "npm-prerelease-stable-identity");
  check(
    asset.assetId === manifest.data.artifact.assetId &&
      asset.releaseId === stableUpdate.id &&
      asset.assetName === archive.name &&
      asset.sha256 === archive.sha256 &&
      asset.manifestSha256 === manifest.sha256 &&
      asset.checksumVerified === true,
    "npm-prerelease-stable-identity",
  );
}

function publicUpdaterRequests(requests) {
  return requests.every(
    ({ url, method, authenticated }) =>
      typeof url === "string" && method === "GET" && authenticated === false,
  );
}

export function assertNpmPrereleaseUpdater({ report, archiveReads, requests }, inputs) {
  const asset = report.portableAsset;
  check(
    report.status === "live" &&
      report.targetVersion === stableUpdate.version &&
      report.release?.tag === stableUpdate.tag &&
      asset?.status === "eligible",
    "npm-prerelease-stable-updater",
  );
  assertStableAsset(asset, inputs);
  const prefix = `https://github.com/${releaseRepository}/releases/download/${stableUpdate.tag}/`;
  const { target } = inputs.archive;
  const expected = [
    latestUrl,
    prefix + `${target}-portable-manifest.json`,
    prefix + `${target}-SHA256SUMS.txt`,
  ];
  check(
    archiveReads === 0 &&
      publicUpdaterRequests(requests) &&
      isDeepStrictEqual(
        requests.map(({ url }) => url.toLowerCase()),
        expected.map((url) => url.toLowerCase()),
      ),
    "npm-prerelease-updater-request-scope",
  );
}

function assertTransportRefused({ report, requests, archiveReads }) {
  check(
    report.status === "malformed" &&
      report.targetVersion === undefined &&
      report.portableAsset === undefined &&
      report.blockers?.some(({ code }) => code === "portable-release-malformed"),
    "npm-prerelease-update-trust",
  );
  check(
    requests.length === 1 &&
      requests[0].url === latestUrl &&
      publicUpdaterRequests(requests) &&
      archiveReads === 0,
    "npm-prerelease-transport-request",
  );
}

async function rejectUnpinnedStableAssets(root, { archive: { target }, latest: { data } }) {
  const name = `${target}-SHA256SUMS.txt`;
  const pin = stableAssetPins[target][2];
  const changed = {
    ...data,
    assets: data.assets.map((asset) =>
      asset.name === name ? { ...asset, digest: "sha256:" + "0".repeat(64) } : asset,
    ),
  };
  await mustReject("npm-prerelease-asset-metadata", () =>
    requirePinnedMetadata(changed, name, pin),
  );
  writeFileSync(join(root, name), Buffer.alloc(pin[1]), { flag: "wx", mode: 0o600 });
  await mustReject("npm-prerelease-asset-bytes", () => requirePinnedBytes(root, name, pin));
}

export async function rejectNpmPrereleaseTransport(probe, updater, inputs, root) {
  await rejectUnpinnedStableAssets(root, inputs);
  await mustReject("npm-prerelease-public-fetch", () =>
    publicUpdaterRequest(new globalThis.Request(latestUrl, { method: "POST" })),
  );
  await mustReject("npm-prerelease-public-fetch", () =>
    publicUpdaterRequest(
      new globalThis.Request(latestUrl, { headers: { Authorization: "fixture" } }),
    ),
  );
  const raw = inputs.prerelease.data;
  const controls = [
    inputs.prerelease.text,
    JSON.stringify({ ...raw, prerelease: false }),
    JSON.stringify({ ...raw, tag_name: `v${transportRelease.version}` }),
  ];
  for (const metadata of controls) {
    const result = await observeLatest(probe, updater, inputs, metadata);
    assertTransportRefused(result);
    await mustReject("npm-prerelease-stable-updater", () =>
      assertNpmPrereleaseUpdater(result, inputs),
    );
  }
}

function requireNpmUpdater(updater, integrity) {
  check(
    updater?.from === "npm" &&
      updater.productVersion === transportRelease.version &&
      integrity === npmUpdaterIntegrity,
    "npm-prerelease-updater-installation",
  );
}

function exactUpdaterPack(updater) {
  const filename = `oscharko-dev-keiko-${transportRelease.version}.tgz`;
  const path = join(dirname(updater.installDir), "pack", filename);
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(file);
    check(
      info.isFile() && info.size === npmUpdaterPackBytes,
      "npm-prerelease-updater-tarball-size",
    );
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(file, bytes, offset, bytes.length - offset, null);
      check(read > 0, "npm-prerelease-updater-tarball-size");
      offset += read;
    }
    check(readSync(file, Buffer.alloc(1)) === 0, "npm-prerelease-updater-tarball-size");
    check(
      "sha512-" + createHash("sha512").update(bytes).digest("base64") === npmUpdaterIntegrity,
      "npm-prerelease-updater-tarball-integrity",
    );
    return bytes;
  } finally {
    closeSync(file);
  }
}

function unpackUpdaterPayload(updater, root) {
  const archive = join(root, "updater.tgz");
  writeFileSync(archive, exactUpdaterPack(updater), { flag: "wx", mode: 0o600 });
  const result = spawnSync(resolveHostExecutable("tar"), ["-xzf", archive, "-C", root], {
    cwd: root,
    timeout: 60_000,
    stdio: "ignore",
    windowsHide: true,
  });
  check(result.error === undefined && result.status === 0, "npm-prerelease-updater-unpack");
  return join(root, "package");
}

function assertInstalledUpdaterPayload(packageRoot, reference) {
  const sha256 = packagePayloadDigest(packageRoot);
  check(sha256 === reference, "npm-prerelease-updater-installed-bytes");
  return sha256;
}

async function verifiedUpdaterSnapshot(updater, artifactDigest, root) {
  const reference = unpackUpdaterPayload(updater, root);
  const installed = join(root, "installed-updater");
  cpSync(updater.installDir, installed, {
    recursive: true,
    errorOnExist: true,
    force: false,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter(path) {
      check(
        process.platform !== "win32" || !lstatSync(path).isSymbolicLink(),
        "npm-prerelease-updater-snapshot-link",
      );
      return true;
    },
  });
  check(
    installationDigest(installed) === artifactDigest,
    "npm-prerelease-updater-installation-drift",
  );
  const packageRoot = join(installed, "node_modules", "@oscharko-dev", "keiko");
  const sha256 = assertInstalledUpdaterPayload(packageRoot, packagePayloadDigest(reference));
  const referenceManifest = join(reference, "package.json");
  const original = readFileSync(referenceManifest);
  writeFileSync(referenceManifest, Buffer.concat([original, Buffer.from("\n")]));
  await mustReject("npm-prerelease-updater-installed-bytes", () =>
    assertInstalledUpdaterPayload(packageRoot, packagePayloadDigest(reference)),
  );
  return { packageRoot, sha256 };
}

export async function npmPrereleaseUpdater({
  artifact: updater,
  artifactIntegrity,
  artifactDigest,
  evidence,
  root,
}) {
  check(typeof evidence === "string" && evidence.length > 0, "npm-prerelease-capture-root");
  requireNpmUpdater(updater, artifactIntegrity);
  // Use the installed updater's fetch seam so release selection, asset validation, and trust
  // evaluation see the captured bytes through their production entry point.
  const layout = await verifiedUpdaterSnapshot(updater, artifactDigest, root);
  const { fetchPortableGitHubReleaseAssets: probe } = await installedPortableModule(
    layout,
    "keiko-server",
    "update-preflight-portable-assets",
  );
  const inputs = capturedPrereleaseInputs(evidence, root);
  const selected = await observeLatest(probe, updater, inputs, inputs.latest.text);
  assertNpmPrereleaseUpdater(selected, inputs);
  const authenticated = selected.requests.map((request, index) =>
    index === 0 ? { ...request, authenticated: true } : request,
  );
  await mustReject("npm-prerelease-updater-request-scope", () =>
    assertNpmPrereleaseUpdater({ ...selected, requests: authenticated }, inputs),
  );
  await rejectNpmPrereleaseTransport(probe, updater, inputs, root);
  const differentPackageIntegrity = "sha512-" + Buffer.alloc(64).toString("base64");
  await mustReject("npm-prerelease-updater-installation", () =>
    requireNpmUpdater(updater, differentPackageIntegrity),
  );
  return {
    status: "passed",
    negativeControl: "passed",
    npmPrereleaseUpdate: {
      version: updater.productVersion,
      installedFrom: updater.from,
      updaterPayloadSha256: layout.sha256,
      target: inputs.archive.target,
      stableReleaseId: stableUpdate.id,
      latestMetadataSha256: inputs.latest.sha256,
      stableArchiveSha256: inputs.archive.sha256,
      companionReleaseId: transportRelease.id,
      companionMetadataSha256: inputs.prerelease.sha256,
      companionArchiveSha256: inputs.archiveSha256,
    },
  };
}

const resolverWorkflow = ".github/workflows/npm-folder-qualify.yml";
const qualificationNight = "47 14 * * *";
const bash = "/bin/bash";
const resolverToken = "lab-placeholder";
const resolverStandIn = String.raw`#!/bin/bash
set -eu
case "$0" in
  */npm)
    tool=npm
    spec="@oscharko-dev/keiko@$KEIKO_PR_LAB_VERSION"
    if [ "$#" -ne 5 ] || [ "$1" != view ] || [ "$2" != "$spec" ] ||
       [ "$3" != version ] || [ "$4" != --json ] ||
       [ "$5" != --registry=https://registry.npmjs.org/ ]; then
      printf 'wrong-npm-command\n' >> "$KEIKO_PR_LAB_CALLS"
      exit 77
    fi
    outcome="$KEIKO_PR_LAB_NPM"
    answer="\"$KEIKO_PR_LAB_VERSION\""
    ;;
  */gh)
    tool=gh
    path="repos/$GITHUB_REPOSITORY/releases/tags/v$KEIKO_PR_LAB_VERSION"
    if [ "$#" -ne 2 ] || [ "$1" != api ] || [ "$2" != "$path" ] ||
       [ "$GH_TOKEN" != "$GITHUB_TOKEN" ]; then
      printf 'wrong-gh-command\n' >> "$KEIKO_PR_LAB_CALLS"
      exit 77
    fi
    outcome="$KEIKO_PR_LAB_GH"
    answer="{\"tag_name\":\"v$KEIKO_PR_LAB_VERSION\"}"
    ;;
  *) exit 77 ;;
esac
printf '%s:%s\n' "$tool" "$outcome" >> "$KEIKO_PR_LAB_CALLS"
case "$tool:$outcome" in
  *:present) printf '%s\n' "$answer"; exit 0 ;;
  npm:missing) printf 'npm error code E404\n' >&2 ;;
  npm:unavailable) printf 'npm error code EAI_AGAIN\n' >&2 ;;
  gh:missing) printf 'HTTP 404: Not Found\n' >&2 ;;
  gh:unavailable) printf 'HTTP 503: Service Unavailable\n' >&2 ;;
  gh:denied) printf 'HTTP 403: Forbidden\n' >&2 ;;
  *) exit 77 ;;
esac
exit 1
`;

function assertResolverConsumer(resolve, qualify) {
  check(
    resolve.outputs?.publishable === "${{ steps.resolve.outputs.publishable }}" &&
      resolve.outputs?.version === "${{ steps.resolve.outputs.version }}" &&
      qualify?.needs === "resolve" &&
      qualify.if === "needs.resolve.outputs.publishable == 'true'",
    "npm-resolver-workflow-consumer",
  );
}

function assertResolverShell(resolve, defaults, step) {
  const jobShell = resolve.defaults?.run?.shell;
  const defaultShell = defaults?.run?.shell;
  const shell = step.shell ?? jobShell ?? defaultShell ?? "bash";
  check(
    shell === "bash" && resolve["runs-on"] === "ubuntu-latest" && typeof step.run === "string",
    "npm-resolver-workflow-shell",
  );
}

function assertResolverNight(triggers) {
  check(
    triggers.pull_request === undefined &&
      isDeepStrictEqual(triggers.schedule, [{ cron: qualificationNight }]),
    "npm-resolver-workflow-trigger",
  );
}

function assertResolverVersionInputs(manual, called) {
  check(
    manual?.type === "string" &&
      manual.required === false &&
      called?.type === "string" &&
      called.required === true,
    "npm-resolver-workflow-trigger",
  );
}

function assertResolverEvents(triggers, step, job) {
  check(triggers, "npm-resolver-workflow-trigger");
  assertResolverNight(triggers);
  assertResolverVersionInputs(
    triggers.workflow_dispatch?.inputs?.version,
    triggers.workflow_call?.inputs?.version,
  );
  check(
    job.if === undefined &&
      step.if === undefined &&
      !job["continue-on-error"] &&
      !step["continue-on-error"],
    "npm-resolver-workflow-trigger",
  );
}

function assertResolverEnvironment(step) {
  check(
    isDeepStrictEqual(step.env, {
      GITHUB_TOKEN: "${{ github.token }}",
      REQUESTED_VERSION: "${{ inputs.version }}",
    }),
    "npm-resolver-workflow-environment",
  );
}

function exactVersionResolver() {
  const workflow = readFileSync(join(repositoryRoot, resolverWorkflow), "utf8");
  const { jobs, defaults, on } = parse(workflow);
  const { resolve, qualify } = jobs ?? {};
  check(resolve && qualify, "npm-resolver-workflow-jobs");
  const step = single(
    (resolve.steps ?? []).filter(({ id }) => id === "resolve"),
    "npm-resolver-workflow-step",
  );
  assertResolverShell(resolve, defaults, step);
  assertResolverConsumer(resolve, qualify);
  assertResolverEvents(on, step, resolve);
  assertResolverEnvironment(step);
  return { workflow, step, on, resolve };
}

function prepareVersionResolver(root) {
  const commandDir = join(root, "commands");
  mkdirSync(commandDir, { mode: 0o700 });
  for (const command of ["npm", "gh"]) {
    writeFileSync(join(commandDir, command), resolverStandIn, { flag: "wx", mode: 0o700 });
  }
  symlinkSync(process.execPath, join(commandDir, "node"));
  const manifest = readFileSync(join(repositoryRoot, "package.json"), "utf8");
  const { workflow, step, on, resolve } = exactVersionResolver();
  const script = join(root, "workflow-run.sh");
  writeFileSync(script, step.run, { flag: "wx", mode: 0o600 });
  return {
    root,
    script,
    commandDir,
    workflowSha256: sha256(workflow),
    bindings: { step, on, resolve },
    version: JSON.parse(manifest).version,
  };
}

function lines(path) {
  return readFileSync(path, "utf8").trim().split(/\r?\n/u).filter(Boolean);
}

function resolverOutput(result, { receipt, calls, summary }) {
  check(
    result.error === undefined && result.signal === null && Number.isInteger(result.status),
    "npm-resolver-shell-execution",
  );
  const notice = lines(summary).find((line) =>
    line.startsWith("npm folder qualification skipped: "),
  );
  return {
    status: result.status,
    outputs: lines(receipt),
    calls: lines(calls),
    skipped: notice !== undefined,
    notice,
    error: result.stderr.trim(),
  };
}

function runVersionResolver(fixture, name, npm, gh, event = "pull_request") {
  const { root, script, commandDir, version } = fixture;
  const files = {
    receipt: join(root, `${name}.outputs`),
    calls: join(root, `${name}.commands`),
    summary: join(root, `${name}.summary`),
  };
  for (const file of Object.values(files)) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  const result = spawnSync(bash, ["--noprofile", "--norc", "-e", script], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 32768,
    env: {
      PATH: commandDir,
      GITHUB_EVENT_NAME: event,
      GITHUB_TOKEN: resolverToken,
      REQUESTED_VERSION: event === "pull_request" ? "" : version,
      GITHUB_REPOSITORY: releaseRepository,
      GITHUB_OUTPUT: files.receipt,
      GITHUB_STEP_SUMMARY: files.summary,
      KEIKO_PR_LAB_VERSION: version,
      KEIKO_PR_LAB_NPM: npm,
      KEIKO_PR_LAB_GH: gh,
      KEIKO_PR_LAB_CALLS: files.calls,
    },
  });
  return resolverOutput(result, files);
}

function assertResolverCalls(result, calls) {
  check(isDeepStrictEqual(result.calls, calls), "npm-resolver-command-trace");
}

function assertResolverSuccess(result, version, publishable, calls) {
  assertResolverCalls(result, calls);
  check(
    result.status === 0 &&
      result.skipped === !publishable &&
      result.error === "" &&
      isDeepStrictEqual(result.outputs, [`version=${version}`, `publishable=${publishable}`]),
    "npm-resolver-qualification-output",
  );
}

function assertResolverTransportFailure(result, calls) {
  assertResolverCalls(result, calls);
  check(
    result.status !== 0 && !result.skipped && result.outputs.length === 0,
    "npm-resolver-transport-false-green",
  );
}

export function assertNpmFolderPrResolver(observed, version) {
  assertResolverSuccess(observed.published, version, true, ["npm:present", "gh:present"]);
  assertResolverSuccess(observed.missingNpm, version, false, ["npm:missing"]);
  assertResolverSuccess(observed.missingRelease, version, false, ["npm:present", "gh:missing"]);
  check(
    observed.missingNpm.notice?.includes(`npm does not hold @oscharko-dev/keiko@${version}`) &&
      observed.missingRelease.notice?.includes(`the product release v${version} does not exist`),
    "npm-resolver-definitive-absence-notice",
  );
  assertResolverTransportFailure(observed.manualMissing, ["npm:present", "gh:missing"]);
  check(
    observed.manualMissing.error.includes("can only be built for a published version"),
    "npm-resolver-manual-missing-error",
  );
  assertResolverTransportFailure(observed.unavailableNpm, ["npm:unavailable"]);
  assertResolverTransportFailure(observed.unavailableRelease, ["npm:present", "gh:unavailable"]);
  assertResolverTransportFailure(observed.deniedRelease, ["npm:present", "gh:denied"]);
}

export async function rejectBlindNpmFolderPrResolver({ missingNpm, missingRelease }, bindings) {
  const { step, on, resolve } = bindings;
  await mustReject("npm-resolver-workflow-environment", () =>
    assertResolverEnvironment({ ...step, env: { ...step.env, GITHUB_TOKEN: undefined } }),
  );
  for (const change of [
    { schedule: undefined },
    { schedule: [] },
    { schedule: [{ cron: "47 14 * * 1" }] },
    { pull_request: { branches: ["dev"] } },
    { workflow_dispatch: undefined },
    { workflow_call: undefined },
  ]) {
    await mustReject("npm-resolver-workflow-trigger", () =>
      assertResolverEvents({ ...on, ...change }, step, resolve),
    );
  }
  await mustReject("npm-resolver-transport-false-green", () =>
    assertResolverTransportFailure(
      {
        ...missingNpm,
        calls: ["npm:unavailable"],
      },
      ["npm:unavailable"],
    ),
  );
  await mustReject("npm-resolver-transport-false-green", () =>
    assertResolverTransportFailure(
      {
        ...missingRelease,
        calls: ["npm:present", "gh:unavailable"],
      },
      ["npm:present", "gh:unavailable"],
    ),
  );
}

export function observeNpmFolderPrResolver(root) {
  const fixture = prepareVersionResolver(root);
  const observed = {
    published: runVersionResolver(fixture, "published", "present", "present"),
    missingNpm: runVersionResolver(fixture, "missing-npm", "missing", "present"),
    missingRelease: runVersionResolver(fixture, "missing-release", "present", "missing"),
    manualMissing: runVersionResolver(
      fixture,
      "manual-missing",
      "present",
      "missing",
      "workflow_dispatch",
    ),
    unavailableNpm: runVersionResolver(fixture, "unavailable-npm", "unavailable", "present"),
    unavailableRelease: runVersionResolver(
      fixture,
      "unavailable-release",
      "present",
      "unavailable",
    ),
    deniedRelease: runVersionResolver(fixture, "denied-release", "present", "denied"),
  };
  return {
    observed,
    version: fixture.version,
    workflowSha256: fixture.workflowSha256,
    bindings: fixture.bindings,
  };
}

export async function npmFolderPrVersionResolver({ root }) {
  const { observed, version, workflowSha256, bindings } = observeNpmFolderPrResolver(root);
  await rejectBlindNpmFolderPrResolver(observed, bindings);
  assertNpmFolderPrResolver(observed, version);
  return {
    status: "passed",
    negativeControl: "passed",
    resolver: {
      version,
      workflowSha256,
      boundary: "npm-and-gh-command-stand-ins",
    },
  };
}
