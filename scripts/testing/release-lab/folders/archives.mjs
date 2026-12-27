import { Buffer } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { request as requestHttps } from "node:https";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL, URL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { isKeikoUiLaunchId } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { readOwnerPrivateFile } from "@oscharko-dev/keiko-security/owner-private-file";
import yauzl from "yauzl";
import { sha256, sha256FileChunked } from "../../../lib/digest.mjs";
import {
  FIRST_CLASS_ARCHIVE_NAME,
  FOLDER_PACKAGE_MAX_BYTES,
  folderPackageArchiveName,
  FOLDER_RELEASE_TARGETS,
} from "../../../lib/folder-package-release.mjs";
import { reserveLoopbackPort } from "../../../lib/smoke-browser-pairing.mjs";
import { extractZipArchiveEntries, readZipArchiveEntryNames } from "../../../lib/zip-archive.mjs";
import { STANDALONE_TARGETS, inspectPayload } from "../../../build-standalone-package.mjs";
import { importBuilt } from "../../coding-workbench-lab/lab-common.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import {
  check,
  failureCode,
  mustReject,
  parsePrivateLabConfig,
  withCaseCleanup,
} from "../desktop/proof.mjs";
import {
  copyVerifiedCapture,
  holdDiagnosticSecret,
  readJson,
} from "../qualification/installed.mjs";
import {
  appleBundlePosture,
  assertFolderEntries,
  assertLaunchIdentity,
  assertLauncherMode,
  assertNewLaunch,
  assertUnprovisionedFolder,
  inspectPortableRegistration,
  installedPortableModule,
  portableLayout,
  registryPath,
} from "./comparison.mjs";

const regularZipEntries = { requireRegularEntries: true };

function folderZipEntries(file) {
  const entries = readZipArchiveEntryNames(file, regularZipEntries);
  assertFolderEntries(entries);
  return entries;
}

function extractSnapshot(file, destination, entries = folderZipEntries(file)) {
  mkdirSync(destination, { mode: 0o700 });
  extractZipArchiveEntries(file, destination, regularZipEntries);
  return entries;
}

async function archiveExecuteBits(file, names) {
  const expected = new Set(names);
  const seen = new Map();
  const archive = await yauzl.openPromise(file, { strictFileNames: true, autoClose: false });
  try {
    for await (const entry of archive.eachEntry()) {
      const { fileName, externalFileAttributes } = entry;
      if (fileName.endsWith("/")) continue;
      check(expected.delete(fileName), "folder-mode-entries");
      seen.set(fileName, (externalFileAttributes >>> 16) & 0o111);
    }
    check(expected.size === 0, "folder-mode-entries");
    return seen;
  } finally {
    archive.close();
  }
}

async function withArchiveSnapshot(input, snapshot, code, operation) {
  const { file } = copyVerifiedCapture(input, snapshot, {
    maximum: FOLDER_PACKAGE_MAX_BYTES,
    code,
  });
  try {
    return await operation(file);
  } finally {
    rmSync(file, { force: true });
  }
}

function extract(directory, name, sha256, destination, macos) {
  return withArchiveSnapshot(
    { file: join(directory, name), sha256 },
    destination + ".zip",
    "folder-digest",
    async (file) => {
      const names = folderZipEntries(file);
      const modes = macos ? await archiveExecuteBits(file, names) : undefined;
      extractSnapshot(file, destination, names);
      return { names, modes };
    },
  );
}

export function records(root, names, prefix, modes) {
  const entries = new Map();
  for (const path of names) {
    if (!path.startsWith(prefix)) continue;
    const file = join(root, path);
    const stat = lstatSync(file);
    check(stat.isFile(), "folder-file");
    entries.set(path.slice(prefix.length), {
      digest: sha256FileChunked(file),
      executable: Boolean(stat.mode & 0o111),
      executeBits: modes?.get(path),
    });
  }
  return entries;
}

async function source(directory, target, subject, root) {
  const name = "keiko-" + target + ".zip";
  const sha256 = subject.source;
  const folder = join(root, "portable");
  const macos = STANDALONE_TARGETS[target].os === "macos";
  const { names, modes } = await extract(directory, name, sha256, folder, macos);
  const { packageVersion } = inspectPayload(folder, target);
  check(packageVersion === subject.version, "folder-version");
  return { folder, names, modes, name, sha256 };
}

async function companion(directory, target, form, subject, root, portable) {
  const name = folderPackageArchiveName(target, form);
  const folder = join(root, form);
  const npm = form === "npm";
  const layout = STANDALONE_TARGETS[target];
  const { names, modes } = await extract(
    directory,
    name,
    subject[form],
    folder,
    layout.os === "macos",
  );
  for (const wrapper of [layout.startName, layout.stopName]) {
    const path = "Keiko/" + wrapper;
    check(names.includes(path), "folder-launcher");
    if (modes) {
      const bits = modes.get(path);
      assertLauncherMode(bits);
      await mustReject("folder-launcher-mode", () => assertLauncherMode(bits & ~0o100));
    }
  }
  const manifest = readJson(
    join(folder, "Keiko", "system", npm ? "npm-package.json" : "standalone.json"),
  );
  check(
    manifest.kind === (npm ? "keiko-npm-package" : "keiko-standalone-package") &&
      manifest.schemaVersion === 1,
    "folder-form",
  );
  check(
    manifest.platformTarget === target && manifest.packageVersion === subject.version,
    "folder-target",
  );
  assertUnprovisionedFolder(names, manifest);
  check(
    manifest.sourceArchive.name === portable.name &&
      manifest.sourceArchive.sha256 === portable.sha256,
    "folder-source",
  );
  return { names, modes, folder, manifest };
}

export async function unpack(directory, root, form) {
  const subject = readJson(join(directory, "assets.json"));
  const { target, version } = subject;
  check(
    FOLDER_RELEASE_TARGETS.includes(target) && ["npm", "standalone"].includes(form),
    "folder-platform",
  );
  const portable = await source(directory, target, subject, root);
  const candidate = await companion(directory, target, form, subject, root, portable);
  const asset = {
    version,
    target,
    form,
    sourceSha256: subject.source,
    archiveSha256: subject[form],
  };
  return { portable, candidate, asset };
}

export function verifiedTarballs(registry, scratch) {
  mkdirSync(scratch, { mode: 0o700 });
  const verified = new Map();
  return (name) => {
    check(/^[0-9a-f]{128}\.tgz$/u.test(name), "folder-tarball-name");
    if (!verified.has(name)) {
      const input = { file: join(registry, name), sha512: name.slice(0, -4) };
      const options = { maximum: FOLDER_PACKAGE_MAX_BYTES, code: "folder-mirror-integrity" };
      verified.set(name, copyVerifiedCapture(input, join(scratch, name), options));
    }
    return verified.get(name);
  };
}

async function* tarballBody(file, corrupt) {
  yield* createReadStream(file);
  // Deliberately change the delivered bytes while leaving the trusted tarball intact.
  if (corrupt) yield Buffer.from([0]);
}

export async function lockedRegistry(tarball, routes, corruptPath) {
  const requests = new Map();
  const failures = [];
  const server = createServer((request, response) => {
    async function send() {
      check(request.method === "GET" && request.url?.startsWith("/"), "folder-mirror-request");
      const path = registryPath(request.url);
      const name = routes.get(path);
      check(name, "folder-mirror-unlocked-request");
      requests.set(path, (requests.get(path) ?? 0) + 1);
      const { file, size } = tarball(name);
      const corrupt = path === corruptPath;
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": size + Number(corrupt),
      });
      await pipeline(Readable.from(tarballBody(file, corrupt)), response);
    }
    void send().catch((error) => {
      failures.push(failureCode(error));
      if (!response.headersSent) response.writeHead(404).end();
      else response.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    port,
    requests,
    failures,
    async stop() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function archiveMemberSha256(file, member) {
  const child = spawn("/usr/bin/tar", ["-xOf", file, member], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const done = once(child, "close");
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      check(bytes <= FOLDER_PACKAGE_MAX_BYTES, "folder-runtime-member-size");
      hash.update(chunk);
    }
    const [exit] = await done;
    check(exit === 0 && bytes > 0, "folder-runtime-member");
    return hash.digest("hex");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  }
}

const githubRelease = "https://api.github.com/repos/oscharko-dev/keiko/releases";
const maximumManifestBytes = 1_048_576;

function portableEvidenceFile(directory, name, maximum) {
  const file = join(directory, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  check(stat?.isFile() && stat.size > 0 && stat.size <= maximum, "portable-evidence-file");
  return { name, file, size: stat.size };
}

export function portableArchiveEvidence(directory, target, snapshot) {
  check(["macos-arm64", "macos-x64"].includes(target), "portable-evidence-target");
  const input = portableEvidenceFile(directory, "assets.json", 4096);
  const { version, source: sha256, target: capturedTarget } = readJson(input.file);
  check(
    capturedTarget === target && /^\d+\.\d+\.\d+$/u.test(version) && /^[a-f0-9]{64}$/u.test(sha256),
    "portable-evidence-identity",
  );
  const archive = portableEvidenceFile(directory, `keiko-${target}.zip`, FOLDER_PACKAGE_MAX_BYTES);
  const copy = copyVerifiedCapture({ ...archive, sha256 }, snapshot, {
    maximum: FOLDER_PACKAGE_MAX_BYTES,
    code: "portable-archive-digest",
  });
  return { ...archive, ...copy, originalFile: archive.file, directory, sha256, target, version };
}

export function extractPortableEvidence(archive, root) {
  extractSnapshot(archive.file, root);
  check(
    inspectPayload(root, archive.target).packageVersion === archive.version,
    "portable-evidence-version",
  );
  return join(root, "Keiko", "Keiko.app");
}

export function readPortableManifest(archive) {
  const input = portableEvidenceFile(
    archive.directory,
    `${archive.target}-portable-manifest.json`,
    maximumManifestBytes,
  );
  const text = readFileSync(input.file, "utf8");
  return {
    ...input,
    text,
    data: JSON.parse(text),
    sha256: createHash("sha256").update(text).digest("hex"),
  };
}

export function requireManifestIdentity(archive, { data }) {
  const { artifact, product, release } = data;
  check(
    product?.packageName === "@oscharko-dev/keiko" &&
      product.packageVersion === archive.version &&
      release?.releaseTag === `v${archive.version}` &&
      release.stable === true,
    "portable-manifest-version",
  );
  check(
    artifact?.assetName === archive.name &&
      artifact.platformTarget === archive.target &&
      artifact.sha256 === archive.sha256 &&
      artifact.sizeBytes === archive.size,
    "portable-manifest-archive",
  );
}

function exactReleaseAsset(release, entry, version) {
  const assets = release.assets.filter((asset) => asset.name === entry.name);
  check(assets.length === 1 && assets[0].size === entry.size, "portable-release-asset");
  const url = new URL(assets[0].browser_download_url);
  const path = `/oscharko-dev/keiko/releases/download/v${version}/${entry.name}`;
  check(
    url.protocol === "https:" &&
      url.host === "github.com" &&
      url.pathname.toLowerCase() === path.toLowerCase() &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password,
    "portable-release-destination",
  );
  return { url: url.href, id: assets[0].id };
}

// GitHub latest and release-by-ID agreed on each immutable release and asset matrix.
const standaloneReleases = [
  {
    id: 490207902,
    tag: "v1.7.0",
    version: "1.7.0",
    commit: "a45e891f50028f0abb61d29681695532c25eec42",
    matrixSha256: "bdb9024cdf9920b087a21c5f173b6a100f089747ff51a1533489e0a77093cda9",
  },
  {
    id: 490479042,
    tag: "v1.7.1",
    version: "1.7.1",
    commit: "08396691154c2b1dd99f048757dc9679f5ed4e86",
    matrixSha256: "c8af78f2d14a0aa5391ec39e1e27055bd0cdf065e0ff5456a2eaedd374a9e4c7",
  },
];

const linuxArchive = /(?:^|[-_.])linux(?=[-_.]|$).*\.(?:zip|tgz|tar(?:\.[a-z\d]+)?|7z)$/iu;
const standaloneArchive = /\.standalone(?:-team)?\.zip$/iu;

function portableArchiveName(target) {
  return `keiko-${target}.zip`;
}

function standaloneReleaseFor(release) {
  const expected = standaloneReleases.find(({ id }) => id === release?.id);
  check(expected, "standalone-release-identity");
  return expected;
}

function requireStandaloneReleaseIdentity(release, expected) {
  check(
    release?.id === expected.id &&
      release.tag_name === expected.tag &&
      release.target_commitish === expected.commit &&
      typeof release.url === "string" &&
      release.url.toLowerCase() === githubRelease + "/" + expected.id,
    "standalone-release-identity",
  );
  check(
    release.immutable === true &&
      release.draft === false &&
      release.prerelease === false &&
      Number.isFinite(Date.parse(release.published_at)) &&
      Array.isArray(release.assets),
    "standalone-release-stability",
  );
}

function requirePublishedArchiveNames(assets, byName) {
  check(byName.size === assets.length, "standalone-release-inventory");
  check(!assets.some(({ name }) => linuxArchive.test(name)), "standalone-release-linux-archive");
  const portable = FOLDER_RELEASE_TARGETS.map(portableArchiveName);
  const companion = FOLDER_RELEASE_TARGETS.map((target) =>
    folderPackageArchiveName(target, "standalone"),
  );
  for (const [pattern, names, error] of [
    [FIRST_CLASS_ARCHIVE_NAME, portable, "standalone-release-portable-set"],
    [standaloneArchive, companion, "standalone-release-companion-set"],
  ]) {
    check(
      names.every((name) => byName.has(name)) &&
        assets.filter(({ name }) => pattern.test(name)).length === names.length,
      error,
    );
  }
}

function publishedAssetIdentity(release, asset, version) {
  check(
    asset?.state === "uploaded" &&
      Number.isSafeInteger(asset.id) &&
      asset.id > 0 &&
      Number.isSafeInteger(asset.size) &&
      asset.size > 0 &&
      asset.size <= FOLDER_PACKAGE_MAX_BYTES &&
      /^sha256:[a-f0-9]{64}$/u.test(asset.digest),
    "standalone-release-archive-identity",
  );
  exactReleaseAsset(release, asset, version);
  return { id: asset.id, size: asset.size, sha256: asset.digest.slice(7) };
}

function publishedArchiveMatrix(release, expected) {
  requireStandaloneReleaseIdentity(release, expected);
  check(
    release.assets.every((asset) => typeof asset?.name === "string"),
    "standalone-release-inventory",
  );
  const byName = new Map(release.assets.map((asset) => [asset.name, asset]));
  requirePublishedArchiveNames(release.assets, byName);
  const pairs = FOLDER_RELEASE_TARGETS.map((target) => ({
    target,
    portable: publishedAssetIdentity(
      release,
      byName.get(portableArchiveName(target)),
      expected.version,
    ),
    standalone: publishedAssetIdentity(
      release,
      byName.get(folderPackageArchiveName(target, "standalone")),
      expected.version,
    ),
  }));
  check(sha256(JSON.stringify(pairs)) === expected.matrixSha256, "standalone-release-matrix");
  return pairs;
}

function extractPublishedEntries(file, extracted, entries) {
  const names = new Set(folderZipEntries(file));
  check(
    entries.every((entry) => names.has(entry)),
    "standalone-release-archive-layout",
  );
  extractZipArchiveEntries(file, extracted, {
    ...regularZipEntries,
    include: (entry) => entries.includes(entry),
  });
  const text = entries.map((entry) =>
    readFileSync(portableEvidenceFile(extracted, entry, maximumManifestBytes).file, "utf8"),
  );
  return { names, text };
}

function selectedPublishedEntries(directory, extracted, name, asset, entries) {
  mkdirSync(dirname(extracted), { mode: 0o700, recursive: true });
  return withArchiveSnapshot(
    { file: join(directory, name), size: asset.size, sha256: asset.sha256 },
    extracted + ".zip",
    "standalone-release-archive-bytes",
    (file) => extractPublishedEntries(file, extracted, entries),
  );
}

function assertPublishedCompanion(pair, manifest, version) {
  check(
    manifest?.schemaVersion === 1 &&
      manifest.kind === "keiko-standalone-package" &&
      manifest.platformTarget === pair.target &&
      manifest.packageVersion === version &&
      manifest.provisionedConfig === false &&
      manifest.sourceArchive?.name === portableArchiveName(pair.target) &&
      manifest.sourceArchive.sha256 === pair.portable.sha256,
    "standalone-release-companion-binding",
  );
}

function requirePublishedPortablePayload(pair, source, companion, version) {
  const [identity] = source.text;
  const seen = JSON.parse(identity);
  check(
    seen?.packageName === "@oscharko-dev/keiko" &&
      seen.packageVersion === version &&
      seen.platformTarget === pair.target &&
      companion.text[1] === identity,
    "standalone-release-portable-binding",
  );
  const layout = STANDALONE_TARGETS[pair.target];
  const paths = [layout.node, [...layout.resources, "app", "dist", "cli", "index.js"]];
  check(
    paths.every((parts) => {
      const path = parts.join("/");
      return source.names.has(path) && companion.names.has(`Keiko/system/${path}`);
    }) &&
      companion.names.has(`Keiko/${layout.startName}`) &&
      companion.names.has(`Keiko/${layout.stopName}`),
    "standalone-release-archive-layout",
  );
}

async function verifyPublishedPair(directory, root, pair, version) {
  const { target } = pair;
  const layout = STANDALONE_TARGETS[target];
  const identity = [...layout.resources, ".portable", "setup-manifest.json"].join("/");
  const source = await selectedPublishedEntries(
    directory,
    join(root, target, "portable"),
    portableArchiveName(target),
    pair.portable,
    [identity],
  );
  const companion = await selectedPublishedEntries(
    directory,
    join(root, target, "standalone"),
    folderPackageArchiveName(target, "standalone"),
    pair.standalone,
    ["Keiko/system/standalone.json", `Keiko/system/${identity}`],
  );
  const manifest = JSON.parse(companion.text[0]);
  assertPublishedCompanion(pair, manifest, version);
  assertUnprovisionedFolder(companion.names, manifest);
  requirePublishedPortablePayload(pair, source, companion, version);
  return manifest;
}

function publishedStandaloneMetadata(directory, name) {
  const file = portableEvidenceFile(directory, name, 256000);
  const bytes = readFileSync(file.file);
  return { value: JSON.parse(bytes.toString("utf8")), sha256: sha256(bytes) };
}

export async function verifyPublishedPairs(directory, root, pairs, version) {
  check(pairs.length > 0, "standalone-release-matrix");
  const manifests = [];
  for (const pair of pairs)
    manifests.push(await verifyPublishedPair(directory, root, pair, version));
  return manifests;
}

export async function rejectBrokenStandalonePublication(directory, root, release, pairs, manifest) {
  const expected = standaloneReleaseFor(release);
  const different = standaloneReleases.find(({ id }) => id !== expected.id);
  check(different, "standalone-release-control");
  await mustReject("standalone-release-identity", () =>
    publishedArchiveMatrix({ ...release, id: different.id }, expected),
  );
  const [pair] = pairs;
  const name = folderPackageArchiveName(pair.target, "standalone");
  await mustReject("standalone-release-companion-set", () =>
    publishedArchiveMatrix(
      { ...release, assets: release.assets.filter((asset) => asset.name !== name) },
      expected,
    ),
  );
  await mustReject("standalone-release-linux-archive", () =>
    publishedArchiveMatrix(
      { ...release, assets: [...release.assets, { name: "keiko-linux-x64.zip" }] },
      expected,
    ),
  );
  await mustReject("standalone-release-companion-binding", () =>
    assertPublishedCompanion(
      pair,
      { ...manifest, packageVersion: different.version },
      expected.version,
    ),
  );
  const { sha256: actual, size } = pair.standalone;
  const sha256 = (actual[0] === "0" ? "1" : "0") + actual.slice(1);
  await mustReject("standalone-release-archive-bytes", () =>
    selectedPublishedEntries(directory, join(root, "bad-companion"), name, { size, sha256 }, [
      "Keiko/system/standalone.json",
    ]),
  );
}

export async function publishedStandalone({ evidence, root }) {
  check(
    typeof evidence === "string" && lstatSync(evidence, { throwIfNoEntry: false })?.isDirectory(),
    "standalone-release-capture-missing",
  );
  const latest = publishedStandaloneMetadata(evidence, "latest.json");
  const pinned = publishedStandaloneMetadata(evidence, "release.json");
  const subject = standaloneReleaseFor(pinned.value);
  const pairs = publishedArchiveMatrix(pinned.value, subject);
  check(
    isDeepStrictEqual(publishedArchiveMatrix(latest.value, subject), pairs),
    "standalone-release-matrix",
  );
  const manifests = await verifyPublishedPairs(evidence, root, pairs, subject.version);
  await rejectBrokenStandalonePublication(evidence, root, pinned.value, pairs, manifests[0]);
  return {
    status: "passed",
    negativeControl: "passed",
    publishedStandalone: {
      ...subject,
      latestMetadataSha256: latest.sha256,
      pinnedMetadataSha256: pinned.sha256,
      pairs,
    },
  };
}

function changedManifest({ text, data }) {
  const digest = data.artifact.sha256;
  const first = digest[0] === "0" ? "1" : "0";
  const changed = first + digest.slice(1);
  const edited = text.replaceAll(JSON.stringify(digest), JSON.stringify(changed));
  const current = JSON.parse(edited);
  check(
    current.artifact.sha256 === changed &&
      current.releaseTrust.signature === data.releaseTrust.signature &&
      Buffer.byteLength(edited) === Buffer.byteLength(text),
    "portable-manifest-control-input",
  );
  return edited;
}

async function* archiveResponse(file, damaged) {
  let first = true;
  for await (const chunk of createReadStream(file)) {
    if (first && damaged) chunk[0] ^= 1;
    first = false;
    yield chunk;
  }
}

function releaseResponse(body, size, type) {
  return new globalThis.Response(body, {
    headers: { "content-length": String(size), "content-type": type },
  });
}

function portableResponseMetadata(archive) {
  const metadata = portableEvidenceFile(archive.directory, "release.json", 256_000);
  const checksum = portableEvidenceFile(
    archive.directory,
    `${archive.target}-SHA256SUMS.txt`,
    32768,
  );
  return {
    metadata: { ...metadata, text: readFileSync(metadata.file, "utf8") },
    checksum: { ...checksum, text: readFileSync(checksum.file, "utf8") },
  };
}

/** Replay only the captured official release resources at the production fetch port. */
export function capturedPortableRelease(
  archive,
  manifest,
  { metadata, checksum } = portableResponseMetadata(archive),
) {
  requireManifestIdentity(archive, manifest);
  const release = JSON.parse(metadata.text);
  check(
    release.id === manifest.data.release.releaseId &&
      release.tag_name === `v${archive.version}` &&
      release.draft === false &&
      release.prerelease === false &&
      Array.isArray(release.assets),
    "portable-release-identity",
  );
  const archiveAsset = exactReleaseAsset(release, archive, archive.version);
  check(archiveAsset.id === manifest.data.artifact.assetId, "portable-release-archive-id");
  const manifestAsset = exactReleaseAsset(release, manifest, archive.version);
  const checksumAsset = exactReleaseAsset(release, checksum, archive.version);
  const requests = new Map();
  const fetch = (arm) => async (input, options) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    check((options?.method ?? "GET") === "GET", "portable-replay-request");
    requests.set(url, (requests.get(url) ?? 0) + 1);
    if (url === githubRelease + "/latest" || url === githubRelease + "/" + release.id)
      return releaseResponse(metadata.text, metadata.size, "application/json");
    if (url === manifestAsset.url)
      return releaseResponse(
        arm === "metadata-edited" ? changedManifest(manifest) : manifest.text,
        manifest.size,
        "application/json",
      );
    if (url === checksumAsset.url)
      return releaseResponse(checksum.text, checksum.size, "text/plain");
    check(url === archiveAsset.url, "portable-replay-request");
    const body = Readable.toWeb(
      Readable.from(archiveResponse(archive.file, arm === "archive-edited")),
    );
    return releaseResponse(body, archive.size, "application/octet-stream");
  };
  return { fetch, archiveReads: () => requests.get(archiveAsset.url) ?? 0 };
}

export async function verifyPortableReleaseInput(archive, manifest, layout) {
  requireManifestIdentity(archive, manifest);
  const trust = layout
    ? await installedPortableModule(layout, "keiko-security", "portable-release-trust")
    : await import("@oscharko-dev/keiko-security/portable-release-trust");
  const options = { now: new Date(), trustedKeys: trust.KEIKO_PORTABLE_RELEASE_TRUSTED_KEYS };
  const admitted = trust.verifyPortableReleaseTrust(manifest.data, options);
  check(admitted.ok, "portable-release-trust");
  const refused = trust.verifyPortableReleaseTrust(JSON.parse(changedManifest(manifest)), options);
  check(!refused.ok && refused.reason === "signature-invalid", "portable-release-trust-control");
  return admitted.metadataVersion;
}

function assertUnsignedRelease({ data }) {
  check(
    data.security?.signatureVerified === false &&
      data.security.notarizationVerified === false &&
      data.updateEligibility?.requiredPredicates?.platformSignatureLocallyVerified === false &&
      data.updateEligibility?.requiredPredicates?.releaseTrustRequired === true,
    "portable-unsigned-release-evidence",
  );
}

export async function checkMetadataControl({
  preflight,
  newAuthority,
  replay,
  candidate,
  registration,
}) {
  const authority = newAuthority();
  const report = await preflight(
    { env: process.env, gatewayReadinessFetch: replay.fetch("metadata-edited") },
    { candidateAuthority: authority },
    randomUUID(),
  );
  check(
    report.currentVersion === registration.version &&
      report.targetVersion === candidate.version &&
      report.updateAvailable === true &&
      !report.oneClickEligible &&
      report.candidate === undefined &&
      report.portableAsset?.status === "malformed" &&
      report.blockers?.some(({ code }) => code === "portable-signing-unverified") &&
      replay.archiveReads() === 0,
    "portable-preflight-metadata-control",
  );
}

async function stageInput({ preflight, newAuthority, replay, candidate, registration }) {
  const authority = newAuthority();
  const deps = { env: process.env, gatewayReadinessFetch: replay.fetch("authentic") };
  const correlationId = randomUUID();
  const report = await preflight(deps, { candidateAuthority: authority }, correlationId);
  check(
    report.oneClickEligible &&
      report.updateAvailable === true &&
      report.targetVersion === candidate.version &&
      report.currentVersion === registration.version &&
      report.candidate &&
      report.portableAsset?.status === "eligible" &&
      report.portableAsset.asset?.sha256 === candidate.sha256,
    "portable-preflight-admission",
  );
  const fresh = await preflight(deps, {}, correlationId);
  const claim = { ...report.candidate, requestId: correlationId };
  const accepted = authority.consume(claim, registration.version, registration.mode, fresh);
  check(accepted.ok, "portable-candidate-admission");
  const repeat = authority.consume(claim, registration.version, registration.mode, fresh);
  check(!repeat.ok && repeat.reason === "replayed", "portable-candidate-replay-control");
  return {
    candidate: accepted.snapshot,
    sessionId: randomUUID(),
    correlationId,
    targetVersion: candidate.version,
    installMode: accepted.installMode,
    runtimeFacts: registration.facts,
  };
}

async function rejectedArchive(context, stage, layout) {
  const input = await stageInput(context);
  const base = join(dirname(layout.bundle), ".keiko-portable-updates");
  const before = readdirSync(base).sort();
  try {
    await stage({ env: process.env, fetchImpl: context.replay.fetch("archive-edited") }).stage(
      input,
    );
  } catch (error) {
    check(
      error.name === "PortableUpdateStagingError" &&
        error.reason === "portable-verification-failed" &&
        error.message === "portable archive hash mismatch" &&
        isDeepStrictEqual(readdirSync(base).sort(), before),
      "portable-stage-archive-control",
    );
    return;
  }
  check(false, "portable-stage-archive-control");
}

function insidePortableScope(parent, path) {
  const inside = relative(parent, path);
  return inside !== "" && inside !== ".." && !inside.startsWith(".." + sep) && !isAbsolute(inside);
}

async function stagedCustody(layout, currentVersion, input, staged) {
  const { activationIdFor, resolvePortableHandoffLayouts, PortableUpdateActivationError } =
    await installedPortableModule(layout, "keiko-server", "update-portable-activation-files");
  const activation = { ...input, stage: staged };
  const resolve = (value) =>
    resolvePortableHandoffLayouts({
      activation: value,
      activationId: activationIdFor(value),
      currentVersion,
    });
  const { paths } = resolve(activation);
  check(
    paths.managedRoot === layout.bundle &&
      insidePortableScope(dirname(layout.bundle), paths.stageRoot) &&
      insidePortableScope(paths.stageRoot, paths.candidateRoot) &&
      paths.candidateRoot !== paths.managedRoot,
    "portable-stage-custody",
  );
  const alias = randomUUID();
  symlinkSync(paths.stageRoot, join(dirname(paths.stageRoot), alias), "dir");
  try {
    resolve({ ...activation, stage: { ...staged, stageId: alias } });
  } catch (error) {
    check(
      error instanceof PortableUpdateActivationError &&
        error.reason === "portable-activation-failed" &&
        error.message === "portable activation path is unsafe",
      "portable-stage-link-control",
    );
    const posture = appleBundlePosture(paths.candidateRoot);
    check(posture === "unsigned" || posture === "ad-hoc", "portable-unsigned-platform-evidence");
    return posture;
  }
  check(false, "portable-stage-link-control");
}

export async function inspectUnsignedStage(layout, candidate, registration) {
  const manifest = readPortableManifest(candidate);
  assertUnsignedRelease(manifest);
  const metadataVersion = await verifyPortableReleaseInput(candidate, manifest, layout);
  const [
    { runUpdatePreflight: preflight },
    { createUpdateCandidateAuthority: newAuthority },
    { createPortableUpdateStager: stage },
  ] = await Promise.all([
    installedPortableModule(layout, "keiko-server", "update-preflight"),
    installedPortableModule(layout, "keiko-server", "update-candidate-authority"),
    installedPortableModule(layout, "keiko-server", "update-portable-staging"),
  ]);
  const replay = capturedPortableRelease(candidate, manifest);
  const context = { preflight, newAuthority, replay, candidate, registration };
  await checkMetadataControl(context);
  const input = await stageInput(context);
  const result = await stage({ env: process.env, fetchImpl: replay.fetch("authentic") }).stage(
    input,
  );
  check(
    result.status === "staged" &&
      result.target === candidate.target &&
      result.packageVersion === candidate.version &&
      result.sha256 === candidate.sha256 &&
      result.manifestSha256 === manifest.sha256,
    "portable-stage-provenance",
  );
  const appleSignature = await stagedCustody(layout, registration.version, input, result);
  await rejectedArchive(context, stage, layout);
  check(replay.archiveReads() === 2, "portable-replay-archive-count");
  return {
    staged: true,
    transport: "captured-release-assets",
    metadataVersion,
    appleSignature,
    candidateSha256: result.sha256,
    candidateManifestSha256: result.manifestSha256,
  };
}

export async function installedPortableQualification(input) {
  const { bundle, expected, scratch, current, candidate } = input;
  const layout = portableLayout(bundle);
  check(realpathSync(process.execPath) === layout.node, "portable-qualification-binary");
  const manifest = readPortableManifest(current);
  const metadataVersion = await verifyPortableReleaseInput(current, manifest, layout);
  const registration = await inspectPortableRegistration({
    layout,
    scratch,
    expected,
    target: current.target,
    version: current.version,
  });
  const observed = {
    metadataVersion,
    currentManifestSha256: manifest.sha256,
    appleSignature: registration.appleSignature,
    nativeCopies: registration.nativeCopies,
  };
  if (!candidate) return observed;
  const stage = await inspectUnsignedStage(layout, candidate, {
    ...registration,
    version: current.version,
  });
  return { ...observed, unsigned: stage };
}

const nativePortableRelease = standaloneReleases[1];
const nativePortableCurrent = standaloneReleases[0].version;
const nativePortableTarget = "macos-arm64";
const portableSystemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const nativeUpdatePollMs = 25 * 60_000;
const nativeUiStartMs = 15 * 60_000;
const nativeUiStopMs = 2 * 60_000;
const nativeQueryMs = 5000;
const portableExec = promisify(execFile);
const sessionUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const portableStagePrefix = ".keiko-portable-updates";

function portableActivationFor(sessionId, candidate) {
  const stageId = sha256(`${sessionId}:${candidate.version}:${candidate.sha256}`).slice(0, 32);
  return {
    stageId,
    activationId: sha256(`${sessionId}:${stageId}:${candidate.sha256}`).slice(0, 32),
  };
}

function requireLivePortableAsset(release, entry, captured) {
  const { id } = exactReleaseAsset(release, entry, nativePortableRelease.version);
  const live = release.assets.find((asset) => asset.id === id);
  const pinned = captured.assets.find((asset) => asset.id === id);
  check(
    live?.name === entry.name &&
      live.digest === `sha256:${entry.sha256}` &&
      pinned?.digest === live.digest &&
      pinned.browser_download_url === live.browser_download_url,
    "portable-native-live-asset",
  );
  return id;
}

async function livePortableMetadata() {
  const reply = await new Promise((resolve, reject) => {
    const request = requestHttps(
      githubRelease + "/latest",
      {
        agent: false,
        headers: {
          Accept: "application/vnd.github+json",
          "Cache-Control": "no-cache",
          "User-Agent": "Keiko-release-lab",
        },
        signal: globalThis.AbortSignal.timeout(nativeQueryMs),
      },
      resolve,
    );
    request.once("error", () => reject(new Error("portable-native-latest-transport")));
    request.end();
  });
  try {
    check(reply.statusCode === 200, "portable-native-latest");
    const chunks = [];
    let bytes = 0;
    for await (const chunk of reply) {
      bytes += chunk.length;
      check(bytes <= 256_000, "portable-native-latest-size");
      chunks.push(chunk);
    }
    return parsePrivateLabConfig(
      Buffer.concat(chunks).toString("utf8"),
      "portable-native-latest-json",
    );
  } finally {
    reply.destroy();
  }
}

/** Recheck the live selector and the three exact official artifacts before granting a UI click. */
export async function assertLivePortableRelease(candidate, manifest, checksum) {
  const { metadata } = portableResponseMetadata(candidate);
  const captured = JSON.parse(metadata.text);
  requireStandaloneReleaseIdentity(captured, nativePortableRelease);
  const release = await livePortableMetadata();
  requireStandaloneReleaseIdentity(release, nativePortableRelease);
  const archiveId = requireLivePortableAsset(release, candidate, captured);
  const manifestId = requireLivePortableAsset(release, manifest, captured);
  requireLivePortableAsset(release, checksum, captured);
  check(archiveId === manifest.data.artifact.assetId, "portable-native-archive-id");
  return { releaseId: release.id, archiveId, manifestId };
}

async function nativePortableInputs(evidence, root) {
  check(typeof evidence === "string" && isAbsolute(evidence), "portable-native-capture");
  const lane = join(realpathSync(evidence), "LAB-0154");
  const current = portableArchiveEvidence(
    join(lane, "current"),
    nativePortableTarget,
    join(root, "handoff-old.zip"),
  );
  const candidate = portableArchiveEvidence(
    join(lane, "candidate"),
    nativePortableTarget,
    join(root, "handoff-next.zip"),
  );
  check(
    current.version === nativePortableCurrent &&
      candidate.version === nativePortableRelease.version,
    "portable-native-version-pair",
  );
  const oldManifest = readPortableManifest(current);
  const manifest = readPortableManifest(candidate);
  assertUnsignedRelease(oldManifest);
  assertUnsignedRelease(manifest);
  await verifyPortableReleaseInput(current, oldManifest);
  await verifyPortableReleaseInput(candidate, manifest);
  const { checksum } = portableResponseMetadata(candidate);
  const pinned = await assertLivePortableRelease(candidate, manifest, {
    ...checksum,
    sha256: sha256(checksum.text),
  });
  const old = portableLayout(extractPortableEvidence(current, join(root, "handoff-old")));
  const next = portableLayout(extractPortableEvidence(candidate, join(root, "handoff-next")));
  return {
    current,
    candidate,
    manifest,
    checksum: { ...checksum, sha256: sha256(checksum.text) },
    pinned,
    old,
    next,
  };
}

// Generated in the owner-only HOME. The actual BFF produces an owner-private one-shot page.
// The observer records only its basename and answers via a harmless local executable.
function observeNativeUpdateOpener(fixture, child, fs, fromFileUrl, privateDirectory) {
  const original = child.execFile;
  child.execFile = function (command, ...parameters) {
    if (command !== "open" && command !== "/usr/bin/open")
      return Reflect.apply(original, this, [command, ...parameters]);
    const [args, options, callback] = parameters;
    const observed = currentOpenerPage(
      command,
      args,
      options,
      fixture,
      fs,
      fromFileUrl,
      privateDirectory,
    );
    if (observed) {
      fs.writeFileSync(fixture.opener, JSON.stringify({ page: observed, pid: process.pid }), {
        flag: "wx",
        mode: 0o600,
      });
    }
    return original(observed ? "/usr/bin/true" : "/usr/bin/false", [], { env: {} }, callback);
  };
  // An alternate opener method also stays local. A product change to that method fails the witness.
  const originalSpawn = child.spawn;
  child.spawn = function (command, ...args) {
    if (["open", "/usr/bin/open"].includes(command))
      return originalSpawn("/usr/bin/false", [], { env: {}, stdio: "ignore" });
    return Reflect.apply(originalSpawn, this, [command, ...args]);
  };
}

function exactNativeOpener(command, args, options, home) {
  return (
    command === "/usr/bin/open" &&
    Array.isArray(args) &&
    args.length === 3 &&
    args[0] === "-b" &&
    args[1] === "com.google.Chrome" &&
    options?.shell === false &&
    options.env?.HOME === home
  );
}

function currentOpenerPath(raw, fromFileUrl) {
  const url = new URL(raw);
  return url.protocol === "file:" && !url.host && !url.search && !url.hash ? fromFileUrl(url) : "";
}

function currentOpenerPage(command, args, options, fixture, fs, fromFileUrl, privateDirectory) {
  if (!exactNativeOpener(command, args, options, fixture.home)) return undefined;
  const path = currentOpenerPath(args[2], fromFileUrl);
  const prefix = fixture.handoffPages + "/";
  const name = path.slice(prefix.length);
  if (!path.startsWith(prefix) || !/^handoff-[a-f0-9]{32}\.html$/u.test(name)) return undefined;
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  return privateDirectory(fixture.handoffPages) &&
    stat?.isFile() &&
    stat.uid === process.getuid() &&
    stat.nlink === 1 &&
    (stat.mode & 0o777) === 0o600
    ? name
    : undefined;
}

function occupyNativeUpdateBackup(fixture, fs, privateDirectory) {
  const original = fs.mkdtempSync;
  const prefix = fixture.appParent + "/" + fixture.stagePrefix + "/";
  fs.mkdtempSync = function (reservation, ...args) {
    const created = Reflect.apply(original, this, [reservation, ...args]);
    if (typeof reservation !== "string" || !reservation.startsWith(prefix)) return created;
    const suffix = reservation.slice(prefix.length);
    if (!suffix.endsWith(".download-")) return created;
    const sessionId = suffix.slice(0, -".download-".length);
    if (!fixture.sessionPattern.test(sessionId) || !privateDirectory(fixture.appParent))
      throw new Error("portable-native-collision-boundary");
    const { activationId } = portableActivationFor(sessionId, fixture.candidate);
    fs.mkdirSync(fixture.appParent + "/.keiko-previous-" + activationId, { mode: 0o700 });
    fs.writeFileSync(fixture.collision, JSON.stringify({ activationId }), {
      flag: "wx",
      mode: 0o600,
    });
    return created;
  };
}

function nativeUpdatePreload(fixture, candidate, collision) {
  const projection = {
    home: fixture.home,
    handoffPages: join(fixture.state, "ui", "browser-handoff"),
    appParent: dirname(fixture.layout.bundle),
    stagePrefix: portableStagePrefix,
    opener: fixture.opener,
    collision: fixture.collision,
    candidate: { version: candidate.version, sha256: candidate.sha256 },
  };
  return [
    'import child from "node:child_process";',
    'import fs from "node:fs";',
    'import { createHash } from "node:crypto";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { fileURLToPath } from "node:url";',
    'const sha256 = (text) => createHash("sha256").update(text).digest("hex");',
    "const fixture = " + JSON.stringify(projection) + ";",
    "fixture.sessionPattern = " + sessionUuid + ";",
    "const privateDirectory = (path) => {",
    "  const stat = fs.lstatSync(path, { throwIfNoEntry: false });",
    "  return stat?.isDirectory() && stat.uid === process.getuid() &&",
    "    (stat.mode & 0o777) === 0o700 && fs.realpathSync(path) === path;",
    "};",
    ...[
      portableActivationFor,
      exactNativeOpener,
      currentOpenerPath,
      currentOpenerPage,
      observeNativeUpdateOpener,
      occupyNativeUpdateBackup,
    ].map(String),
    'if (process.argv[2] === "ui") {',
    "  observeNativeUpdateOpener(fixture, child, fs, fileURLToPath, privateDirectory);",
    collision && "  occupyNativeUpdateBackup(fixture, fs, privateDirectory);",
    "  syncBuiltinESMExports();",
    "}",
  ]
    .filter(Boolean)
    .join("\n");
}

async function nativeCommand(command, args, options, timeout = nativeQueryMs) {
  try {
    const result = await portableExec(command, args, {
      ...options,
      encoding: "utf8",
      timeout,
      maxBuffer: 128_000,
      killSignal: "SIGKILL",
    });
    return { status: 0, stdout: result.stdout };
  } catch (error) {
    const status = Number.isSafeInteger(error?.code) ? error.code : null;
    return { status, stderr: typeof error?.stderr === "string" ? error.stderr : "" };
  }
}

function nativePortableCommand(fixture, layout, args, timeout) {
  return nativeCommand(
    layout.node,
    [layout.cli, ...args],
    { cwd: fixture.project, env: fixture.env },
    timeout,
  );
}

async function offlineMetadataSink() {
  const listener = createServer((_request, reply) => reply.writeHead(503).end());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  return {
    origin: `http://127.0.0.1:${listener.address().port}`,
    close: () =>
      new Promise((resolve, reject) => {
        listener.close((error) =>
          error ? reject(new Error("portable-native-fixture-close")) : resolve(),
        );
        listener.closeAllConnections();
      }),
  };
}

function writePortableMetadataConfig(config, origin) {
  writeFileSync(
    config,
    JSON.stringify({
      providers: [
        {
          modelId: "portable-lab-placeholder",
          baseUrl: origin + "/v1",
          apiKey: "unused-portable-lab-fixture",
        },
      ],
    }),
    { flag: "wx", mode: 0o600 },
  );
}

async function nativePortableFixture(home, candidate, collision, sink) {
  const project = join(home, "project");
  const appParent = join(home, "install");
  const state = join(home, "state");
  const tmp = join(home, "temp");
  for (const path of [project, appParent, state, tmp]) mkdirSync(path, { mode: 0o700 });
  const fixture = {
    home,
    project,
    state,
    tmp,
    layout: portableLayout(join(appParent, "Keiko.app")),
    port: await reserveLoopbackPort(),
    opener: join(home, "opener.json"),
    collision: join(home, "collision.json"),
    jobs: new Map(),
    startAttempted: false,
    activationRequested: false,
    updateSettled: false,
  };
  const config = join(home, "config.json");
  const preload = join(home, "observer.mjs");
  writePortableMetadataConfig(config, sink.origin);
  writeFileSync(preload, nativeUpdatePreload(fixture, candidate, collision), {
    flag: "wx",
    mode: 0o600,
  });
  fixture.env = {
    HOME: home,
    PATH: portableSystemPath,
    TMPDIR: tmp,
    LANG: "en_US.UTF-8",
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_STATE_DIR: state,
    KEIKO_CONFIG_FILE: config,
    NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
  };
  fixture.origin = `http://127.0.0.1:${fixture.port}`;
  return fixture;
}

async function setupNativePortable(fixture, releases) {
  const command = [
    "portable",
    "setup",
    "--target",
    nativePortableTarget,
    "--portable-root",
    releases.old.bundle,
    "--managed-root",
    fixture.layout.bundle,
    "--state-dir",
    fixture.state,
  ];
  const setup = await nativePortableCommand(fixture, releases.old, command, nativeUiStartMs);
  check(setup.status === 0, "portable-native-managed-setup");
  assertNativeImages(fixture.layout, releases.old);
  requireNativeUnsignedPosture(fixture.layout);
}

function requireNativeUnsignedPosture(layout) {
  const posture = appleBundlePosture(layout.bundle);
  check(["unsigned", "ad-hoc"].includes(posture), "portable-native-apple-posture");
  return posture;
}

function assertNativeImages(layout, reference) {
  for (const name of ["node", "cli", "coordinator", "supervisor", "setup"]) {
    check(
      realpathSync(layout[name]) === layout[name] &&
        sha256FileChunked(layout[name]) === sha256FileChunked(reference[name]),
      "portable-native-image-identity",
    );
  }
}

function nativeLifecycleFlags(fixture) {
  return ["--host", "127.0.0.1", "--port", String(fixture.port), "--state-dir", fixture.state];
}

async function startNativePortable(fixture, expectVersion) {
  fixture.startAttempted = true;
  fixture.custody.quiescent = false;
  const started = await nativePortableCommand(
    fixture,
    fixture.layout,
    ["start", "--no-open", ...nativeLifecycleFlags(fixture)],
    nativeUiStartMs,
  );
  fixture.startStatus = started.status;
  check(started.status === 0, "portable-native-managed-start");
  const job = await captureNativePortableJob(fixture, nativePid(fixture));
  return qualifyNativePortableHealth(fixture, job, expectVersion);
}

async function portableHealth(fixture) {
  try {
    const reply = await globalThis.fetch(fixture.origin + "/api/health", {
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(nativeQueryMs),
    });
    return reply.ok ? await reply.json() : undefined;
  } catch (error) {
    if (error?.name === "TimeoutError" || error instanceof TypeError) return undefined;
    check(false, "portable-native-health-read", { cause: error });
  }
}

function privatePortableText(path, maximum) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  check(
    stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && (stat.mode & 0o077) === 0,
    "portable-native-private-state",
  );
  return readOwnerPrivateFile(path, { maxBytes: maximum });
}

function nativePortableReceiptPath(fixture, launchId) {
  check(isKeikoUiLaunchId(launchId), "portable-native-launch-id");
  return join(fixture.state, ".keiko", "ui-runtime", launchId + ".receipt");
}

function validNativeReceiptPid(pid, phase) {
  if (pid === "0") return phase === "not-started";
  return /^[1-9]\d*$/u.test(pid ?? "") && ["owned", "reaped"].includes(phase);
}

function nativePortableOwner(fixture, launchId) {
  const text = privatePortableText(nativePortableReceiptPath(fixture, launchId), 160);
  const [protocol, pid, launch, owner, phase, trailing] = text?.split("\n") ?? [];
  check(
    protocol === "keiko-ui-runtime-v1" &&
      validNativeReceiptPid(pid, phase) &&
      /^[1-9]\d*$/u.test(owner ?? "") &&
      launch === launchId &&
      trailing === "",
    "portable-native-owner-receipt",
  );
  return { pid: Number(pid), launchId, owner: Number(owner), phase };
}

function nativePid(fixture) {
  const raw = privatePortableText(join(fixture.state, "ui.pid"), 512);
  if (raw === undefined) return undefined;
  const [pid, launchId, browserOpen, owner, trailing, extra] = raw.split("\n");
  check(
    /^[1-9]\d*$/u.test(pid) &&
      isKeikoUiLaunchId(launchId) &&
      browserOpen === "browser-open-v1" &&
      owner === "native-app-v1" &&
      trailing === "" &&
      extra === undefined,
    "portable-native-pid-record",
  );
  return { pid: Number(pid), launchId };
}

async function nativeActor(pid) {
  const result = await nativeCommand(
    "/bin/ps",
    ["-ww", "-p", String(pid), "-o", "uid=,ppid=,command="],
    { env: { LC_ALL: "C" } },
  );
  const [, uid, parent, command] =
    /^\s*(\d+)\s+(\d+)\s+(\S.*)$/u.exec(result.stdout?.trim() ?? "") ?? [];
  check(result.status === 0 && Number(uid) === process.getuid(), "portable-native-actor");
  return { parent: Number(parent), command };
}

function jobLocation(supervisor, command, parent) {
  const prefix = supervisor + " --app-job ";
  check(parent === 1 && command.startsWith(prefix), "portable-native-job-command");
  const socket = command.slice(prefix.length);
  check(/^\/tmp\/keiko-app-[a-zA-Z0-9]{6}\/control$/u.test(socket), "portable-native-job-socket");
  const scratch = dirname(socket);
  const label = "dev.keiko.app." + basename(scratch);
  const info = lstatSync(scratch, { throwIfNoEntry: false });
  const control = lstatSync(socket, { throwIfNoEntry: false });
  check(
    info?.isDirectory() && info.uid === process.getuid() && (info.mode & 0o777) === 0o700,
    "portable-native-job-scratch",
  );
  check(
    control?.isSocket() && control.uid === process.getuid(),
    "portable-native-job-owner-socket",
  );
  return { scratch, label: `gui/${process.getuid()}/${label}` };
}

function launchctlPrint(label) {
  return nativeCommand("/bin/launchctl", ["print", label], { env: { LC_ALL: "C" } });
}

async function assertNativeJobActive(job) {
  const result = await launchctlPrint(job.label);
  check(
    result.status === 0 &&
      /^\s*pid = (\d+)\s*$/mu.exec(result.stdout ?? "")?.[1] === String(job.scope.pid),
    "portable-native-job-identity",
  );
}

async function nativeProcessTable() {
  const { darwinProcessTableReader } = await importBuilt(
    "keiko-sandbox",
    "darwin-process-table.js",
  );
  return darwinProcessTableReader(portableExec)();
}

async function nativePortableBridge(layout, owner, records) {
  const children = records.filter((row) => row.parentUniqueId === owner.uniqueId && !row.zombie);
  const confirmed = await Promise.allSettled(
    children.map(async (child) => {
      const actor = await nativeActor(child.pid);
      return actor.parent === owner.pid &&
        actor.command === layout.supervisor + " --app-owner-report"
        ? child
        : undefined;
    }),
  );
  const bridges = confirmed.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
  check(bridges.length === 1, "portable-native-bridge-owner");
  return bridges[0];
}

async function captureNativePortableJob(fixture, pid) {
  check(pid, "portable-native-health-owner");
  const receipt = nativePortableOwner(fixture, pid.launchId);
  check(receipt.pid === pid.pid && receipt.phase === "owned", "portable-native-live-owner");
  const { records } = await nativeProcessTable();
  const root = records.find((row) => row.pid === pid.pid && !row.zombie);
  const scope = records.find((row) => row.uniqueId === root?.parentUniqueId && !row.zombie);
  const owner = records.find((row) => row.pid === receipt.owner && !row.zombie);
  check(root && scope && owner && scope.pid !== owner.pid, "portable-native-kernel-owner");
  const [ui, manager, service, bridge] = await Promise.all([
    nativeActor(root.pid),
    nativeActor(owner.pid),
    nativeActor(scope.pid),
    nativePortableBridge(fixture.layout, owner, records),
  ]);
  check(
    ui.parent === scope.pid &&
      ui.command.startsWith(fixture.layout.node + " " + fixture.layout.cli + " ui ") &&
      ui.command.split(" ").includes(pid.launchId),
    "portable-native-root-image",
  );
  check(
    manager.command ===
      [
        fixture.layout.coordinator,
        "--own-app-runtime",
        fixture.layout.supervisor,
        sha256FileChunked(fixture.layout.supervisor),
      ].join(" "),
    "portable-native-manager-image",
  );
  const job = {
    ...jobLocation(fixture.layout.supervisor, service.command, service.parent),
    root,
    scope,
    owner,
    bridge,
    launchId: pid.launchId,
  };
  holdDiagnosticSecret(job.scratch);
  holdDiagnosticSecret(job.label);
  await assertNativeJobActive(job);
  assertUnchangedNativeJob(fixture.jobs.get(pid.launchId), job);
  fixture.jobs.set(pid.launchId, job);
  return job;
}

function nativeJobActors(job) {
  return [job.root, job.scope, job.owner, job.bridge];
}

function assertUnchangedNativeJob(previous, actual) {
  if (!previous) return;
  const same = nativeJobActors(actual).every(({ pid, uniqueId }, index) => {
    const recorded = nativeJobActors(previous)[index];
    return pid === recorded.pid && uniqueId === recorded.uniqueId;
  });
  check(previous.label === actual.label && same, "portable-native-job-reused");
}

async function qualifyNativePortableHealth(fixture, job, expectedVersion) {
  const health = await portableHealth(fixture);
  assertLaunchIdentity(
    health,
    expectedVersion,
    { pid: job.root.pid, launchId: job.launchId },
    true,
  );
  return { ...job, health };
}

const portableBrowserOpen = "/api/coding-workbench/app-session/open-browser";
const portableBrowserPair = "/api/coding-workbench/app-session/pair";
const portableUpdatePreflight = "/api/update/preflight";
const portableUpdateSession = "/api/update/session";

function portableBrowserResponse(page, fixture, method, path) {
  return page.waitForResponse(
    (response) =>
      response.url() === fixture.origin + path &&
      response.request().method() === method &&
      response.request().frame() === page.mainFrame(),
  );
}

async function privateBrowserProjection(reply, code) {
  return parsePrivateLabConfig(await reply.text(), code);
}

async function observePortableBrowserAction(response, action, code) {
  const [observed, executed] = await Promise.allSettled([response, action]);
  if (observed.status === "fulfilled" && executed.status === "fulfilled") return observed.value;
  const rejected = [observed, executed].flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  check(false, code, { cause: new AggregateError(rejected, "Portable browser action failed") });
}

async function connectedNativePortable(page, fixture, launch, theme) {
  const { expect } = await import("@playwright/test");
  await page.goto(fixture.origin, { waitUntil: "domcontentloaded" });
  const opened = await observePortableBrowserAction(
    portableBrowserResponse(page, fixture, "POST", portableBrowserOpen),
    page.getByRole("button", { name: "Connect browser", exact: true }).click(),
    "portable-native-browser-open",
  );
  check(
    opened.ok() &&
      (await privateBrowserProjection(opened, "portable-native-browser-open")).state === "opened",
    "portable-native-browser-open",
  );
  const file = parsePrivateLabConfig(
    privatePortableText(fixture.opener, 512),
    "portable-native-opener-witness",
  );
  check(
    file.pid === launch.root.pid && /^handoff-[a-f0-9]{32}\.html$/u.test(file.page),
    "portable-native-opener-witness",
  );
  const handoff = pathToFileURL(join(fixture.state, "ui", "browser-handoff", file.page)).href;
  holdDiagnosticSecret(handoff);
  const paired = await observePortableBrowserAction(
    portableBrowserResponse(page, fixture, "POST", portableBrowserPair),
    page.goto(handoff, { waitUntil: "commit" }),
    "portable-native-browser-pair",
  );
  check(paired.ok(), "portable-native-browser-pair");
  await page.waitForURL(fixture.origin + "/");
  await expect(page.locator("main.workspace")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function openNativePortableBrowser(fixture) {
  const [{ chromium }, { assertLocalHeadless }] = await Promise.all([
    import("@playwright/test"),
    import("../desktop/installed-desktop.mjs"),
  ]);
  assertLocalHeadless("portable-native-browser-isolation");
  return chromium.launch({
    channel: "chromium",
    headless: true,
    env: { HOME: fixture.home, PATH: portableSystemPath, TMPDIR: fixture.tmp },
  });
}

async function nativePortablePage(browser, fixture, launch, theme) {
  const { browserContext } = await import("../desktop/installed-desktop.mjs");
  const context = await browserContext(browser, fixture.origin, { theme });
  const handoffPrefix = pathToFileURL(join(fixture.state, "ui", "browser-handoff") + "/").href;
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const allowed =
      url.origin === fixture.origin ||
      (url.protocol === "file:" && url.href.startsWith(handoffPrefix));
    return allowed ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  await connectedNativePortable(page, fixture, launch, theme);
  return page;
}

function requirePortablePreflightAsset(asset, releases) {
  check(
    asset?.target === nativePortableTarget &&
      asset.releaseId === releases.pinned.releaseId &&
      asset.assetId === releases.pinned.archiveId &&
      asset.sizeBytes === releases.candidate.size &&
      asset.sha256 === releases.candidate.sha256 &&
      asset.manifestAssetId === releases.pinned.manifestId &&
      asset.manifestSha256 === releases.manifest.sha256 &&
      asset.checksumVerified === true,
    "portable-native-preflight-asset",
  );
}

function requirePortablePreflight(report, releases) {
  check(
    report?.currentVersion === nativePortableCurrent &&
      report.targetVersion === nativePortableRelease.version &&
      report.oneClickEligible === true &&
      report.candidate?.targetVersion === report.targetVersion,
    "portable-native-visible-preflight",
  );
  requirePortablePreflightAsset(report.portableAsset?.asset, releases);
  return report.candidate.candidateId;
}

async function reviewNativePortable(page, fixture, releases) {
  const { expect } = await import("@playwright/test");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  const { activateWindow } = await import("../../../../tests/e2e/support/window-chrome.ts");
  await activateWindow(settings);
  await settings.getByRole("button", { name: "General", exact: true }).click();
  const reply = await observePortableBrowserAction(
    portableBrowserResponse(page, fixture, "GET", portableUpdatePreflight),
    settings.getByRole("button", { name: "Review updates", exact: true }).click(),
    "portable-native-preflight-route",
  );
  check(reply.ok(), "portable-native-preflight-route");
  const claimId = requirePortablePreflight(
    await privateBrowserProjection(reply, "portable-native-preflight-route"),
    releases,
  );
  const update = page
    .locator('section[aria-labelledby="updates-window-title"]')
    .getByRole("button", { name: "Update Keiko", exact: true });
  await expect(update).toBeEnabled();
  return { update, claimId };
}

// A definite refusal leaves nothing to wait for, unless the server recorded a session anyway.
function refusedBeforeSession(fixture, status) {
  if ([401, 403].includes(status)) return true;
  return [400, 409, 503].includes(status) && !durableNativeUpdate(fixture)?.activeSession;
}

async function requestNativeHandoff(page, fixture, releases) {
  const { update, claimId } = await reviewNativePortable(page, fixture, releases);
  const checked = await assertLivePortableRelease(
    releases.candidate,
    releases.manifest,
    releases.checksum,
  );
  check(isDeepStrictEqual(checked, releases.pinned), "portable-native-release-changed");
  const end = performance.now() + nativeUpdatePollMs;
  fixture.updateEnd = end;
  const reply = await requestPortableUpdateOnce(page, fixture, update);
  if (refusedBeforeSession(fixture, reply.status())) fixture.activationRequested = false;
  check(reply.status() === 202, "portable-native-confirm-route");
  const accepted = await privateBrowserProjection(reply, "portable-native-confirm-route");
  if (sessionUuid.test(accepted.sessionId ?? "")) fixture.sessionId = accepted.sessionId;
  check(
    sessionUuid.test(accepted?.sessionId ?? "") &&
      accepted.candidateId === claimId &&
      accepted.phase === "preparing" &&
      accepted.targetVersion === nativePortableRelease.version &&
      accepted.correlationId === (await reply.headerValue("x-keiko-correlation-id")),
    "portable-native-confirmed-session",
  );
  return {
    ...portableActivationFor(accepted.sessionId, releases.candidate),
    id: accepted.sessionId,
    end,
  };
}

async function requestPortableUpdateOnce(page, fixture, update) {
  const seen = (request) => {
    if (request.method() === "POST" && request.url() === fixture.origin + portableUpdateSession)
      fixture.activationRequested = true;
  };
  page.on("request", seen);
  try {
    const reply = await observePortableBrowserAction(
      portableBrowserResponse(page, fixture, "POST", portableUpdateSession),
      update.click(),
      "portable-native-confirm-route",
    );
    check(fixture.activationRequested, "portable-native-confirm-observation");
    return reply;
  } finally {
    page.off("request", seen);
  }
}

function durableNativeUpdate(fixture) {
  const raw = privatePortableText(join(fixture.state, "updates", "runtime-state.json"), 256_000);
  return raw === undefined ? undefined : parsePrivateLabConfig(raw, "portable-native-update-state");
}

function updateTimeLeft(session) {
  const remaining = Math.floor(session.end - performance.now());
  check(remaining > 0, "portable-native-update-deadline");
  return remaining;
}

async function settledNativeUpdate(fixture, session, phase) {
  const { expect } = await import("@playwright/test");
  await expect
    .poll(
      () => {
        const value = durableNativeUpdate(fixture);
        if (value?.lastSession?.sessionId === session.id) return value.lastSession.lifecycle?.phase;
        return undefined;
      },
      {
        timeout: updateTimeLeft(session),
        message: "Portable update did not settle on the confirmed session",
      },
    )
    .toBe(phase);
  updateTimeLeft(session);
  const durable = durableNativeUpdate(fixture);
  check(
    durable.lastSession.sessionId === session.id && !durable.activeSession,
    "portable-native-terminal-owner",
  );
  fixture.updateSettled =
    durable.activationWal === undefined ||
    (phase === "succeeded" && durable.recovery?.status === "settled");
  return durable;
}

function nativeControlRows(fixture, session) {
  return logRows(fixture.state).filter(
    (row) =>
      row.op === "update.portable.native-control" &&
      row.correlationId === session.activationId &&
      row.loss === "none" &&
      row.completeness === "complete",
  );
}

function nativeControlCompleted(rows, phase, authority) {
  return rows.some(
    (row) =>
      row.phase === phase &&
      row.outcome === "completed" &&
      row.nativeAuthorityMayBeLive === authority,
  );
}

function verifyUpdateStage(stage, releases) {
  check(
    stage?.status === "staged" &&
      stage.assetId === releases.pinned.archiveId &&
      stage.releaseId === releases.pinned.releaseId &&
      stage.sha256 === releases.candidate.sha256 &&
      stage.manifestSha256 === releases.manifest.sha256 &&
      stage.packageVersion === releases.candidate.version &&
      stage.target === nativePortableTarget,
    "portable-native-stage-provenance",
  );
}

function verifyNativeRegistration(fixture, reference, expectedVersion) {
  const raw = privatePortableText(join(fixture.state, "portable-install-state.json"), 65536);
  const registration = parsePrivateLabConfig(raw, "portable-native-registration");
  check(
    registration.status === "managed" &&
      registration.packageVersion === expectedVersion &&
      registration.installRootIdentitySha256 === sha256(fixture.layout.bundle) &&
      registration.launcherIdentitySha256 === sha256FileChunked(reference.coordinator) &&
      registration.setupManifestSha256 === sha256FileChunked(reference.setup) &&
      registration.platformTarget === nativePortableTarget,
    "portable-native-registration",
  );
  return sha256(raw);
}

function jobStillListed(table, job) {
  return nativeJobActors(job).some(({ uniqueId }) =>
    table.records.some((entry) => entry.uniqueId === uniqueId),
  );
}

async function nativeJobRemoved(job) {
  const [service, table] = await Promise.all([launchctlPrint(job.label), nativeProcessTable()]);
  const missingLabel =
    service.status > 0 &&
    service.stderr.includes("Could not find service") &&
    service.stderr.includes(basename(job.label));
  return (
    missingLabel &&
    !lstatSync(job.scratch, { throwIfNoEntry: false }) &&
    table.unidentifiedCount === 0 &&
    table.lateCount === 0 &&
    !jobStillListed(table, job)
  );
}

async function assertNativeJobReaped(fixture, job) {
  const { expect } = await import("@playwright/test");
  await expect
    .poll(() => nativeJobRemoved(job), {
      timeout: nativeUiStopMs,
      message: "Owned portable login job and scratch must be removed",
    })
    .toBe(true);
  const receipt = nativePortableOwner(fixture, job.launchId);
  check(
    receipt.phase === "reaped" && receipt.pid === job.root.pid && receipt.owner === job.owner.pid,
    "portable-native-job-reaped",
  );
}

function assertNativeCollisionRefused(fixture, session, durable) {
  const collision = parsePrivateLabConfig(
    privatePortableText(fixture.collision, 512),
    "portable-native-backup-control",
  );
  check(collision.activationId === session.activationId, "portable-native-backup-control");
  const rows = nativeControlRows(fixture, session);
  check(
    nativeControlCompleted(rows, "admission", true) &&
      nativeControlCompleted(rows, "cleanup", false) &&
      !nativeControlCompleted(rows, "acceptance", true) &&
      !nativeControlCompleted(rows, "commit", true) &&
      !durable.activationWal &&
      durable.lastSession.failureReason === "portable-staging-failed",
    "portable-native-collision-refusal",
  );
}

/** Force the native admission guard red using one occupied backup path inside this private app parent. */
export async function rejectNativePortableHandoff({
  fixture,
  page,
  oldJob,
  releases,
  oldRegistration,
}) {
  const { expect } = await import("@playwright/test");
  const session = await requestNativeHandoff(page, fixture, releases);
  const durable = await settledNativeUpdate(fixture, session, "failed");
  verifyUpdateStage(durable.lastSession.portableStage, releases);
  assertNativeCollisionRefused(fixture, session, durable);
  await expect(
    page.getByText("The update did not complete. Review the failure details before retrying.", {
      exact: true,
    }),
  ).toBeVisible();
  const kept = await qualifyNativePortableHealth(
    fixture,
    await captureNativePortableJob(fixture, nativePid(fixture)),
    nativePortableCurrent,
  );
  check(
    kept.root.uniqueId === oldJob.root.uniqueId &&
      kept.health.instanceId === oldJob.health.instanceId &&
      kept.label === oldJob.label,
    "portable-native-control-replaced-old",
  );
  check(
    verifyNativeRegistration(fixture, releases.old, nativePortableCurrent) === oldRegistration,
    "portable-native-control-registration",
  );
  const backup = join(dirname(fixture.layout.bundle), ".keiko-previous-" + session.activationId);
  const backupInfo = lstatSync(backup);
  check(
    backupInfo.isDirectory() &&
      backupInfo.uid === process.getuid() &&
      (backupInfo.mode & 0o777) === 0o700 &&
      readdirSync(backup).length === 0,
    "portable-native-control-backup",
  );
  rmdirSync(backup);
  fixture.updateSettled = true;
  return { refusedBeforeCommit: true, oldGenerationPreserved: true };
}

function assertNativeHandoffPlan(plan, session, fixture, oldJob, successor) {
  const parent = dirname(fixture.layout.bundle);
  const stage = join(parent, portableStagePrefix, session.stageId);
  check(
    plan.sessionId === session.id &&
      plan.stageId === session.stageId &&
      plan.target === nativePortableTarget &&
      plan.targetVersion === nativePortableRelease.version &&
      isDeepStrictEqual(plan.oldProcess, {
        pid: oldJob.root.pid,
        launchId: oldJob.health.launchId,
        host: "127.0.0.1",
        port: fixture.port,
        version: nativePortableCurrent,
      }) &&
      plan.newLaunchId === successor.health.launchId &&
      plan.paths.managedRoot === fixture.layout.bundle &&
      plan.paths.stageRoot === stage &&
      plan.paths.candidateRoot === join(stage, "Keiko", "Keiko.app") &&
      plan.paths.backupRoot === join(parent, ".keiko-previous-" + session.activationId),
    "portable-native-cutover-plan",
  );
}

async function validateNativeHandoffReceipts(session, fixture, oldJob, successor, releases) {
  const [planner, journal] = await Promise.all([
    installedPortableModule(releases.old, "keiko-server", "update-portable-handoff-plan"),
    installedPortableModule(releases.old, "keiko-server", "update-portable-handoff-receipts"),
  ]);
  const plan = planner.readPortableHandoffPlan(fixture.state, session.activationId);
  assertNativeHandoffPlan(plan, session, fixture, oldJob, successor);
  const planSha256 = planner.portableHandoffPlanSha256(plan);
  const receipts = journal.readPortableHandoffReceipts(fixture.state, session.activationId);
  const proof = { stateDir: fixture.state, activationId: session.activationId, planSha256 };
  journal.validatePortableHandoffReceiptSequence({ ...proof, receipts });
  check(
    receipts.length === 14 &&
      receipts.at(-1)?.kind === "complete" &&
      receipts.at(-1)?.outcome === "completed" &&
      journal.portableHandoffVerifiedAckMatches(proof) &&
      !lstatSync(plan.paths.backupRoot, { throwIfNoEntry: false }) &&
      !lstatSync(plan.paths.stageRoot, { throwIfNoEntry: false }),
    "portable-native-complete-receipts",
  );
  const expectedImages = {
    currentLauncherSha256: releases.old.coordinator,
    currentSupervisorSha256: releases.old.supervisor,
    candidateLauncherSha256: releases.next.coordinator,
    candidateSupervisorSha256: releases.next.supervisor,
  };
  for (const [field, path] of Object.entries(expectedImages))
    check(plan.digests[field] === sha256FileChunked(path), "portable-native-plan-image");
  return { plan, receipts };
}

function recordedNativeSuccessor(fixture, oldJob) {
  const pid = nativePid(fixture);
  if (!pid || pid.launchId === oldJob.launchId) return undefined;
  const receipt = lstatSync(nativePortableReceiptPath(fixture, pid.launchId), {
    throwIfNoEntry: false,
  });
  return receipt === undefined ? undefined : pid;
}

async function observeNativeSuccessor(fixture, oldJob, session) {
  const { expect } = await import("@playwright/test");
  await expect
    .poll(() => Boolean(recordedNativeSuccessor(fixture, oldJob)), {
      timeout: updateTimeLeft(session),
      message: "The native coordinator must publish its successor ownership",
    })
    .toBe(true);
  const job = await captureNativePortableJob(fixture, recordedNativeSuccessor(fixture, oldJob));
  await expect
    .poll(async () => (await portableHealth(fixture))?.version, {
      timeout: updateTimeLeft(session),
      message: "The installed coordinator must start the pinned release on the original origin",
    })
    .toBe(nativePortableRelease.version);
  updateTimeLeft(session);
  const successor = await qualifyNativePortableHealth(fixture, job, nativePortableRelease.version);
  assertNewLaunch(oldJob.health, successor.health);
  check(
    successor.root.uniqueId !== oldJob.root.uniqueId && successor.label !== oldJob.label,
    "portable-native-fresh-generation",
  );
  const promoted = lstatSync(fixture.layout.bundle, { bigint: true });
  check(
    promoted.isDirectory() &&
      promoted.dev === fixture.originalBundle.dev &&
      promoted.ino !== fixture.originalBundle.ino,
    "portable-native-replaced-directory",
  );
  return successor;
}

/** Drive the real one-click updater, then prove its native-owned successor before any other Start. */
export async function proveNativePortableHandoff({
  fixture,
  page,
  oldJob,
  releases,
  oldRegistration,
}) {
  const session = await requestNativeHandoff(page, fixture, releases);
  const successor = await observeNativeSuccessor(fixture, oldJob, session);
  const durable = await settledNativeUpdate(fixture, session, "succeeded");
  verifyUpdateStage(durable.lastSession.portableStage, releases);
  const { plan, receipts } = await validateNativeHandoffReceipts(
    session,
    fixture,
    oldJob,
    successor,
    releases,
  );
  const projectedRegistration = verifyNativeRegistration(
    fixture,
    releases.next,
    nativePortableRelease.version,
  );
  check(
    plan.digests.previousRegistrationSha256 === oldRegistration &&
      plan.digests.preparedRegistrationSha256 === projectedRegistration &&
      durable.recovery?.status === "settled" &&
      durable.recovery.sessionId === session.id,
    "portable-native-cutover-registration",
  );
  assertNativeImages(fixture.layout, releases.next);
  const applePosture = requireNativeUnsignedPosture(fixture.layout);
  const rows = nativeControlRows(fixture, session);
  check(
    ["admission", "acceptance", "commit"].every((phase) =>
      nativeControlCompleted(rows, phase, true),
    ),
    "portable-native-control-committed",
  );
  await assertNativeJobReaped(fixture, oldJob);
  return {
    succeeded: true,
    nativeReceiptCount: receipts.length,
    sameVolumeDirectoryReplaced: true,
    applePosture,
    successorVersion: successor.health.version,
  };
}

function terminalUpdateCanStop(fixture) {
  if (!fixture.activationRequested || fixture.updateSettled) return true;
  if (fixture.sessionId === undefined) return false;
  const durable = durableNativeUpdate(fixture);
  return nativePortableUpdateIsQuiescent(durable, fixture.sessionId);
}

function nativePortableUpdateIsQuiescent(durable, sessionId) {
  if (durable === undefined || durable.activationWal) return false;
  const session = durable.activeSession ?? durable.lastSession;
  if (session?.sessionId !== sessionId) return false;
  const phase = session.lifecycle?.phase;
  if (durable.activeSession)
    return phase === "remediation-required" && durable.recovery?.status === "settled";
  return ["failed", "cancelled", "succeeded"].includes(phase);
}

async function awaitPortableStopAuthority(fixture) {
  if (terminalUpdateCanStop(fixture)) return;
  check(
    fixture.sessionId && Number.isFinite(fixture.updateEnd),
    "portable-native-handoff-unsettled",
  );
  const { expect } = await import("@playwright/test");
  await expect
    .poll(() => terminalUpdateCanStop(fixture), {
      timeout: updateTimeLeft({ end: fixture.updateEnd }),
      message: "Native portable cleanup needs a settled update owner",
    })
    .toBe(true);
}

async function assertNativeStopIdentity(fixture, pid, job) {
  const receipt = nativePortableOwner(fixture, pid.launchId);
  const { records } = await nativeProcessTable();
  check(
    receipt.phase === "owned" &&
      receipt.pid === job.root.pid &&
      receipt.owner === job.owner.pid &&
      nativeJobActors(job).every((actor) =>
        records.some(
          (seen) => actor.pid === seen.pid && actor.uniqueId === seen.uniqueId && !seen.zombie,
        ),
      ),
    "portable-native-stop-owner",
  );
  await assertNativeJobActive(job);
}

function assertKnownNativePortableReceipts(fixture) {
  const dir = join(fixture.state, ".keiko", "ui-runtime");
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return;
  check(
    info.isDirectory() &&
      info.uid === process.getuid() &&
      (info.mode & 0o777) === 0o700 &&
      realpathSync(dir) === dir,
    "portable-native-owner-directory",
  );
  for (const name of readdirSync(dir)) {
    check(name.endsWith(".receipt"), "portable-native-owner-directory");
    const receipt = nativePortableOwner(fixture, name.slice(0, -".receipt".length));
    check(
      receipt.phase === "not-started" ||
        (receipt.phase === "reaped" && fixture.jobs.has(receipt.launchId)),
      "portable-native-unobserved-process",
    );
  }
}

async function assertNativePortableQuiescent(fixture) {
  check(
    nativePid(fixture) === undefined && (await portableHealth(fixture)) === undefined,
    "portable-native-stop-residue",
  );
  check(
    fixture.jobs.size > 0 ||
      (Number.isSafeInteger(fixture.startStatus) &&
        fixture.startStatus !== 0 &&
        !fixture.activationRequested),
    "portable-native-start-outcome-unknown",
  );
  for (const observed of fixture.jobs.values()) await assertNativeJobReaped(fixture, observed);
  assertKnownNativePortableReceipts(fixture);
}

async function stopVerifiedNativePortable(fixture) {
  if (!fixture.startAttempted) return;
  await awaitPortableStopAuthority(fixture);
  const pid = nativePid(fixture);
  if (pid === undefined) return assertNativePortableQuiescent(fixture);
  const job = fixture.jobs.get(pid.launchId) ?? (await captureNativePortableJob(fixture, pid));
  check(job.root.pid === pid.pid, "portable-native-stop-owner");
  await assertNativeStopIdentity(fixture, pid, job);
  const result = await nativePortableCommand(
    fixture,
    fixture.layout,
    ["stop", ...nativeLifecycleFlags(fixture)],
    nativeUiStopMs,
  );
  check(result.status === 0, "portable-native-managed-stop");
  await assertNativePortableQuiescent(fixture);
}

async function exerciseNativePortable(fixture, releases, theme, collision) {
  await setupNativePortable(fixture, releases);
  fixture.originalBundle = lstatSync(fixture.layout.bundle, { bigint: true });
  const oldRegistration = verifyNativeRegistration(fixture, releases.old, nativePortableCurrent);
  const oldJob = await startNativePortable(fixture, nativePortableCurrent);
  const browser = await openNativePortableBrowser(fixture);
  return withCaseCleanup(
    qualifyNativePortableBrowser(browser, theme, collision, {
      fixture,
      oldJob,
      releases,
      oldRegistration,
    }),
    () => browser.close(),
  );
}

async function qualifyNativePortableBrowser(browser, theme, collision, input) {
  const page = await nativePortablePage(browser, input.fixture, input.oldJob, theme);
  if (collision) return rejectNativePortableHandoff({ ...input, page });
  return proveNativePortableHandoff({ ...input, page });
}

async function qualifyNativePortableArm(arm, releases, theme, collision) {
  arm.sink = await offlineMetadataSink();
  arm.fixture = await nativePortableFixture(arm.home, releases.candidate, collision, arm.sink);
  arm.fixture.custody = arm.custody;
  return exerciseNativePortable(arm.fixture, releases, theme, collision);
}

async function removeNativePortableArm(arm) {
  if (arm.fixture) await stopVerifiedNativePortable(arm.fixture);
  arm.custody.quiescent = true;
  rmSync(arm.home, { recursive: true, force: true });
}

function closeNativePortableArm(arm) {
  return withCaseCleanup(removeNativePortableArm(arm), () => arm.sink?.close());
}

async function runNativePortableArm(releases, theme, collision, custody) {
  const home = mkdtempSync(join(realpathSync(homedir()), ".keiko-release-native-update-"));
  holdDiagnosticSecret(home);
  const arm = { home, custody };
  return withCaseCleanup(qualifyNativePortableArm(arm, releases, theme, collision), () =>
    closeNativePortableArm(arm),
  );
}

async function observeNativePortableArm(releases, theme, collision, custody) {
  const [disposition] = await Promise.allSettled([
    runNativePortableArm(releases, theme, collision, custody),
  ]);
  return disposition;
}

function nativePortableArmEvidence(control, positive) {
  if (control.status === "fulfilled" && positive.status === "fulfilled")
    return { ...positive.value, ...control.value };
  const failed = [control, positive].flatMap((arm) =>
    arm.status === "rejected" ? [arm.reason] : [],
  );
  if (failed.length === 1) throw failed[0];
  check(false, "portable-native-both-arms-failed", {
    cause: new AggregateError(failed, "Native portable control and positive failed"),
  });
}

/** Native macOS arm64 LAB-0430. LAB-0154 remains independently runnable. */
export async function runNativePortableUpdate({ root, evidence, theme = "light" }) {
  check(
    process.platform === "darwin" && process.arch === "arm64" && process.getuid() > 0,
    "portable-native-macos-arm64-required",
  );
  holdDiagnosticSecret(root);
  check(["light", "dark"].includes(theme), "portable-native-theme");
  const releases = await nativePortableInputs(evidence, root);
  const controlCustody = { quiescent: true };
  const control = await observeNativePortableArm(releases, theme, true, controlCustody);
  check(controlCustody.quiescent, "portable-native-control-custody-unresolved", {
    cause: control.status === "rejected" ? control.reason : undefined,
  });
  const positive = await observeNativePortableArm(releases, theme, false, { quiescent: true });
  const evidenceFromArms = nativePortableArmEvidence(control, positive);
  for (const archive of [releases.current, releases.candidate])
    check(
      sha256FileChunked(archive.originalFile, FOLDER_PACKAGE_MAX_BYTES) === archive.sha256,
      "portable-native-original-archive",
    );
  return {
    status: "passed",
    negativeControl: "passed",
    theme,
    target: nativePortableTarget,
    releaseId: releases.pinned.releaseId,
    candidateAssetId: releases.pinned.archiveId,
    candidateSha256: releases.candidate.sha256,
    transport: "live-github-release",
    browserOpener: "observed-local-file-handoff",
    currentVersion: nativePortableCurrent,
    ...evidenceFromArms,
  };
}
