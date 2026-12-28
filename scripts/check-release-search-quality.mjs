#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { sha256 } from "./lib/digest.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import {
  gitSearchRead,
  searchCommit,
  searchGitBlobs,
  searchQualityDigest,
} from "./lib/search-quality-sources.mjs";
import {
  evidencePath,
  SEARCH_QUALITY_EVIDENCE_DIRECTORY,
  readSearchQualityEvidence,
  readSearchQualityIdentity,
  releaseVersion,
} from "./lib/search-quality-evidence.mjs";
import { compareStableVersions } from "./lib/stable-version.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PACKAGE = "@oscharko-dev/keiko";
const REGISTRY = "https://registry.npmjs.org";
const GATE_PATH = "scripts/check-release-search-quality.mjs";
const CATALOG = "release-impact.catalog.json";
// The one switch. While false, a missing or refused comparison is reported and no release is stopped.
export const SEARCH_QUALITY_BLOCKS_RELEASE = false;

function fail(message) {
  throw new Error(message);
}

export function readNpmSearchVersions(root, execute = execFileSync) {
  try {
    const cache = mkdtempSync(join(tmpdir(), "keiko-search-npm-"));
    try {
      const where = { workspaceRoot: root };
      const npm = hostNpmInvocation(resolveHostExecutable("npm", where), where);
      // npm may fall back to stale metadata after a network failure. This read starts without a cache.
      return execute(
        npm.command,
        [
          ...npm.args,
          "view",
          PACKAGE,
          "versions",
          "--json",
          `--cache=${cache}`,
          "--prefer-online",
          "--offline=false",
          "--prefer-offline=false",
          `--registry=${REGISTRY}`,
          `--@oscharko-dev:registry=${REGISTRY}`,
          "--strict-ssl=true",
        ],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } finally {
      rmSync(cache, { force: true, recursive: true });
    }
  } catch {
    fail("could not read the public npm version list");
  }
}

function publishedBefore(text, candidate) {
  let versions;
  try {
    versions = JSON.parse(text);
  } catch {
    fail("npm did not return valid version JSON");
  }
  if (!Array.isArray(versions) || new Set(versions).size !== versions.length) {
    fail("npm did not return a version list");
  }
  const parsed = versions.map((version) => {
    const semver = releaseVersion(version);
    if (semver === undefined) fail("npm listed a malformed version");
    return { version, ...semver };
  });
  const stable = parsed.filter(
    ({ number, prerelease }) => !prerelease && compareStableVersions(number, candidate.number) < 0,
  );
  return stable
    .toSorted((a, b) => compareStableVersions(b.number, a.number))
    .map(({ version }) => version);
}

function trackedFile(root, commit, path) {
  const record = gitSearchRead(root, ["ls-tree", "-z", "--full-tree", commit, "--", path]);
  if (record === "") return undefined;
  if (!/^100(?:644|755) blob [a-f0-9]{40}\t/u.test(record) || !record.endsWith(`\t${path}\0`)) {
    fail("a release input is not a regular Git blob");
  }
  return gitSearchRead(root, ["show", `${commit}:${path}`]);
}

function requiredFile(io, commit, path) {
  const text = io.file(commit, path);
  if (text === undefined) fail(`committed ${path} is missing`);
  return text;
}

function readManifest(io, commit) {
  const source = requiredFile(io, commit, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch {
    fail("the committed root manifest is malformed");
  }
  if (manifest?.name !== PACKAGE || releaseVersion(manifest.version) === undefined) {
    fail("the committed root manifest must name Keiko and a release version");
  }
  return manifest;
}

function committedRef(root, ref) {
  if (ref.startsWith("refs/tags/")) gitSearchRead(root, ["show-ref", "--verify", "--quiet", ref]);
  return searchCommit(root, ref);
}

function tagCommit(io, version) {
  try {
    return io.commit(`refs/tags/v${version}`);
  } catch {
    fail(`baseline tag v${version} is missing or unreadable`);
  }
}

function publishedRelease(io, version) {
  const commit = tagCommit(io, version);
  if (readManifest(io, commit).version !== version)
    fail(`baseline tag v${version} carries a different version`);
  return { version, commit, digest: io.digest(commit) };
}

function recordAt(io, release) {
  const source = io.file(release.commit, evidencePath(release.digest));
  return source === undefined ? undefined : readSearchQualityEvidence(source);
}

function committedRecords(root, commit) {
  const files = gitSearchRead(root, [
    "ls-tree",
    "-rz",
    "--name-only",
    "--full-tree",
    commit,
    "--",
    SEARCH_QUALITY_EVIDENCE_DIRECTORY,
  ])
    .split("\0")
    .filter(Boolean);
  const decoder = new globalThis.TextDecoder("utf-8", { fatal: true });
  const blobs = searchGitBlobs(root, commit, files);
  return [...blobs].map(([path, bytes]) => ({ path, text: decoder.decode(bytes) }));
}

// `read` judges the one record that claims the version; every other one is only identified.
function archivedRecord(io, version, commit, read = readSearchQualityIdentity) {
  const matches = [];
  for (const { path, text } of io.records(commit)) {
    const record = readSearchQualityIdentity(text);
    if (path !== evidencePath(record.candidateDigest))
      fail("search evidence filename does not match the candidate digest");
    if (record.candidateVersion === version) matches.push(text);
  }
  if (matches.length > 1) fail(`more than one search record claims release v${version}`);
  return matches.length === 0 ? undefined : read(matches[0]);
}

function recentMeasurement(io, versions) {
  for (const [index, version] of versions.entries()) {
    const commit = tagCommit(io, version);
    // This is the boundary of the history that could carry gate-checked measurements.
    if (io.file(commit, GATE_PATH) === undefined) break;
    const record = archivedRecord(io, version, commit);
    if (record?.kind !== "measurement") continue;
    if (
      !versions.slice(index + 1).includes(record.baselineVersion) ||
      tagCommit(io, record.baselineVersion) !== record.baselineCommit
    ) {
      fail(`measurement on v${version} does not name an earlier published baseline commit`);
    }
    // A prior result identifies the version. Today's inventory computes its digest for recovery.
    return publishedRelease(io, version);
  }
  fail("waiver recovery needs a published version with a committed search measurement");
}

function requireWaiverIdentity(record, release) {
  if (record.candidateVersion !== release.version || record.candidateDigest !== release.digest) {
    fail("search waiver names a different candidate version or digest");
  }
}

function baselineAfterWaiver(io, versions, record) {
  const measured = recentMeasurement(io, versions.slice(1));
  if (record.lastMeasuredVersion !== measured.version) {
    fail("the previous search waiver does not name the last measured version");
  }
  return measured;
}

function requireResultIdentity(record, candidate, baseline) {
  if (
    record.candidateVersion !== candidate.version ||
    record.candidateDigest !== candidate.digest
  ) {
    fail("search measurement names a different candidate version or digest");
  }
  if (
    record.baselineVersion !== baseline.version ||
    record.baselineCommit !== baseline.commit ||
    record.baselineDigest !== baseline.digest
  ) {
    fail(
      `search measurement must name baseline v${baseline.version}, its tag commit and its search digest`,
    );
  }
}

function parseApprovalReference(reference) {
  const [, identity] = reference.split(":");
  const [repository, issue, id] = identity.split("#");
  const prefix = `https://api.github.com/repos/${repository}`;
  return { url: `${prefix}/issues/comments/${id}`, issueUrl: `${prefix}/issues/${issue}`, id };
}

function matchesApprovalArtifact(item, reference) {
  return (
    typeof item.issue_url === "string" &&
    item.issue_url.toLowerCase() === reference.issueUrl.toLowerCase() &&
    typeof item.created_at === "string" &&
    item.created_at === item.updated_at
  );
}

function approvalMatches(item, reference, waiver) {
  // The actual repository owner approves the exact subject and reason in the catalog's own artifact.
  if (
    item?.user?.login !== "oscharko" ||
    String(item.id) !== reference.id ||
    typeof item.body !== "string"
  ) {
    return false;
  }
  const marker = `Approve search-quality waiver ${waiver.candidateVersion} ${waiver.candidateDigest} ${sha256(waiver.reason)}`;
  return matchesApprovalArtifact(item, reference) && item.body.trim() === marker;
}

async function githubApproval(reference, waiver, fetchGithub) {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const unverified = "could not verify the search waiver approval on GitHub";
  let response;
  let approval;
  try {
    response = await fetchGithub(reference.url, {
      headers,
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(15_000),
    });
    if (response.ok) approval = await response.json();
  } catch {
    fail(unverified);
  }
  if (!response.ok) fail(`${unverified} (HTTP ${String(response.status)})`);
  return approvalMatches(approval, reference, waiver);
}

export async function verifyWaiverApproval(
  waiver,
  catalogText,
  manifest,
  fetchGithub = globalThis.fetch,
) {
  let catalog;
  try {
    catalog = JSON.parse(catalogText);
  } catch {
    fail("the release catalog is unreadable for the search waiver");
  }
  const { hasReviewedSearchWaiver } = await import("./check-release-impact.mjs");
  if (!hasReviewedSearchWaiver(catalog, manifest, waiver.approvalReference)) return false;
  return githubApproval(parseApprovalReference(waiver.approvalReference), waiver, fetchGithub);
}

export function defaultIo(root) {
  return {
    commit: (ref) => committedRef(root, ref),
    digest: (commit, options) => searchQualityDigest(root, commit, options),
    records: (commit) => committedRecords(root, commit),
    file: (commit, path) => trackedFile(root, commit, path),
    versions: () => readNpmSearchVersions(root),
    verifyWaiverApproval,
  };
}

async function checkWaiver(io, record, candidate, history, manifest) {
  requireWaiverIdentity(record, candidate);
  // "Never two in a row" counts stable releases, so a waiver cannot clear a prerelease.
  if (releaseVersion(candidate.version).prerelease)
    fail("a search waiver cannot clear a prerelease; a full result is required");
  const measured = recentMeasurement(io, history);
  if (record.lastMeasuredVersion !== measured.version)
    fail("search waiver must name the last measured version");
  if (
    !(await io.verifyWaiverApproval(record, requiredFile(io, candidate.commit, CATALOG), manifest))
  ) {
    fail(
      "search waiver lacks the release owner's recorded approval for this version, digest and reason",
    );
  }
  return {
    kind: "waived",
    message: `v${candidate.version}: search quality was not measured (owner-approved emergency waiver); the next release must measure against v${measured.version}`,
  };
}

function unchangedVerdict(candidate, previous, candidateRecord) {
  if (candidateRecord?.kind === "waiver") fail("search is unchanged and does not need a waiver");
  if (candidateRecord?.kind === "measurement")
    requireResultIdentity(candidateRecord, candidate, previous);
  return {
    kind: "unchanged",
    message: `v${candidate.version}: search is unchanged from v${previous.version}; no measurement needed`,
  };
}

export async function checkReleaseSearchQuality({ root = ROOT, io = defaultIo(root) } = {}) {
  const commit = io.commit("HEAD");
  const manifest = readManifest(io, commit);
  const listed = io.versions();
  const history = publishedBefore(listed, releaseVersion(manifest.version));
  if (history.length === 0) fail("npm lists no earlier stable Keiko version");
  const candidate = {
    version: manifest.version,
    commit,
    digest: io.digest(commit, { requireInventory: true }),
  };
  const previous = publishedRelease(io, history[0]);
  const prior = archivedRecord(io, previous.version, previous.commit);
  const previousWaiver = prior?.kind === "waiver";
  const candidateRecord = archivedRecord(
    io,
    candidate.version,
    candidate.commit,
    readSearchQualityEvidence,
  );
  if (!previousWaiver && candidate.digest === previous.digest) {
    return unchangedVerdict(candidate, previous, candidateRecord);
  }
  const baseline = previousWaiver ? baselineAfterWaiver(io, history, prior) : previous;
  return checkChangedSearch({
    io,
    candidate,
    baseline,
    previousWaiver,
    candidateRecord,
    history,
    manifest,
    published: JSON.parse(listed).includes(manifest.version),
  });
}

async function checkChangedSearch({
  io,
  candidate,
  baseline,
  previousWaiver,
  candidateRecord,
  history,
  manifest,
  published,
}) {
  const record = candidateRecord ?? recordAt(io, candidate);
  if (record === undefined) {
    const note = published ? ` (v${candidate.version} is already on npm)` : "";
    fail(
      `measurement needed for v${candidate.version} against v${baseline.version}; commit ${evidencePath(candidate.digest)}${note}`,
    );
  }
  if (record.kind === "waiver") {
    if (previousWaiver) fail("a search waiver cannot follow a waiver; a full result is required");
    return checkWaiver(io, record, candidate, history, manifest);
  }
  requireResultIdentity(record, candidate, baseline);
  return {
    kind: "measured",
    message: `v${candidate.version}: all search tracks measured not worse than v${baseline.version}`,
  };
}

function writeSummary(path, output) {
  if (path === undefined || path === "") return;
  try {
    appendFileSync(path, `${output}\n`);
  } catch {
    fail("could not write the search-quality summary");
  }
}

export async function runSearchQualityCommand(
  args,
  {
    root = ROOT,
    io,
    env = process.env,
    log = console.log,
    blocks = SEARCH_QUALITY_BLOCKS_RELEASE,
  } = {},
) {
  const input = io ?? defaultIo(root);
  try {
    return await judge(args, { input, env, log });
  } catch (error) {
    // A wrong call is no verdict on search quality and fails in either mode.
    return refused(error.message, { blocks: blocks || args.length !== 0, env, log });
  }
}

async function judge(args, { input, env, log }) {
  if (args.length === 2 && args[0] === "--digest") {
    log(input.digest(args[1]));
    return 0;
  }
  if (args.length !== 0)
    fail("usage: node scripts/check-release-search-quality.mjs [--digest <ref>]");
  const verdict = await checkReleaseSearchQuality({ io: input });
  const output = `search-quality: PASS - ${verdict.message}.`;
  writeSummary(env.GITHUB_STEP_SUMMARY, output);
  log(output);
  return 0;
}

function refused(reason, { blocks, env, log }) {
  if (blocks) {
    log(`search-quality: FAIL - ${reason}`);
    return 1;
  }
  reportNotice(reason, env, log);
  return 0;
}

function reportNotice(reason, env, log) {
  const output = `search-quality: NOTICE - ${reason}. The release is not stopped.`;
  // An annotation keeps the notice visible on a green run.
  log(env.GITHUB_ACTIONS === "true" ? `::warning title=Search quality::${output}` : output);
  try {
    writeSummary(env.GITHUB_STEP_SUMMARY, output);
  } catch (error) {
    log(`search-quality: NOTICE - ${error.message}.`);
  }
}

if (startedDirectly(import.meta))
  process.exitCode = await runSearchQualityCommand(process.argv.slice(2));
