import { createHash } from "node:crypto";
import { matchesGlob, posix } from "node:path";
import { isBrowserEngineRelevantChange } from "./browser-engine-relevant-change.mjs";
import { isDocumentationOnlyChange } from "./documentation-only-change.mjs";
import { compareStrings } from "./compare-strings.mjs";

// The workspace graph comes from the immutable base checkout. Manifest and other
// tooling changes cannot narrow the scope of the run that introduces them.
const WORKSPACE = /^keiko-[a-z][a-z0-9-]*$/u;
const SOURCE = /^packages\/(keiko-[a-z][a-z0-9-]*)\/src\/([\w./-]+\.(?:ts|tsx))$/u;

// Reviewed presentation and pure value modules. A package name alone is insufficient:
// the editor and UI also own security, persistence, updater and data boundaries.
const SCOPABLE_SOURCES = new Map([
  [
    "keiko-editor",
    new Set([
      "components/EditorStatusBar.tsx",
      "components/EditorStatusBar.test.tsx",
      "components/status-bar.ts",
      "components/status-bar.test.ts",
      "layout.ts",
      "layout.test.ts",
      "languages.ts",
      "languages.test.ts",
      "monaco/language-inference.ts",
      "monaco/language-inference.test.ts",
      "position-adapters.ts",
      "position-adapters.test.ts",
      "range.ts",
      "range.test.ts",
    ]),
  ],
  [
    "keiko-ui",
    new Set([
      "app/components/desktop/widgets/cards/EditorBreadcrumbBar.tsx",
      "app/components/desktop/widgets/cards/EditorBreadcrumbBar.test.tsx",
      "app/components/desktop/widgets/cards/EditorOutlinePanel.tsx",
      "app/components/desktop/widgets/cards/EditorOutlinePanel.test.tsx",
      "app/components/desktop/widgets/cards/editorOutlineModel.ts",
      "app/components/desktop/widgets/cards/editorOutlineModel.test.ts",
    ]),
  ],
]);

// Give the consumer guard a snapshot. Mutating it must never change the selector.
export function scopedSourcePaths() {
  return [...SCOPABLE_SOURCES].flatMap(([directory, paths]) =>
    [...paths].map((path) => `packages/${directory}/src/${path}`),
  );
}

// The same immutable-base plan decides which producers an undeclared edge could affect.
export function isScopableWorkspace(directory) {
  return SCOPABLE_SOURCES.has(directory);
}

const VITEST_CONFIG = /^packages\/[^/]+\/vitest(?:\.[\w-]+)*\.config\.[cm]?[jt]s$/u;

// Tests, their folders, and helper files named for test support or test fixtures.
const TEST_CODE = [
  VITEST_CONFIG,
  /\/vitest\.setup\.[cm]?[jt]sx?$/u,
  /\.test\.|\/(?:tests?|__tests__|test-support|testing)\//u,
  /(?:\/|[.-])test-(?:support|fixtures|helpers?)\.|\/(?:_support|testing)\./u,
];

export function isTestCode(path) {
  return TEST_CODE.some((kind) => kind.test(path));
}

// A test can load a package by its public name or walk to a sibling source file.
// Keep these edges out of the production manifests and in the same transitive closure.
const TEST_IMPORT =
  /\b(?:from|import|require)\s*(?:\(\s*)?(?:\/\*[^]*?\*\/\s*)?["'`]([^"'`\s]+)["'`]/gu;

function importedWorkspace(path, specifier, names) {
  if (specifier.startsWith(".")) {
    const target = posix.join(posix.dirname(path), specifier);
    return /^packages\/([^/]+)(?:\/|$)/u.exec(target)?.[1];
  }
  const parts = specifier.split("/");
  return names.get(specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
}

// A Vitest alias may use a path constant instead of an import. Read the config as
// data so dependency discovery never executes plugins.
function addAliasConsumers(consumers, reader, code) {
  for (const [target] of code.matchAll(/\bkeiko-[a-z][a-z0-9-]*\b/gu)) {
    if (target !== reader) consumers.get(target)?.add(reader);
  }
}

function addTestConsumers(consumers, names, files) {
  for (const { path, source } of files) {
    const reader = path.split("/")[1];
    if (!consumers.has(reader) || !isTestCode(path)) continue;
    const code = source();
    if (VITEST_CONFIG.test(path)) addAliasConsumers(consumers, reader, code);
    for (const [, specifier] of code.matchAll(TEST_IMPORT)) {
      const dependency = importedWorkspace(path, specifier, names);
      if (dependency !== reader) consumers.get(dependency)?.add(reader);
    }
  }
}

export function workspaceGraph(workspaces, files = []) {
  const names = new Map();
  for (const [directory, manifest] of workspaces) {
    if (
      !WORKSPACE.test(directory) ||
      typeof manifest.name !== "string" ||
      names.has(manifest.name) ||
      [...names.values()].includes(directory)
    ) {
      throw new Error("Unrecognized or duplicate workspace");
    }
    names.set(manifest.name, directory);
  }
  if (names.size === 0) throw new Error("No workspaces found");
  const consumers = reverseDependencies(workspaces, names);
  addTestConsumers(consumers, names, files);
  return consumers;
}

function reverseDependencies(workspaces, names) {
  const consumers = new Map([...names.values()].map((directory) => [directory, new Set()]));
  for (const [directory, { internalDeps }] of workspaces) {
    for (const dependency of internalDeps) consumers.get(names.get(dependency))?.add(directory);
  }
  return consumers;
}

/** Full Vitest coverage is independent of the platform classifiers in ADR-0178.
 * Only leave those verdicts in place for known documentation or back-end source.
 * Uncertain inputs and repository-wide controls still force every lane. */
export function keepPlatformClassification(graph, paths) {
  if (isDocumentationOnlyChange(paths)) return true;
  if (isBrowserEngineRelevantChange(paths)) return false;
  return paths.every(
    (path) => isDocumentationOnlyChange([path]) || graph.has(SOURCE.exec(path)?.[1]),
  );
}

/** The producer and every consumer use the same ordered package plan. */
export function testPlanScope(packages) {
  return packages === null
    ? "full"
    : createHash("sha256").update(JSON.stringify(packages)).digest("hex");
}

export function selectPackages(graph, paths) {
  if (paths.length === 0) return null;
  const selected = new Set();
  for (const path of paths) {
    const [, directory, source] = SOURCE.exec(path) ?? [];
    if (!graph.has(directory) || !SCOPABLE_SOURCES.get(directory)?.has(source)) return null;
    selected.add(directory);
  }
  // Iterating the set visits newly added consumers too, including when a graph has cycles.
  for (const directory of selected) {
    for (const consumer of graph.get(directory)) selected.add(consumer);
  }
  return [...selected].sort(compareStrings);
}

/** The empty environment value is the full plan, including on an older base. */
export function coverageSelection(value = process.env.KEIKO_CI_TEST_PACKAGES ?? "") {
  if (value === "") return null;
  const packages = JSON.parse(value);
  if (
    !Array.isArray(packages) ||
    packages.length === 0 ||
    !packages.every((name) => typeof name === "string" && WORKSPACE.test(name)) ||
    new Set(packages).size !== packages.length
  ) {
    throw new Error("Invalid CI coverage selection");
  }
  return packages;
}

export function selectLcovReports(paths, selection) {
  if (selection === null) return paths;
  const reports = ["coverage/packages/lcov.info"];
  if (selection.includes("keiko-ui")) reports.push("packages/keiko-ui/coverage/lcov.info");
  if (reports.some((path) => !paths.includes(path))) {
    throw new Error("Declared LCOV reports do not cover the CI test selection");
  }
  return reports;
}

export const ROOT_TEST_GLOB = "tests/**/*.test.ts";
export const SCRIPT_TEST_GLOB = "scripts/__tests__/**/*.test.mjs";
export const UI_TEST_GLOBS = [
  "packages/keiko-ui/src/app/**/*.test.ts",
  "packages/keiko-ui/src/app/**/*.test.tsx",
  "packages/keiko-ui/src/components/**/*.test.tsx",
  "packages/keiko-ui/src/lib/**/*.test.ts",
  "packages/keiko-ui/src/lib/**/*.test.tsx",
  "packages/keiko-ui/__tests__/**/*.test.ts",
];

// Full plans and coverage supplements have a dedicated scripts lane. A scoped PR
// still needs the conformance suites that inspect sources across workspace boundaries.
const SCOPED_GUARDS = [
  "scripts/__tests__/check-activity-log.test.mjs",
  "scripts/__tests__/op-catalog-drift.test.mjs",
  "scripts/__tests__/tool-catalog-conformance.test.mjs",
];

export function scopedScriptGuards(selection, complement = null) {
  return selection !== null && complement === null ? SCOPED_GUARDS : [];
}

export function workspaceTestGlobs(selection) {
  const directories = selection === null ? ["*"] : selection.filter((name) => name !== "keiko-ui");
  const editor = selection === null || selection.includes("keiko-editor");
  return [
    ...directories.map((directory) => `packages/${directory}/src/**/*.test.ts`),
    ...(editor ? ["packages/keiko-editor/src/**/*.test.tsx"] : []),
  ];
}

export function skippedTestPaths(paths, selected) {
  const selectedGlobs = [
    ...workspaceTestGlobs(selected),
    ...scopedScriptGuards(selected),
    ...(selected.includes("keiko-ui") ? UI_TEST_GLOBS : []),
  ];
  const fullGlobs = [...workspaceTestGlobs(null), ...UI_TEST_GLOBS, SCRIPT_TEST_GLOB];
  return paths
    .filter(
      (path) =>
        fullGlobs.some((glob) => matchesGlob(path, glob)) &&
        !selectedGlobs.some((glob) => matchesGlob(path, glob)),
    )
    .sort(compareStrings);
}
