#!/usr/bin/env node
// Release-alignment gate (issue #3252).
//
// The owner's instruction after the 0.3.12-0.3.15 incident: version, tag, GitHub Latest release,
// npm `latest`, and the `npm-publish` deployment record must never diverge silently again. Those
// releases published through the governed-container path, which creates no GitHub deployment, so
// the Deployments panel kept showing v0.3.11 while npm `latest` was already 0.3.15 — nothing ever
// read all five sources together and said so.
//
// Reads five sources and applies one rule: let L = npm `latest`. Tag `v<L>` must exist, the
// GitHub Latest release must be `v<L>`, and the newest `npm-publish` deployment ref must be
// `v<L>`. The checkout version may equal L (already released) or be exactly one patch/minor step
// ahead of it (a release cut pending) — anything else is a divergence. An unreadable source is
// itself a divergence: this gate fails closed, never silently passes on a network hiccup.
//
// Exported as `checkReleaseAlignment(seams)` so scripts/__tests__ can drive it hermetically, and
// so scripts/release-publish.mjs can call it at the end of a real `latest` publish without a
// second implementation of the same rule.
//
// The CLI separates two kinds of red for the standing release-alignment lane, which files a public
// tracking issue: exit 1 is a divergence every source answered (something a maintainer can act on),
// exit 2 means at least one source could not answer at all, so no alignment result exists. An empty
// tag or deployment list is an answer, not an unreadable source.

import { pendingDeadline } from "./lib/portable-wait.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";

import { isMainModule } from "./lib/is-main-module.mjs";
import { readJsonFile } from "./lib/json.mjs";
import { resolveGithubRepository } from "./lib/github-repository.mjs";
import { HOST_COMMAND_MAX_BUFFER_BYTES } from "./lib/host-command.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";

const RELEASE_WORKFLOW_PATH = ".github/workflows/release.yml";
const RELEASE_LINE = /^release\/(\d+\.\d+)$/u;
const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The release line the repository DECLARES, read from the one place a new line has to be opened
// anyway: `RELEASE_BASE_BRANCH` in the release workflow. check:release-required-workflows already
// pins release.yml and portable-assets.yml to the same value, so this is a single declaration, not
// a fourth opinion. Unreadable or unexpected shape yields undefined, which keeps a major step
// failing closed exactly as before.
export function declaredReleaseLine(root = moduleRoot) {
  try {
    const workflow = parseYaml(readFileSync(resolve(root, RELEASE_WORKFLOW_PATH), "utf8"), {
      maxAliasCount: 0,
    });
    return RELEASE_LINE.exec(String(workflow?.env?.RELEASE_BASE_BRANCH ?? ""))?.[1];
  } catch {
    return undefined;
  }
}

const NPM_PUBLISH_ENVIRONMENT = "npm-publish";
const UNREADABLE = "UNREADABLE";
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)/u;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseVersion(text) {
  const match = typeof text === "string" ? VERSION_PATTERN.exec(text) : null;
  if (match === null) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function sameVersion(left, right) {
  return left.major === right.major && left.minor === right.minor && left.patch === right.patch;
}

// A release cut has landed in package.json but has not yet published: exactly one patch bump
// (same minor) or one minor bump (patch reset to 0), never a major bump and never more than one
// step — anything wider is a real divergence, not a pending cut.
function isExactlyOneStepAhead(checkout, latest) {
  if (checkout.major !== latest.major) return false;
  const patchBump = checkout.minor === latest.minor && checkout.patch === latest.patch + 1;
  const minorBump = checkout.minor === latest.minor + 1 && checkout.patch === 0;
  return patchBump || minorBump;
}

// A major release is not drift when the repository has declared that line. The 0.3.12-0.3.15
// incident this gate exists for was SILENT divergence; an announced major is the opposite of
// silent. An UNDECLARED major still fails, which is the half that must never be lost.
function isDeclaredMajorStep(checkout, latest, declaredLine) {
  return (
    declaredLine !== undefined &&
    checkout.major === latest.major + 1 &&
    checkout.minor === 0 &&
    checkout.patch === 0 &&
    declaredLine === `${String(checkout.major)}.${String(checkout.minor)}`
  );
}

function checkoutDiverges(checkoutVersion, latestVersion, declaredLine) {
  const checkout = parseVersion(checkoutVersion);
  const latest = parseVersion(latestVersion);
  if (checkout === undefined || latest === undefined) return true;
  if (sameVersion(checkout, latest)) return false;
  if (isDeclaredMajorStep(checkout, latest, declaredLine)) return false;
  return !isExactlyOneStepAhead(checkout, latest);
}

function parsedJson(result) {
  if (result?.error !== undefined || result?.status !== 0) return undefined;
  try {
    return JSON.parse(String(result.stdout ?? ""));
  } catch {
    return undefined;
  }
}

function readNpmLatest({ packageName, registry, rows, runNpm }) {
  // `--prefer-online` bypasses npm's Cloudflare CDN cache (max-age=300 on registry.npmjs.org) that
  // serves the pre-publish packument for up to ~5 minutes after our own publish. Without it, the
  // in-job alignment check runs right after a fresh publish and reads the previous latest — the
  // v1.0.2 publish incident turned the deployment page red for this exact reason.
  const result = runNpm([
    "view",
    packageName,
    "dist-tags",
    "--json",
    "--prefer-online",
    "--registry",
    registry,
  ]);
  const parsed = parsedJson(result);
  const latest = isRecord(parsed) ? parsed.latest : undefined;
  if (typeof latest !== "string" || latest.length === 0) {
    rows.push({ source: "npm latest dist-tag", value: UNREADABLE });
    return undefined;
  }
  rows.push({ source: "npm latest dist-tag", value: latest });
  return latest;
}

function readTags({ rows, runGit }) {
  const result = runGit(["tag", "--list", "v*"]);
  if (result?.error !== undefined || result?.status !== 0) {
    rows.push({ source: "newest tag", value: UNREADABLE });
    return undefined;
  }
  const tags = String(result.stdout ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const newest = tags
    .map((tag) => ({ tag, version: parseVersion(tag) }))
    .filter((entry) => entry.version !== undefined)
    .reduce((best, entry) => {
      if (best === undefined) return entry;
      const cmp =
        entry.version.major - best.version.major ||
        entry.version.minor - best.version.minor ||
        entry.version.patch - best.version.patch;
      return cmp > 0 ? entry : best;
    }, undefined);
  rows.push({ source: "newest tag", value: newest?.tag ?? "(none)" });
  return { newestTag: newest?.tag, tags };
}

function readGithubLatestRelease({ repository, rows, runGh }) {
  const result = runGh(["api", `repos/${repository}/releases/latest`]);
  const parsed = parsedJson(result);
  const tagName = isRecord(parsed) ? parsed.tag_name : undefined;
  if (typeof tagName !== "string" || tagName.length === 0) {
    rows.push({ source: "GitHub Latest release", value: UNREADABLE });
    return undefined;
  }
  rows.push({ source: "GitHub Latest release", value: tagName });
  return tagName;
}

// An unreadable or non-list payload is not an answer; an empty list is one: no deployment exists.
function readNewestDeployment({ repository, rows, runGh }) {
  const result = runGh([
    "api",
    `repos/${repository}/deployments?environment=${NPM_PUBLISH_ENVIRONMENT}&per_page=1`,
  ]);
  const parsed = parsedJson(result);
  if (!Array.isArray(parsed)) {
    rows.push({ source: "newest npm-publish deployment", value: UNREADABLE });
    return { answered: false, ref: undefined };
  }
  const ref = isRecord(parsed[0]) ? parsed[0].ref : undefined;
  const named = typeof ref === "string" && ref.length > 0;
  rows.push({ source: "newest npm-publish deployment", value: named ? ref : "(none)" });
  return { answered: true, ref: named ? ref : undefined, sha: parsed[0]?.sha };
}

// A newer tag can exist while the expected one is still present — a stray or premature tag push
// — so this checks BOTH "does the expected tag exist" and "is it the newest one", not just
// existence (issue #3252 review finding).
function tagFailures({ expectedTag, latest, newestTag, tags }) {
  if (tags === undefined) return ["tag list could not be read."];
  if (expectedTag === undefined) return [];
  if (!tags.includes(expectedTag)) {
    return [`tag ${expectedTag} does not exist (npm latest is ${latest}).`];
  }
  if (newestTag !== expectedTag) {
    return [`newest tag is ${newestTag}, expected ${expectedTag} (a newer tag already exists).`];
  }
  return [];
}

function githubLatestReleaseFailures({ expectedTag, githubLatestTag }) {
  if (githubLatestTag === undefined) return ["GitHub Latest release could not be read."];
  if (expectedTag !== undefined && githubLatestTag !== expectedTag) {
    return [`GitHub Latest release is ${githubLatestTag}, expected ${expectedTag}.`];
  }
  return [];
}

function deploymentFailures({ deployment, expectedTag }) {
  if (!deployment.answered) return [`no ${NPM_PUBLISH_ENVIRONMENT} deployment could be read.`];
  if (deployment.ref === undefined) return [`no ${NPM_PUBLISH_ENVIRONMENT} deployment exists.`];
  if (expectedTag !== undefined && deployment.ref !== expectedTag) {
    return [
      `newest ${NPM_PUBLISH_ENVIRONMENT} deployment ref is ${deployment.ref}, expected ${expectedTag} (stale deployment record).`,
    ];
  }
  return [];
}

// Always evaluates every source's own readability independent of whether any other source
// (including npm latest itself) was readable — two sources can be broken at once, and the gate's
// whole reason to exist is to say so, not to report only the first thing it noticed (issue #3252
// review finding: an unreadable npm latest previously masked a simultaneously unreadable
// GitHub Latest release from the failures list, even though `rows` already showed both).
function evaluateAgainstLatest({ deployment, githubLatestTag, latest, newestTag, tags }) {
  const expectedTag = latest === undefined ? undefined : `v${latest}`;
  return [
    ...(latest === undefined ? ["npm latest dist-tag could not be read."] : []),
    ...tagFailures({ expectedTag, latest, newestTag, tags }),
    ...githubLatestReleaseFailures({ expectedTag, githubLatestTag }),
    ...deploymentFailures({ deployment, expectedTag }),
  ];
}

// A single signed predecessor in Latest is the sole permissible gap.
function observeVisibilityGap(facts, sources) {
  const {
    observePortable,
    checkoutVersion,
    latest,
    failures,
    newestTag,
    githubLatestTag,
    tags,
    rows,
  } = facts;
  if (
    !observePortable ||
    checkoutVersion !== latest ||
    failures.length !== 1 ||
    !githubLatestTag ||
    !tags?.includes(githubLatestTag)
  )
    return undefined;
  if (failures[0] !== githubLatestReleaseFailures({ expectedTag: newestTag, githubLatestTag })[0])
    return undefined;
  try {
    const until = observePortable({
      ...sources,
      tag: newestTag,
      latest,
      previous: githubLatestTag,
    });
    if (!Number.isFinite(Date.parse(until))) throw new Error("invalid portable expiry");
    return { aligned: false, pendingUntil: until, rows, unanswered: [], failures: [] };
  } catch (error) {
    failures.push("portable delivery has no verified live wait: " + error.message);
    return undefined;
  }
}

/**
 * @param packageName      npm package name of the checkout
 * @param checkoutVersion  root package.json version of the checkout
 * @param repository       `owner/repo`
 * @param registry         npm registry URL
 * @param runGit, runGh, runNpm  (args) => {status, stdout, stderr, error} seams
 * @returns { aligned, rows, failures }
 */
export function checkReleaseAlignment({
  checkoutVersion,
  packageName,
  registry,
  repository,
  runGh,
  runGit,
  runNpm,
  observePortable,
  readReleaseLine = declaredReleaseLine,
}) {
  const rows = [{ source: "checkout version", value: checkoutVersion }];

  const latest = readNpmLatest({ packageName, registry, rows, runNpm });
  const { newestTag, tags } = readTags({ rows, runGit }) ?? {};
  const githubLatestTag = readGithubLatestRelease({ repository, rows, runGh });
  const deployment = readNewestDeployment({ repository, rows, runGh });

  const failures = evaluateAgainstLatest({
    deployment,
    githubLatestTag,
    latest,
    newestTag,
    tags,
  });
  if (latest !== undefined && checkoutDiverges(checkoutVersion, latest, readReleaseLine())) {
    failures.push(
      `checkout version ${checkoutVersion} diverges from npm latest ${latest} ` +
        "(must equal it, be exactly one patch/minor release ahead, or be the major release its " +
        "line declares).",
    );
  }

  const since = observeVisibilityGap(
    { observePortable, checkoutVersion, latest, failures, newestTag, githubLatestTag, tags, rows },
    { repository, packageName, registry, runGit, runNpm, runGh, deploymentSha: deployment.sha },
  );
  if (since) return since;
  const unanswered = rows.filter((row) => row.value === UNREADABLE).map((row) => row.source);
  return { aligned: failures.length === 0, failures, rows, unanswered };
}

export function releaseAlignmentExitCode(result) {
  if (result.pendingUntil) return 3;
  if (result.aligned) return 0;
  return result.unanswered.length > 0 ? 2 : 1;
}

export function printAlignmentReport(result, { log = console.log, logError = console.error } = {}) {
  log("release-alignment: source -> value");
  const width = Math.max(...result.rows.map((row) => row.source.length));
  for (const row of result.rows) {
    log(`  ${row.source.padEnd(width)}  ${row.value}`);
  }
  if (result.pendingUntil) {
    log(
      "release-alignment: WAIT - verified npm is live, portable assembly is active until " +
        result.pendingUntil,
    );
    return;
  }
  if (result.aligned) {
    log(
      "release-alignment: PASS - version, tag, GitHub Latest release, npm latest, and the " +
        "deployment record agree.",
    );
    return;
  }
  logError("release-alignment: FAIL");
  for (const failure of result.failures) {
    logError(`  - ${failure}`);
  }
}

/** Exported for the hermetic suite: the real seam must hold a full GitHub API page. */
export function spawnResult(command, args) {
  return spawnSync(command, args, { encoding: "utf8", maxBuffer: HOST_COMMAND_MAX_BUFFER_BYTES });
}

function realSeams() {
  return {
    observePortable: (facts) =>
      pendingDeadline({ ...facts, drafts: process.env.KEIKO_VISIBLE_DRAFTS }),
    runGh: (args) => spawnResult(resolveHostExecutable("gh"), args),
    runGit: (args) => spawnResult(resolveHostExecutable("git"), args),
    runNpm: (args) => {
      const npm = hostNpmInvocation(resolveHostExecutable("npm"));
      return spawnResult(npm.command, [...npm.args, ...args]);
    },
  };
}

export function runReleaseAlignment({
  env,
  manifest,
  seams,
  log = console.log,
  logError = console.error,
}) {
  const repository = resolveGithubRepository({ env, runGit: seams.runGit });
  if (repository === undefined) {
    logError("release-alignment: could not determine GitHub repository.");
    return 2;
  }
  const result = checkReleaseAlignment({
    checkoutVersion: manifest.version,
    packageName: manifest.name,
    registry: env.KEIKO_REGISTRY_URL ?? "https://registry.npmjs.org/",
    repository,
    observePortable: seams.observePortable,
    runGh: seams.runGh,
    runGit: seams.runGit,
    runNpm: seams.runNpm,
    ...(seams.readReleaseLine === undefined ? {} : { readReleaseLine: seams.readReleaseLine }),
  });
  printAlignmentReport(result, { log, logError });
  return releaseAlignmentExitCode(result);
}

if (isMainModule(import.meta.url)) {
  process.exit(
    runReleaseAlignment({
      env: process.env,
      manifest: readJsonFile(resolve(moduleRoot, "package.json")),
      seams: realSeams(),
    }),
  );
}
