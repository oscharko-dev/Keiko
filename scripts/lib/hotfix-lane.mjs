// The hotfix lane (docs/qa/hotfix-lane.md): a same-repository pull request from a `hotfix/` branch
// to `dev` may carry only the fix and the version cut. Such a change is proven by the lean lane
// instead of the full matrix: Core quality (typecheck, verify:generated and every repository gate)
// without the whole-repository lint job, the lint of the changed files, the tests
// related to them, the macOS proof, the Windows install smoke and every security gate.
//
// Every decision here is pure and fails closed: a path the allowlist does not name, a manifest that
// changes more than versions, or anything unreadable refuses the lane. A refused hotfix branch fails
// CI with the refused paths; it never falls back to a silently lean run.

import { isDeepStrictEqual } from "node:util";

const HOTFIX_BRANCH_PREFIX = "hotfix/";

/** The jobs the full matrix runs and the hotfix lane does not. docs/qa/hotfix-lane.md says why. */
export const HOTFIX_SKIPPED_JOB_NAMES = Object.freeze([
  "Repository lint (1/2)",
  "Repository lint (2/2)",
  "Coverage suite (keiko-ui)",
  "Coverage and SonarCloud",
  "Coverage shard (packages 1/6)",
  "Coverage shard (packages 2/6)",
  "Coverage shard (packages 3/6)",
  "Coverage shard (packages 4/6)",
  "Coverage shard (packages 5/6)",
  "Coverage shard (packages 6/6)",
  "Coverage shard (scripts 1/3)",
  "Coverage shard (scripts 2/3)",
  "Coverage shard (scripts 3/3)",
  "Firefox smoke (shard 1/2)",
  "Firefox smoke (shard 2/2)",
  "WebKit smoke (shard 1/2)",
  "WebKit smoke (shard 2/2)",
]);

/** The name of the job that proves a hotfix; a run that lacks its success is no hotfix evidence. */
export const HOTFIX_LANE_JOB_NAME = "Hotfix lane";

/** The cross-platform legs a hotfix runs: the macOS proof and the Windows install smoke. */
export const HOTFIX_CROSS_PLATFORM_EXCLUDE = Object.freeze([
  Object.freeze({ os: "macos-latest", leg: "install" }),
  Object.freeze({ os: "macos-latest", leg: "install-optional" }),
  Object.freeze({ os: "windows-latest", leg: "full" }),
  Object.freeze({ os: "windows-latest", leg: "install-optional" }),
]);

export const FULL_CROSS_PLATFORM_EXCLUDE = Object.freeze([
  Object.freeze({ os: "macos-latest", leg: "install" }),
  Object.freeze({ os: "macos-latest", leg: "install-optional" }),
]);

const WORKSPACE_SOURCE = /^packages\/keiko-[a-z][a-z0-9-]*\/src\/[^\0]+$/u;
const WORKSPACE_MANIFEST = /^packages\/keiko-[a-z][a-z0-9-]*\/package\.json$/u;
const ROOT_TEST = /^tests\/(?!e2e\/|support\/|fixtures\/)[^\0]+\.test\.ts$/u;
const ROOT_SOURCE = /^src\/[^\0]+$/u;
// Prose, and files a generator derives in full (verify:generated fails on any hand edit). Other
// files under docs/ hold gate data (baselines, registers, pins) and need the full matrix.
const DOCUMENTATION = /^docs\/[^\0]+\.md$/u;
const GENERATED_DOCUMENT = /^docs\/[^\0]+\.generated\.[a-z]+$/u;
const DESIGN_SYSTEM = /^design-system\/[^\0]+\.(?:html|css|md|svg|png|js)$/u;
const RELEASE_CUT_FILES = new Set(["CHANGELOG.md", "release-impact.catalog.json"]);
const ADMITTED_PATHS = [
  (path) => WORKSPACE_SOURCE.test(path),
  (path) => ROOT_SOURCE.test(path),
  (path) => ROOT_TEST.test(path),
  (path) => DOCUMENTATION.test(path),
  (path) => GENERATED_DOCUMENT.test(path),
  (path) => DESIGN_SYSTEM.test(path),
  (path) => RELEASE_CUT_FILES.has(path),
];
// Release-cut evidence a hotfix may renew: only its measured or counted values may move, never a
// budget, a floor or the harness that measures it.
const COVERAGE_BASELINE = "docs/qa/package-coverage-baseline.json";
const PERF_EVIDENCE = /^docs\/release\/[a-z0-9-]+-perf-evidence\.json$/u;
// A key that names a policy value; everything below such a key is policy too. A bare `minimum` or
// `maximum` is a measured extreme of the samples, not a limit, so it may move; `maximumP95Ms` and the
// like name a budget and may not.
const GATE_KEY = /budget|threshold|floor|ceiling|limit|harness|^minimum.|^maximum./iu;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/u;
const INTERNAL_RANGE = /^[~^]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const VERSION_MANIFESTS = new Set(["package.json", "package-lock.json"]);
const INTERNAL_PACKAGE = "@oscharko-dev/";
const DEPENDENCY_MAPS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

/**
 * Whether the pull request asks for the hotfix lane. Only a same-repository head may: a fork can
 * name any branch, and it never reaches the release.
 * @param {{ headRef?: unknown, headRepository?: unknown, repository?: unknown, baseRef?: unknown }} event
 * @returns {boolean}
 */
export function requestsHotfixLane({ headRef, headRepository, repository, baseRef }) {
  return (
    typeof headRef === "string" &&
    headRef.startsWith(HOTFIX_BRANCH_PREFIX) &&
    headRef.length > HOTFIX_BRANCH_PREFIX.length &&
    baseRef === "dev" &&
    typeof repository === "string" &&
    repository.length > 0 &&
    headRepository === repository
  );
}

/**
 * A manifest is a version cut when nothing but versions changed: its own `version`, an internal
 * `@oscharko-dev/*` pin, and in the lockfile the version of the root and of a workspace entry.
 * Any third-party dependency, script, field or lockfile resolution change refuses the lane.
 * @param {string} path
 * @param {string} baseText
 * @param {string} headText
 * @returns {boolean}
 */
export function isVersionOnlyManifestChange(path, baseText, headText) {
  let base;
  let head;
  try {
    base = JSON.parse(baseText);
    head = JSON.parse(headText);
  } catch {
    return false;
  }
  const lockfile = path === "package-lock.json";
  return isDeepStrictEqual(withoutVersions(base, lockfile), withoutVersions(head, lockfile));
}

function withoutVersions(manifest, lockfile) {
  if (!isRecord(manifest)) return manifest;
  const copy = withoutOwnVersion(manifest);
  if (lockfile && isRecord(copy.packages)) {
    copy.packages = Object.fromEntries(
      Object.entries(copy.packages).map(([key, entry]) => [
        key,
        isWorkspaceLockEntry(key) ? withoutOwnVersion(entry) : withoutInternalPins(entry),
      ]),
    );
  }
  return withoutInternalPins(copy);
}

function isWorkspaceLockEntry(key) {
  return key === "" || /^packages\/keiko-[a-z][a-z0-9-]*$/u.test(key);
}

function withoutOwnVersion(entry) {
  if (!isRecord(entry)) return entry;
  const rest = { ...entry };
  delete rest.version;
  return withoutInternalPins(rest);
}

function withoutInternalPins(entry) {
  if (!isRecord(entry)) return entry;
  const copy = { ...entry };
  for (const map of DEPENDENCY_MAPS) {
    if (!isRecord(copy[map])) continue;
    copy[map] = Object.fromEntries(
      Object.entries(copy[map]).map(([name, range]) => [
        name,
        name.startsWith(INTERNAL_PACKAGE) && INTERNAL_RANGE.test(String(range))
          ? "<internal>"
          : range,
      ]),
    );
  }
  return copy;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether only derived values of a release-cut evidence file moved: the coverage baseline's
 * per-package `files` counts, or a performance evidence file's measurements. A changed floor,
 * budget, harness digest or structure refuses it.
 * @param {string} path
 * @param {string} baseText
 * @param {string} headText
 * @returns {boolean}
 */
export function isDerivedOnlyEvidenceChange(path, baseText, headText) {
  let base;
  let head;
  try {
    base = JSON.parse(baseText);
    head = JSON.parse(headText);
  } catch {
    return false;
  }
  const rule =
    path === COVERAGE_BASELINE
      ? { inherits: () => false, keep: (key) => key !== "files" }
      : { inherits: (key) => GATE_KEY.test(key), keep: (key) => GATE_KEY.test(key) };
  return isDeepStrictEqual(gateValues(base, rule), gateValues(head, rule));
}

/** The structure of `value` with every leaf a gate does not read replaced by a marker. */
function gateValues(value, rule, key = "", inGate = false) {
  if (Array.isArray(value)) return value.map((entry) => gateValues(entry, rule, key, inGate));
  if (isRecord(value)) {
    const below = inGate || rule.inherits(key);
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name, gateValues(entry, rule, name, below)]),
    );
  }
  return inGate || rule.keep(key) ? value : "<derived>";
}

/**
 * Why one change may not travel in a hotfix, or `undefined` when it may.
 * @param {{ path: string, status: string }} change
 * @param {{ versionOnly: (path: string) => boolean, derivedOnly: (path: string) => boolean }} inspect
 * @returns {string | undefined}
 */
export function hotfixRefusal({ path, status }, inspect) {
  if (status === "D" && TEST_FILE.test(path)) return "a hotfix may not delete a test";
  if (WORKSPACE_MANIFEST.test(path) || VERSION_MANIFESTS.has(path)) {
    return inspect.versionOnly(path) ? undefined : "a manifest may change only versions";
  }
  if (path === COVERAGE_BASELINE || PERF_EVIDENCE.test(path)) {
    return inspect.derivedOnly(path) ? undefined : "evidence may renew only measured values";
  }
  if (ADMITTED_PATHS.some((admits) => admits(path))) return undefined;
  return broadChangeReason(path);
}

function broadChangeReason(path) {
  if (path.startsWith(".github/"))
    return "workflows and repository automation need the full matrix";
  if (path.startsWith("scripts/") || path.startsWith(".githooks/")) {
    return "tooling needs the full matrix";
  }
  if (path.startsWith("docs/") || path.startsWith("design-system/")) {
    return "gate data under docs/ needs the full matrix";
  }
  return "outside the fix and the version cut";
}

/**
 * The lane verdict for one change set.
 * @param {readonly { path: string, status: string }[]} changes
 * @param {{ versionOnly: (path: string) => boolean, derivedOnly: (path: string) => boolean }} inspect
 * @returns {{ admitted: true } | { admitted: false, refused: { path: string, reason: string }[] }}
 */
export function classifyHotfixChange(changes, inspect) {
  if (changes.length === 0) {
    return { admitted: false, refused: [{ path: "(none)", reason: "an empty change set" }] };
  }
  const refused = [];
  for (const change of changes) {
    const reason = hotfixRefusal(change, inspect);
    if (reason !== undefined) refused.push({ path: change.path, reason });
  }
  return refused.length === 0 ? { admitted: true } : { admitted: false, refused };
}

/**
 * Lint and test inputs of the lane: the changed code files that still exist.
 * @param {readonly string[]} paths
 * @param {(path: string) => boolean} exists
 * @returns {{ lint: string[], related: string[] }}
 */
export function hotfixLaneInputs(paths, exists) {
  const code = paths.filter((path) => /\.(?:[cm]?[jt]sx?)$/u.test(path) && exists(path));
  return { lint: code, related: code };
}
