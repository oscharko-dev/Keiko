// The repository has GitHub immutable releases enabled: once a release is published, no asset can be
// added, replaced or deleted, and a deleted immutable release burns its tag name for good. v1.0.0
// was lost that way on 2026-09-14, when the publisher created the release as published and only then
// uploaded its downloads ("HTTP 422: Cannot upload assets to an immutable release"). A portable
// release is therefore assembled as a draft and published only after every download and its signed
// evidence verify on GitHub. These decisions live here, not in the spawned publisher, so in-process
// tests can prove every branch.

import { publishedReleaseBodyFailure } from "./changelog-release.mjs";
import { PORTABLE_MANIFEST_MAX_BYTES } from "./portable-download-bounds.mjs";

const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/u;

/**
 * The id of the draft this run created, read from GitHub's answer to the create call itself. A lookup
 * in the release listing right after the create missed the new draft on 2026-09-14 (v1.0.1: "found
 * 0"), because the listing lags behind the write.
 *
 * @param release  the REST create-release response
 * @returns {{ id?: number, failure?: string }}
 */
export function createdDraftId(release, tag) {
  if (release?.tag_name !== tag || release?.draft !== true) {
    return {
      failure: `GitHub did not answer the draft release create for ${tag} with that draft.`,
    };
  }
  return Number.isSafeInteger(release.id) && release.id > 0
    ? { id: release.id }
    : { failure: `the draft GitHub release for ${tag} has no valid id.` };
}

/**
 * Why an existing draft of the tag cannot be completed by this run, or undefined when it can. An
 * interrupted publish leaves its draft behind; a draft carrying the evaluation lane's manifest is
 * not this lane's to complete.
 */
export function resumableDraftFailure(view, tag, evaluationManifestAssetName) {
  // Only a readable asset list can prove the evaluation manifest is absent.
  const assets = view?.assets;
  if (!Array.isArray(assets) || assets.some((asset) => typeof asset?.name !== "string")) {
    return `the draft GitHub release ${tag} has an invalid asset listing.`;
  }
  if (assets.some((asset) => asset.name === evaluationManifestAssetName)) {
    return `the draft GitHub release ${tag} carries the evaluation lane's manifest; a qualified production publish needs its own version and tag.`;
  }
  return Number.isSafeInteger(view?.databaseId) && view.databaseId > 0
    ? undefined
    : `the draft GitHub release ${tag} has no valid id.`;
}

/**
 * GitHub records a SHA-256 digest for every uploaded asset. Checking it against the bytes this run
 * verified proves the upload before the release becomes immutable, instead of only afterwards.
 *
 * An expected asset may also carry `assetId`, the immutable GitHub asset id a signed manifest
 * recorded; an asset replaced with identical bytes keeps its digest but gets a new id, so a
 * differing id fails too.
 *
 * @param expectedAssets  [{ assetName, expectedSha256, assetId? }]
 * @returns one failure per missing or mismatching digest
 */
export function remoteDigestFailures(remoteAssets, expectedAssets) {
  const byName = new Map(
    (Array.isArray(remoteAssets) ? remoteAssets : []).map((asset) => [asset?.name, asset]),
  );
  return expectedAssets.flatMap(({ assetName, expectedSha256, assetId }) => {
    if (assetId !== undefined && byName.get(assetName)?.id !== assetId) {
      return [`${assetName} on GitHub is not the asset whose id was signed or verified.`];
    }
    const digest = byName.get(assetName)?.digest;
    if (typeof digest !== "string" || !SHA256_DIGEST.test(digest)) {
      return [`${assetName} has no SHA-256 digest on GitHub.`];
    }
    return digest === `sha256:${expectedSha256}`
      ? []
      : [`${assetName} on GitHub does not carry the bytes this run verified.`];
  });
}

/**
 * What a release carries beyond the assets this run validated, or undefined when it carries no
 * others. Missing assets are reported by the per-asset checks. A resumed draft can still hold an
 * asset an earlier run uploaded (a stale package of an unsupported target, a team variant); once
 * the release is published it would be an immutable download outside the validated bundle
 * (PR #4464).
 *
 * @param expected  [{ assetName }] — every asset this run validated for the release
 * @returns a clause such as "carries assets this run did not validate: a, b"
 */
export function unvalidatedReleaseAssets(remoteAssets, expected) {
  const allowed = new Set(expected.map((entry) => entry.assetName));
  const names = (Array.isArray(remoteAssets) ? remoteAssets : []).map((asset) => asset?.name);
  const seen = new Set();
  const refused = new Set();
  for (const name of names) {
    if (!allowed.has(name) || seen.has(name)) refused.add(String(name));
    seen.add(name);
  }
  return refused.size === 0
    ? undefined
    : `carries assets this run did not validate: ${[...refused].join(", ")}`;
}

/**
 * The public download records of the manifests on a published release. A rerun cannot rebuild the
 * signed manifest bytes, so after verifyPublishedPortableEvidence proved GitHub's digest against the
 * signed download, that digest and size are what an unauthenticated download must return.
 *
 * @param manifestBindings  [{ assetName }] — one per portable-manifest asset
 * @returns [{ assetName, expectedSha256, expectedSize, firstClassArchive: false }]
 */
export function publishedManifestDownloads(manifestBindings, remoteAssets) {
  const remoteByName = new Map(
    (Array.isArray(remoteAssets) ? remoteAssets : []).map((asset) => [asset?.name, asset]),
  );
  return manifestBindings.map(({ assetName }) => {
    const remote = remoteByName.get(assetName);
    return {
      assetName,
      expectedSha256: String(remote?.digest).slice("sha256:".length),
      expectedSize: remote?.size,
      firstClassArchive: false,
    };
  });
}

/** The message for a published release that cannot take the downloads it lacks. */
export function immutableReleaseRepairFailure(tag, detail) {
  return `GitHub release ${tag} is already published and ${detail}; an immutable release cannot be repaired, so publish the next patch version instead.`;
}

function readGithubJson(runGh, path) {
  const result = runGh(["api", path]);
  if (result?.error !== undefined || result?.status !== 0) {
    return /\bHTTP 404\b/u.test(String(result?.stderr ?? ""))
      ? { kind: "missing" }
      : { kind: "error" };
  }
  try {
    return { kind: "found", value: JSON.parse(String(result.stdout)) };
  } catch {
    return { kind: "error" };
  }
}

function peelToCommit(runGh, repository, target) {
  if (target?.type === "commit") return target.sha;
  if (target?.type !== "tag") return undefined;
  const annotated = readGithubJson(runGh, `repos/${repository}/git/tags/${String(target.sha)}`);
  const object = annotated.kind === "found" ? annotated.value?.object : undefined;
  return object?.type === "commit" ? object.sha : undefined;
}

/**
 * Publishing a draft binds it to wherever its tag points at that moment, so the tag is re-read at
 * the publication boundary and must still name the commit this run checked out.
 *
 * @param runGh  (args) => {status, stdout, stderr, error}
 * @returns a failure message, or undefined when the tag points at `head`
 */
export function releaseTagAtHeadFailure({ head, repository, runGh, tag }) {
  const ref = readGithubJson(runGh, `repos/${repository}/git/ref/tags/${tag}`);
  if (ref.kind === "missing")
    return `tag ${tag} does not exist on GitHub, so the draft cannot be published.`;
  if (ref.kind === "error") return `tag ${tag} could not be read on GitHub.`;
  const commit = peelToCommit(runGh, repository, ref.value?.object);
  if (typeof commit !== "string" || !COMMIT_SHA.test(commit)) {
    return `tag ${tag} does not resolve to a commit on GitHub.`;
  }
  return commit === head
    ? undefined
    : `tag ${tag} points at ${commit} on GitHub, not at the checked-out ${head}; a release created or published now would bind to another commit.`;
}

/**
 * The GitHub steps of a portable publication. The spawned publisher hands in its own seams, so every
 * branch here is proven in-process:
 *   gh(args) → result of any exit, runGh(args) → result that already failed the run on a non-zero
 *   exit, fail(message) → never, log(message), assertTagAtHead(tag),
 *   refuseEvaluationOwnedRelease(viewResult, tag), snapshot(releaseInfo) → { assets, createdAt, id },
 *   verifyAssets(remoteAssets, expected, releaseInfo).
 */
export function openPortableRelease(
  publisher,
  { head, latest, notes, prerelease, repo, tag, title },
) {
  publisher.assertTagAtHead(tag);
  const latestArgs = latest && !prerelease ? ["--latest"] : ["--latest=false"];
  const existing = publisher.gh([
    "release",
    "view",
    tag,
    "--repo",
    repo,
    "--json",
    "isDraft,assets,body,databaseId,name",
  ]);
  if (existing?.status === 0) {
    return openExistingPortableRelease(publisher, existing, {
      latestArgs,
      notes,
      repo,
      tag,
      title,
    });
  }
  publisher.log(`creating draft GitHub release ${tag}.`);
  // The tag was just proven to point at head; target_commitish names the same commit, so even a tag
  // deleted in between could only be recreated where this build came from.
  const created = publisher.runGh([
    "api",
    "--method",
    "POST",
    `repos/${repo}/releases`,
    "-f",
    `tag_name=${tag}`,
    "-f",
    `target_commitish=${head}`,
    "-f",
    `name=${title}`,
    "-f",
    `body=${notes}`,
    "-F",
    "draft=true",
    "-f",
    "make_latest=false",
    "-F",
    `prerelease=${String(prerelease)}`,
  ]);
  const draft = createdDraftId(parsedStdout(created), tag);
  if (draft.failure !== undefined) publisher.fail(draft.failure);
  return { draft: true, id: draft.id, latestArgs, notes, repo, tag };
}

function openExistingPortableRelease(publisher, existing, { latestArgs, notes, repo, tag, title }) {
  const view = parsedStdout(existing);
  // Only resume a draft under this publisher's title. Evaluation drafts use "Keiko <version> (<tag>)".
  if (view?.isDraft === true && view.name === title) {
    return resumeDraft(publisher, view, { latestArgs, notes, repo, tag });
  }
  publisher.refuseEvaluationOwnedRelease(existing, tag);
  const failure = publishedReleaseBodyFailure(tag, view?.body, notes);
  if (failure !== undefined) publisher.fail(failure);
  publisher.log(`GitHub release ${tag} is already published; verifying it.`);
  const known = view?.databaseId === undefined ? {} : { id: view.databaseId };
  return { ...known, notes, published: true, repo, tag };
}

function resumeDraft(publisher, view, { latestArgs, notes, repo, tag }) {
  const failure = resumableDraftFailure(view, tag, publisher.evaluationManifestAssetName);
  if (failure !== undefined) publisher.fail(failure);
  publisher.log(
    `resuming draft GitHub release ${tag} (id ${String(view.databaseId)}) left by an interrupted publish.`,
  );
  return { draft: true, id: view.databaseId, latestArgs, notes, repo, tag };
}

function parsedStdout(result) {
  if (result?.status !== 0) return undefined;
  try {
    return JSON.parse(String(result.stdout ?? ""));
  } catch {
    return undefined;
  }
}

/** Uploads into this run's draft; an already published release never receives an upload. */
export function uploadIntoDraft(publisher, releaseInfo, paths) {
  if (releaseInfo.published === true) return;
  publisher.runGh([
    "release",
    "upload",
    releaseInfo.tag,
    "--repo",
    releaseInfo.repo,
    "--clobber",
    ...paths,
  ]);
}

/** A published release is immutable: it can be verified, never completed. */
export function refuseIncompletePublishedRelease(publisher, releaseInfo, remoteAssets, expected) {
  if (releaseInfo.published !== true) return;
  const names = new Set(
    (Array.isArray(remoteAssets) ? remoteAssets : []).map((asset) => asset?.name),
  );
  const missing = expected.filter((entry) => !names.has(entry.assetName));
  if (missing.length > 0) {
    publisher.fail(
      immutableReleaseRepairFailure(
        releaseInfo.tag,
        `lacks ${missing.map((entry) => entry.assetName).join(", ")}`,
      ),
    );
    return;
  }
  const digestFailures = remoteDigestFailures(remoteAssets, expected);
  if (digestFailures.length > 0) {
    publisher.fail(
      immutableReleaseRepairFailure(releaseInfo.tag, `differs: ${digestFailures.join(" ")}`),
    );
  }
}

function refuseUnvalidatedAssets(publisher, releaseInfo, assets, expected, published) {
  const unvalidated = unvalidatedReleaseAssets(assets, expected);
  if (unvalidated === undefined) return;
  publisher.fail(
    published
      ? immutableReleaseRepairFailure(releaseInfo.tag, unvalidated)
      : `the draft GitHub release ${releaseInfo.tag} ${unvalidated}; delete them from the draft, then run the publish again.`,
  );
}

// The set was verified before the tag check. The draft is read once more right before it is
// published, so an asset added, removed or replaced since then never becomes an immutable public
// download: it must still carry exactly the assets this run verified, with the same digests.
function refuseChangedDraft(publisher, releaseInfo, expected) {
  const snapshot = publisher.snapshot(releaseInfo);
  const { assets } = snapshot;
  publisher.verifyDraft?.(snapshot);
  refuseUnvalidatedAssets(publisher, releaseInfo, assets, expected, false);
  const changed = remoteDigestFailures(assets, expected);
  if (changed.length > 0) {
    publisher.fail(
      `the draft GitHub release ${releaseInfo.tag} changed after this run verified it: ${changed.join(" ")} Run the publish again.`,
    );
  }
}

/**
 * Proves the complete download set on GitHub, then publishes this run's draft as the last GitHub
 * step. The public release is read once more and must carry exactly that set again, so assets that
 * changed between the two reads stop this run before npm, as a rerun would. Returns the assets as
 * the public release lists them.
 */
export function publishVerifiedPortableRelease(publisher, releaseInfo, remoteAssets, expected) {
  refuseIncompletePublishedRelease(publisher, releaseInfo, remoteAssets, expected);
  refuseUnvalidatedAssets(
    publisher,
    releaseInfo,
    remoteAssets,
    expected,
    releaseInfo.published === true,
  );
  publisher.verifyAssets(remoteAssets, expected, releaseInfo);
  // From here on an asset is the exact GitHub asset this run verified: a signed id (archives and
  // setup assets) or the id of the snapshot just verified (evidence uploaded after signing).
  const byName = new Map(remoteAssets.map((asset) => [asset?.name, asset]));
  const pinned = expected.map((entry) => ({
    ...entry,
    assetId: entry.assetId ?? byName.get(entry.assetName)?.id,
  }));
  const digestFailures = remoteDigestFailures(remoteAssets, pinned);
  if (digestFailures.length > 0) {
    publisher.fail(
      `GitHub Release portable asset digests failed:\n  - ${digestFailures.join("\n  - ")}`,
    );
  }
  if (releaseInfo.draft !== true) return remoteAssets;
  publisher.beforePromotion?.();
  publisher.assertTagAtHead(releaseInfo.tag);
  refuseChangedDraft(publisher, releaseInfo, pinned);
  publisher.runGh([
    "release",
    "edit",
    releaseInfo.tag,
    "--repo",
    releaseInfo.repo,
    "--verify-tag",
    "--draft=false",
    // The edit makes the draft public and sets its canonical text in the same request.
    "--notes",
    releaseInfo.notes,
    ...releaseInfo.latestArgs,
  ]);
  publisher.log(`published GitHub release ${releaseInfo.tag}.`);
  const publicSnapshot = publisher.snapshot({ repo: releaseInfo.repo, tag: releaseInfo.tag });
  const publishedInfo = { ...releaseInfo, published: true };
  refuseUnvalidatedAssets(publisher, releaseInfo, publicSnapshot.assets, pinned, true);
  refuseIncompletePublishedRelease(publisher, publishedInfo, publicSnapshot.assets, pinned);
  publisher.verifyAssets(publicSnapshot.assets, expected, releaseInfo);
  return publicSnapshot.assets;
}

/** A draft is invisible to the by-tag endpoint, so a release this run created is read by its id. */
export function releaseSnapshotPath(releaseInfo) {
  return releaseInfo.id === undefined
    ? `repos/${releaseInfo.repo}/releases/tags/${releaseInfo.tag}`
    : `repos/${releaseInfo.repo}/releases/${String(releaseInfo.id)}`;
}

/**
 * Verifies the portable-manifest.json evidence assets of an already published release by their
 * trusted Ed25519 signature and their commit/tag binding, not by a byte match against a locally
 * rebuilt manifest. A rerun cannot reproduce the released evidence bytes when the publish signed
 * the manifest at the release's earlier draft `created_at` (v1.0.1's draft was signed
 * 2026-09-14T20:38:54Z while the published release now carries `created_at` 2026-09-14T23:19:18Z);
 * an Ed25519 signature over the same manifest content at a different `signedAt` produces different
 * bytes even for a deterministic signature scheme. A cryptographic signature check on the released
 * bytes is at least as strong as demanding a byte match against a rebuild.
 *
 * The publisher's seams here are `downloadReleaseAsset(releaseInfo, assetName) → { text, sha256 }`
 * and `verifyPublishedManifestBinding(manifest, expected) → failure | undefined`.
 *
 * @param manifestBindings  [{ assetName, commitSha, releaseTag }] — one per portable-manifest asset
 */
export function verifyPublishedPortableEvidence(
  publisher,
  releaseInfo,
  remoteAssets,
  manifestBindings,
) {
  const remoteByName = new Map(
    (Array.isArray(remoteAssets) ? remoteAssets : []).map((asset) => [asset?.name, asset]),
  );
  const failures = manifestBindings.flatMap((binding) =>
    publishedEvidenceFailuresForBinding(publisher, releaseInfo, remoteByName, binding),
  );
  if (failures.length > 0) {
    publisher.fail(
      `GitHub Release portable evidence verification failed:\n  - ${failures.join("\n  - ")}`,
    );
  }
}

function publishedEvidenceFailuresForBinding(publisher, releaseInfo, remoteByName, binding) {
  const remote = remoteByName.get(binding.assetName);
  if (!validRemoteDigest(remote)) {
    return [`${binding.assetName} has no SHA-256 digest on GitHub.`];
  }
  if (typeof remote.size === "number" && remote.size > PORTABLE_MANIFEST_MAX_BYTES) {
    return [
      `${binding.assetName} is larger than the ${String(PORTABLE_MANIFEST_MAX_BYTES)} byte manifest limit.`,
    ];
  }
  const download = publisher.downloadReleaseAsset(releaseInfo, binding.assetName);
  if (!validDownloadResult(download)) {
    return [`${binding.assetName} could not be downloaded from GitHub.`];
  }
  if (`sha256:${download.sha256}` !== remote.digest) {
    return [`${binding.assetName} bytes do not match the digest GitHub reports.`];
  }
  const manifest = parseJsonOrUndefined(download.text);
  if (manifest === undefined) {
    return [`${binding.assetName} is not valid JSON.`];
  }
  const bindingFailure = publisher.verifyPublishedManifestBinding(manifest, binding);
  return bindingFailure === undefined ? [] : [`${binding.assetName}: ${bindingFailure}`];
}

function validRemoteDigest(remote) {
  return (
    remote !== undefined && typeof remote.digest === "string" && SHA256_DIGEST.test(remote.digest)
  );
}

function validDownloadResult(download) {
  return (
    download !== undefined &&
    typeof download.text === "string" &&
    typeof download.sha256 === "string"
  );
}

function parseJsonOrUndefined(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Downloads a single asset from a GitHub release into a fresh temporary directory and returns its
 * UTF-8 text plus SHA-256 digest. Returns undefined when the download failed or the asset did not
 * land where `gh release download` was expected to write it, so the caller can turn that into a
 * verification failure by name.
 *
 * Seams (all required): `mkdtemp(prefix) → dir`, `runGh(args) → { status, error?, ... }`,
 * `pathJoin(...parts)`, `exists(path)`, `readFile(path) → Buffer`, `sha256(Buffer) → hex`,
 * `toUtf8(Buffer) → string`, `rm(dir, options)`.
 */
export function downloadPortableReleaseAsset(seams, releaseInfo, assetName) {
  const root = seams.mkdtemp("keiko-portable-verify-");
  try {
    const result = seams.runGh([
      "release",
      "download",
      releaseInfo.tag,
      "--repo",
      releaseInfo.repo,
      "--pattern",
      assetName,
      "--dir",
      root,
      "--clobber",
    ]);
    if (result?.error !== undefined || result?.status !== 0) return undefined;
    const filePath = seams.pathJoin(root, assetName);
    if (!seams.exists(filePath)) return undefined;
    const bytes = seams.readFile(filePath);
    return { sha256: seams.sha256(bytes), text: seams.toUtf8(bytes) };
  } finally {
    seams.rm(root, { force: true, recursive: true });
  }
}

/**
 * Verifies a released portable manifest's trusted Ed25519 signature and its commit/tag binding. A
 * rerun of the publish job cannot reproduce the released manifest bytes when the draft was signed
 * at an earlier `created_at` than the release now reports (v1.0.1: draft signed
 * 2026-09-14T20:38:54Z, release created_at 2026-09-14T23:19:18Z). This check is at least as strong
 * as demanding those exact bytes back.
 *
 * Seams: `verifyReleaseTrust(manifest, { now, trustedKeys }) → { ok, reason? }`, and `now: Date`
 * plus `trustedKeys: readonly key[]` for that call.
 * Expected: `{ commitSha, releaseTag }` — the commit this release binds the manifest to (the
 * checked-out HEAD, or the pull-request commit that built the files) and this run's tag.
 */
export function checkPublishedManifestBinding(manifest, expected, seams) {
  const verification = seams.verifyReleaseTrust(manifest, {
    now: seams.now,
    trustedKeys: seams.trustedKeys,
  });
  if (!verification.ok) return `release-trust signature invalid (${verification.reason})`;
  if (manifest.release?.commitSha !== expected.commitSha) {
    return "release.commitSha does not match the commit this release binds";
  }
  if (manifest.release?.releaseTag !== expected.releaseTag) {
    return `release.releaseTag does not match ${expected.releaseTag}`;
  }
  if (manifest.provenance?.sourceCommitSha !== expected.commitSha) {
    return "provenance.sourceCommitSha does not match the commit this release binds";
  }
  const idFailures = signedIdFailures(manifest, expected);
  return idFailures.length === 0 ? undefined : idFailures.join("; ");
}

/**
 * The `expected` records for the non-manifest evidence assets (SHA256SUMS, SBOM, license notice,
 * signing summary, provenance statement, sidecar SBOM/license). These files are copied verbatim
 * from the assemble stage and are byte-reproducible, so the run's own bytes are what a released
 * digest must match. The manifest evidence (`*-portable-manifest.json`) is deliberately excluded —
 * it is verified by signature instead.
 *
 * Seams: `sha256File(path) → hex`, `statFile(path) → { size }`.
 */
export function nonManifestEvidenceExpected(assets, seams) {
  return assets.flatMap((asset) =>
    asset.evidenceFiles
      .filter((evidence) => evidence.relativePath !== "manifest/portable-manifest.json")
      .map((evidence) => ({
        assetName: evidence.assetName,
        expectedSha256: seams.sha256File(evidence.sourcePath),
        expectedSize: seams.statFile(evidence.sourcePath).size,
        firstClassArchive: false,
      })),
  );
}

/**
 * One binding record per portable target: which manifest asset must be verified, which commit its
 * `release.commitSha` and `provenance.sourceCommitSha` must equal, and which tag its
 * `release.releaseTag` must equal.
 */
export function manifestBindingsFromAssets(assets, head, releaseTag, snapshot) {
  const idOf = (name) => snapshot?.assets?.find((remote) => remote?.name === name)?.id;
  return assets.map((asset) => ({
    assetName: `${asset.platformTarget}-portable-manifest.json`,
    // ADR-0178 D10: files a release pull request built name its commit.
    commitSha: asset.builtCommitSha ?? head,
    releaseTag,
    ...(snapshot === undefined
      ? {}
      : {
          archiveAssetId: idOf(asset.archiveAssetName),
          expectsSetup: asset.setupAssetName !== undefined,
          releaseId: snapshot.id,
          setupAssetId: asset.setupAssetName === undefined ? undefined : idOf(asset.setupAssetName),
          target: asset.platformTarget,
        }),
  }));
}

// A rerun's signed manifests must name the very GitHub objects of the live release; ids that
// differ mean the manifests describe another release or asset set (PR #4464).
// A signed setup asset for a target without a live one is as foreign as a differing id.
function setupIdPairs(binding, expected) {
  return expected.expectsSetup === true || binding?.setupAsset !== undefined
    ? [["setup asset", binding?.setupAsset?.assetId, expected.setupAssetId]]
    : [];
}

function signedIdFailures(manifest, expected) {
  if (!("releaseId" in expected)) return [];
  const binding = manifest.releaseImpact?.reviewedBinding;
  const pairs = [
    ["release", manifest.release?.releaseId, expected.releaseId],
    ["release (reviewed binding)", binding?.releaseId, expected.releaseId],
    ["archive asset", manifest.artifact?.assetId, expected.archiveAssetId],
    ["archive asset (reviewed binding)", binding?.assetId, expected.archiveAssetId],
    ...setupIdPairs(binding, expected),
  ];
  return pairs
    .filter(([, signed, live]) => signed !== live || live === undefined)
    .map(
      ([what, signed, live]) =>
        `${expected.target}: signed ${what} id ${String(signed)} differs from the live GitHub id ${String(live)}`,
    );
}

/**
 * The failures for one GitHub release asset compared against the bytes this run built. Reports
 * missing asset, missing/invalid asset id, size mismatch, SHA-256 digest mismatch (a same-size
 * asset with different bytes must fail — this is what the release path relies on when no download
 * smoke runs afterwards, e.g. on the published-release rerun), and an unusable
 * `browser_download_url`.
 *
 * Seams: `isRecord(value)`, `validBrowserDownloadUrl(value)`.
 */
export function checkRemotePortableAsset(remote, expected, seams) {
  const failures = [];
  if (!seams.isRecord(remote)) {
    failures.push(`${expected.assetName} is missing from the GitHub Release.`);
    return failures;
  }
  if (!Number.isSafeInteger(remote.id) || remote.id <= 0) {
    failures.push(`${expected.assetName} must have a non-zero GitHub asset id.`);
  }
  if (remote.size !== expected.expectedSize) {
    failures.push(`${expected.assetName} size does not match the reviewed local asset.`);
  }
  const expectedDigest = `sha256:${expected.expectedSha256}`;
  if (typeof remote.digest !== "string" || remote.digest !== expectedDigest) {
    failures.push(
      `${expected.assetName} SHA-256 digest on GitHub does not match the reviewed local asset.`,
    );
  }
  if (!seams.validBrowserDownloadUrl(remote.browser_download_url)) {
    failures.push(`${expected.assetName} must expose an HTTPS browser_download_url.`);
  }
  return failures;
}
