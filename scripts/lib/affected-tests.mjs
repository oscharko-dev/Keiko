// The package suites a change can break, for the quick check before a push (docs/qa/local-ci.md):
// every package it touches and every package that depends on one of those. The manifests do not say
// all of it, so also every package whose tests name one of these, or whose files name a changed file
// outside the packages or a script that imports it.

import { existsSync, readFileSync } from "node:fs";
import { basename, join, matchesGlob } from "node:path";

import { collectWorkspacePackages } from "../workspace-graph.mjs";
import { isTestCode, workspaceGraph } from "./ci-test-selection.mjs";
import { compareStrings } from "./compare-strings.mjs";

/** A change to one of these can break the tests of any package. */
const EVERY_PACKAGE = [
  "package.json",
  "package-lock.json",
  "tsconfig*.json",
  "vitest*.config.ts",
  "tests/fixtures/**",
  "tests/support/**",
];
/** Scripts the test configurations load; a change that reaches one reaches every package. */
const TEST_SETUP = ["ci-test-selection.mjs", "vitest-workers.mjs", "vitest-duration-sequencer.mjs"];
/** It has a test configuration of its own, so the other packages' run does not hold its tests. */
const UI_PACKAGE = "keiko-ui";
const RELATIVE_IMPORT = /(?:from|import\(?)\s*["'](\.[^"']+)["']/gu;

const packageOf = (path) => /^packages\/([^/]+)\//u.exec(path)?.[1];

/** The packages changed by `paths` and all that depend on them. `graph` maps each to its dependents. */
export function affectedPackages(graph, paths) {
  const everything = paths.some((path) => EVERY_PACKAGE.some((glob) => matchesGlob(path, glob)));
  const selected = new Set(everything ? graph.keys() : paths.map(packageOf));
  // Iterating the set visits newly added dependents too, also when the graph has a cycle.
  for (const directory of selected) {
    if (!graph.has(directory)) selected.delete(directory);
    else for (const dependent of graph.get(directory)) selected.add(dependent);
  }
  return [...selected].sort(compareStrings);
}

/**
 * The file names of what changed outside the packages, and of the scripts that import one of those
 * files, directly or not.
 */
export function namedFiles(paths, scripts) {
  const outside = paths.filter((path) => !path.startsWith("packages/"));
  const names = new Set(outside.map((path) => basename(path)));
  const imports = scripts.map(({ path, source }) => ({
    name: basename(path),
    imported: [...source().matchAll(RELATIVE_IMPORT)].map((found) => basename(found[1])),
  }));
  let before = -1;
  while (names.size > before) {
    before = names.size;
    for (const { name, imported } of imports) {
      if (imported.some((other) => names.has(other))) names.add(name);
    }
  }
  return names;
}

/**
 * The packages whose files read what changed without declaring it: a test or its helper that names one
 * of the `changed` packages as a path or a module, or any file that names one of the `named` files.
 */
export function readerPackages(files, { changed, named }) {
  const patterns = changed.map((name) => new RegExp(`${name}(?=["'\`/\\\\])`, "u"));
  const names = [...named];
  const readers = new Set();
  for (const { path, source } of files) {
    const reader = packageOf(path);
    if (readers.has(reader)) continue;
    const text = source();
    const imports = isTestCode(path) && patterns.some((pattern) => pattern.test(text));
    if (imports || names.some((name) => text.includes(name))) readers.add(reader);
  }
  return readers;
}

/** What the checkout at `cwd` holds under `paths`, read when asked; a deleted file is left out. */
function sourcesIn(cwd, paths) {
  return paths
    .filter((path) => existsSync(join(cwd, path)))
    .map((path) => ({ path, source: () => readFileSync(join(cwd, path), "utf8") }));
}

/**
 * The packages of the checkout at `cwd` whose tests `paths` can break, and how many it has in all.
 * `tracked` holds the checkout's package code and its scripts.
 */
export async function affectedIn(cwd, paths, tracked) {
  const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  if (manifest.workspaces === undefined) return { packages: [], total: 0 };
  const workspaces = await collectWorkspacePackages(cwd, { includeDevDependencies: true });
  const graph = workspaceGraph(
    workspaces.map((workspace) => [basename(workspace.dir), workspace]),
    sourcesIn(cwd, tracked.code),
  );
  const named = namedFiles(paths, sourcesIn(cwd, tracked.scripts));
  const everything = TEST_SETUP.some((name) => named.has(name));
  const declared = everything ? [...graph.keys()] : affectedPackages(graph, paths);
  const readers = readerPackages(sourcesIn(cwd, tracked.code), { changed: declared, named });
  const selected = new Set([...declared, ...readers]);
  const packages = [...selected].filter((name) => graph.has(name)).sort(compareStrings);
  return { packages, total: graph.size };
}

/** What a test run adds so that it writes the report the coverage gate reads. */
export const MEASURE = "--coverage --coverage.reporter=lcovonly";

/** The runs that hold the tests of `packages`, each with the name it is reported under. */
export function suiteRuns(packages) {
  const runs = [];
  // The configurations of the pull request's coverage jobs, measuring as they do.
  const vitest = "node node_modules/vitest/vitest.mjs run --config";
  const others = packages.filter((name) => name !== UI_PACKAGE);
  if (others.length > 0) {
    // With the root suite, as the coverage jobs run it: much of the code is covered only from there.
    const folders = [...others.map((name) => `packages/${name}/src/`), "tests/"];
    const command = [`${vitest} vitest.coverage.packages.config.ts`, ...folders];
    const label = `the tests of the packages the change reaches (${others.join(", ")})`;
    runs.push({ command: `${command.join(" ")} ${MEASURE}`, label });
  }
  if (packages.includes(UI_PACKAGE)) {
    const command = `${vitest} packages/${UI_PACKAGE}/vitest.coverage.config.ts ${MEASURE}`;
    runs.push({ command, label: `the tests of ${UI_PACKAGE}` });
  }
  return runs;
}
