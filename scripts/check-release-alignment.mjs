#!/usr/bin/env node
// Release-alignment gate (issue #3252).
//
// The owner's instruction after the 0.3.12-0.3.15 incident: version, tag, GitHub Latest release,
// npm `latest`, and the `npm-publish` deployment record must never diverge silently again. Those
// releases published through the governed-container path, which creates no GitHub deployment, so
// the Deployments panel kept showing v0.3.11 while npm `latest` was already 0.3.15 — nothing ever
// read all five sources together and said so.
//
// On a single channel, GitHub Latest, npm latest, the highest stable tag and the
// deployment must agree. During a split, check that same predecessor against
// every other stable tag, then independently verify next's release and deployment.
// Missing facts keep the gate closed.
//
// Exported as `checkReleaseAlignment(seams)` so scripts/__tests__ can drive it hermetically, and
// so scripts/release-publish.mjs can call it at the end of a real stable publish without a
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

import { publicationChannel } from "./lib/release-channel.mjs";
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
const SKIPPED_VERSIONS_PATH = "docs/release/skipped-versions.json";
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u;

// A number the repository deliberately never published. Each one needs its reason here: its tag is
// then no release, and the next cut may step over it. Anything not listed stays a divergence.
export function declaredSkippedVersions(
  read = () => readFileSync(resolve(moduleRoot, SKIPPED_VERSIONS_PATH), "utf8"),
) {
  return JSON.parse(read()).versions.map(({ version, reason }) => {
    if (!EXACT_VERSION.test(String(version)) || String(reason ?? "").trim() === "") {
      throw new Error(`${SKIPPED_VERSIONS_PATH}: every entry needs a version and a reason.`);
    }
    return version;
  });
}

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

function compareVersions(left, right) {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

// With two channels, the measure is the newest version either of them publishes.
function newestPublished(latest, next) {
  const latestVersion = parseVersion(latest);
  const nextVersion = parseVersion(next);
  if (nextVersion && latestVersion && compareVersions(nextVersion, latestVersion) > 0) {
    return { channel: "next", name: next, version: nextVersion };
  }
  return { channel: "latest", name: latest, version: latestVersion };
}

function followsNewest(checkout, newest, { skipped, declaredLine }) {
  const chain = skipped
    .map(parseVersion)
    .sort(compareVersions)
    .reduce(
      (bases, version) =>
        isExactlyOneStepAhead(version, bases.at(-1)) ? [...bases, version] : bases,
      [newest],
    );
  return chain.some(
    (base) =>
      isExactlyOneStepAhead(checkout, base) || isDeclaredMajorStep(checkout, base, declaredLine),
  );
}

// Equal to either published head, a maintenance patch on latest, or the next cut after the newest.
function checkoutDiverges(checkoutVersion, latestVersion, newest, register) {
  const checkout = parseVersion(checkoutVersion);
  const latest = parseVersion(latestVersion);
  if (checkout === undefined || latest === undefined) return true;
  if (sameVersion(checkout, latest) || sameVersion(checkout, newest)) return false;
  if (checkout.minor === latest.minor && isExactlyOneStepAhead(checkout, latest)) return false;
  return !followsNewest(checkout, newest, register);
}

function versionFailures({ latest, next, checkoutVersion, skipped, declaredLine }) {
  const failures = Object.entries({ latest, next })
    .filter(([, version]) => skipped.includes(version))
    .map(
      ([channel, version]) =>
        `npm ${channel} names ${version}, which is declared as a skipped version.`,
    );
  if (latest === undefined) return failures;
  const newest = newestPublished(latest, next);
  const register = { skipped, declaredLine };
  if (checkoutDiverges(checkoutVersion, latest, newest.version, register)) {
    failures.push(
      `checkout version ${checkoutVersion} diverges from npm ${newest.channel} ${newest.name} ` +
        "(must equal it, be exactly one patch/minor release ahead, or be the major release its " +
        "line declares).",
    );
  }
  return failures;
}

function parsedJson(result) {
  if (result?.error !== undefined || result?.status !== 0) return undefined;
  try {
    return JSON.parse(String(result.stdout ?? ""));
  } catch {
    return undefined;
  }
}

function readNpmChannels({ packageName, registry, rows, runNpm }) {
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
  return parsed;
}

function readTags({ rows, runGit, skipped }) {
  const result = runGit(["tag", "--list", "v*"]);
  if (result?.error !== undefined || result?.status !== 0) {
    rows.push({ source: "newest tag", value: UNREADABLE });
    return undefined;
  }
  const tags = String(result.stdout ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !skipped.includes(line.replace(/^v/u, "")));
  const newest = greatestTag(tags);
  rows.push({ source: "newest tag", value: newest ?? "(none)" });
  return { newestTag: newest, tags };
}

function greatestTag(tags) {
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
  return newest?.tag;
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
function readNewestDeployment({ repository, rows, runGh, ref: requested }) {
  const filter = requested ? "&ref=" + encodeURIComponent(requested) : "";
  const source = requested
    ? "npm-publish deployment for " + requested
    : "newest npm-publish deployment";
  const result = runGh([
    "api",
    `repos/${repository}/deployments?environment=${NPM_PUBLISH_ENVIRONMENT}&per_page=1${filter}`,
  ]);
  const parsed = parsedJson(result);
  if (!Array.isArray(parsed)) {
    rows.push({ source, value: UNREADABLE });
    return { answered: false, ref: undefined };
  }
  const ref = isRecord(parsed[0]) ? parsed[0].ref : undefined;
  const named = typeof ref === "string" && ref.length > 0;
  rows.push({ source, value: named ? ref : "(none)" });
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

function checkNextRelease(input, tag) {
  const { repository, runGh, rows } = input;
  const result = parsedJson(runGh(["api", `repos/${repository}/releases/tags/${tag}`]));
  rows.push({ source: "GitHub next release", value: result?.tag_name ?? UNREADABLE });
  if (result?.tag_name !== tag || result.draft !== false || result.prerelease !== false)
    return ["Missing public stable GitHub release for next " + tag + "."];
  return [];
}

// A maintenance checkout must keep its own append-only catalog free of
// future entries. Read a higher cut's reviewed row from its exact release tag.
function taggedDecision({ runGit, packageName }, tag) {
  const snapshot = parsedJson(
    runGit(["show", "refs/tags/" + tag + ":release-impact.catalog.json"]),
  );
  const manifest = { name: packageName, version: tag.slice(1) };
  publicationChannel(snapshot?.entries ?? [], manifest, "next");
}

function needsTaggedCatalog(input, tag) {
  return (
    input.tags.includes(tag) &&
    input.channels.length > 0 &&
    /^v\d+[.]\d+[.]\d+$/u.test(tag) &&
    tag === input.newestTag &&
    tag !== "v" + input.channelsOnNpm?.latest &&
    tag !== "v" + input.checkoutVersion
  );
}

function isolatedTags(input) {
  const { channels, packageName, tags, channelsOnNpm } = input;
  const isolated = new Set();
  for (const entry of channels) {
    if (entry.publicationChannel !== "next" || !tags.includes(entry.releaseTag)) continue;
    const manifest = { name: packageName, version: entry.packageVersion };
    publicationChannel(channels, manifest, "next");
    isolated.add(entry.releaseTag);
  }
  const tag = "v" + channelsOnNpm?.next;
  if (!isolated.has(tag) && needsTaggedCatalog(input, tag)) {
    taggedDecision(input, tag);
    isolated.add(tag);
  }
  return isolated;
}

function promoted(tag, channels) {
  const latest = parseVersion(channels?.latest);
  const target = parseVersion(tag);
  if (!target || !latest) return false;
  const order =
    latest.major - target.major || latest.minor - target.minor || latest.patch - target.patch;
  return order > 0 || (order === 0 && channels.latest === channels.next);
}

function alignmentFacts(input) {
  const { channelsOnNpm, tags, checkoutVersion, publishedChannel } = input;
  const failures = [];
  if (publishedChannel && channelsOnNpm?.[publishedChannel] !== checkoutVersion)
    failures.push("Published channel does not match the checkout.");
  const isolated = isolatedTags(input);
  const expected = greatestTag([...isolated]);
  if (!expected) {
    if (publishedChannel === "next") failures.push("Missing declared next tag.");
    return { failures };
  }
  // After the owner promotes the same bytes, both public Latest pointers,
  // the newest deployment and the ordinary tag order must agree again.
  if (publishedChannel !== "next" && promoted(expected, channelsOnNpm)) return { failures };
  return splitFacts({ tags, expected, failures, channelsOnNpm });
}

function splitFacts({ tags, expected, failures, channelsOnNpm }) {
  // A promoted predecessor keeps its original next decision in the immutable
  // catalog. Only the active next tag can sit outside ordinary version order.
  const ordinary = greatestTag(tags.filter((tag) => tag !== expected));
  if (!ordinary) failures.push("Missing ordinary stable predecessor.");
  if (expected !== "v" + channelsOnNpm?.next || channelsOnNpm?.latest === channelsOnNpm?.next)
    failures.push("npm next must name the declared isolated version.");
  return { expected, ordinary, failures };
}

function splitAlignment(input) {
  const { channelsOnNpm, repository, rows, runGh, deployment } = input;
  const { failures, expected, ordinary } = alignmentFacts(input);
  if (!expected || !ordinary) return { failures, deployment, newestTag: input.newestTag };
  rows.push({ source: "npm next dist-tag", value: channelsOnNpm?.next ?? UNREADABLE });
  const visibility = checkNextRelease(input, expected);
  const other = deployment.ref === expected ? ordinary : expected;
  const additional = readNewestDeployment({ repository, rows, runGh, ref: other });
  failures.push(...deploymentFailures({ deployment: additional, expectedTag: other }));
  if (deployment.ref !== expected && deployment.ref !== ordinary)
    failures.push("Newest deployment matches neither public channel.");
  return {
    failures,
    visibility,
    expected,
    newestTag: ordinary,
    deployment: deployment.ref === expected ? additional : deployment,
  };
}

function checkNextDraft(input, sources) {
  const { split, observePortable, checkoutVersion, githubLatestTag, rows, failures } = input;
  if (!split.visibility?.length) return undefined;
  if (
    !observePortable ||
    failures.length > 0 ||
    split.expected !== "v" + checkoutVersion ||
    sources.deploymentRef !== split.expected
  ) {
    failures.push(...split.visibility);
    return undefined;
  }
  try {
    const until = observePortable({
      ...sources,
      tag: split.expected,
      latest: checkoutVersion,
      previous: githubLatestTag,
    });
    if (!Number.isFinite(Date.parse(until))) throw new Error("invalid portable expiry");
    return { aligned: false, pendingUntil: until, rows, unanswered: [], failures: [] };
  } catch (error) {
    failures.push(...split.visibility, "No verified next delivery wait: " + error.message);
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
export function checkReleaseAlignment(input) {
  const {
    channels = [],
    publishedChannel,
    checkoutVersion,
    packageName,
    registry,
    repository,
    runGh,
    runGit,
    runNpm,
  } = input;
  const rows = [{ source: "checkout version", value: checkoutVersion }];

  const skipped = (input.readSkippedVersions ?? declaredSkippedVersions)();
  const channelsOnNpm = readNpmChannels({ packageName, registry, rows, runNpm });
  const latest = channelsOnNpm?.latest;
  const { newestTag, tags } = readTags({ rows, runGit, skipped }) ?? {};
  const githubLatestTag = readGithubLatestRelease({ repository, rows, runGh });
  const deployment = readNewestDeployment({ repository, rows, runGh });

  const split = splitAlignment({
    channels,
    packageName,
    channelsOnNpm,
    tags: tags ?? [],
    checkoutVersion,
    publishedChannel,
    repository,
    rows,
    runGh,
    deployment,
    newestTag,
    runGit,
  });
  return assessAlignment(
    {
      split,
      latest,
      next: channelsOnNpm?.next,
      skipped,
      tags,
      githubLatestTag,
      newestTag,
      rows,
      deployment,
    },
    input,
  );
}

function assessAlignment(state, input) {
  const { split, latest, tags, githubLatestTag } = state;
  const { checkoutVersion, readReleaseLine = declaredReleaseLine } = input;
  const failures = evaluateAgainstLatest({
    deployment: split.deployment,
    githubLatestTag,
    latest,
    newestTag: split.newestTag,
    tags,
  });
  failures.push(...split.failures);
  failures.push(
    ...versionFailures({
      latest,
      next: state.next,
      checkoutVersion,
      skipped: state.skipped,
      declaredLine: readReleaseLine(),
    }),
  );

  return draftOrResult({ ...state, failures }, input);
}
function draftOrResult(
  { split, latest, tags, githubLatestTag, rows, deployment, failures },
  input,
) {
  const {
    checkoutVersion,
    publishedChannel,
    observePortable,
    repository,
    packageName,
    registry,
    runGit,
    runNpm,
    runGh,
  } = input;
  const sources = { repository, packageName, registry, runGit, runNpm, runGh };
  const facts = { checkoutVersion, githubLatestTag, rows, failures };
  const waiting = checkNextDraft(
    { ...facts, split, observePortable: publishedChannel ? undefined : observePortable },
    { ...sources, deploymentSha: deployment.sha, deploymentRef: deployment.ref },
  );
  if (waiting) return waiting;
  const since = observeVisibilityGap(
    { ...facts, observePortable, latest, newestTag: split.newestTag, tags },
    { ...sources, deploymentSha: split.deployment.sha },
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
      "release-alignment: PASS - version, tags, published releases, npm channels and deployment " +
        "records agree.",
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
    channels:
      seams.channels ?? readJsonFile(resolve(moduleRoot, "release-impact.catalog.json")).entries,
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
