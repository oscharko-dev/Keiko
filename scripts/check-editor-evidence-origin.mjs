#!/usr/bin/env node
// Judges the committed editor bundle evidence on a machine that is not GitHub's (docs/qa/local-ci.md).
//
// scripts/editor-release-evidence.mjs records compressed sizes, and the same file compresses to a
// different size on another processor. The evidence is measured on Linux x64, so its own check would
// call correct evidence stale on an Apple silicon Mac, and evidence measured there correct. The built
// files are the same everywhere. This check therefore compares everything but the compressed sizes,
// judges the budgets, and refuses evidence with exactly the sizes this machine measures. Only GitHub
// proves the compressed sizes themselves.

import { readFileSync } from "node:fs";

import { measureReleaseEvidence } from "./editor-release-evidence.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const EVIDENCE = "docs/release/1209-bundle-evidence.json";
const COMPRESSED = new Set([
  "gzipBytes",
  "largestLoadedWorkerBytes",
  "largestWorkerBytes",
  "loadedTotalBytes",
  "measurementSha256",
  "shipsTotalBytes",
]);

/** The evidence as text without compressed sizes. Entries are ordered by name, not by those sizes. */
function builtFiles(evidence) {
  const byPath = (left, right) => (left.path < right.path ? -1 : 1);
  const sorted = {
    ...evidence,
    editorRuntimeChunks: evidence.editorRuntimeChunks.toSorted(byPath),
    workers: evidence.workers.toSorted(byPath),
  };
  return JSON.stringify(sorted, (key, value) => (COMPRESSED.has(key) ? undefined : value));
}

/** What is wrong with `committed`, given what this machine measures, or undefined. */
export function originProblem(committed, measured) {
  if (builtFiles(committed) !== builtFiles(measured)) {
    return "it does not describe the current editor bundle. Measure it again on Linux x64.";
  }
  const broken = ["b1", "b2", "b3"].filter((budget) => !measured[budget].ok);
  if (broken.length > 0) return `the build exceeds the budget ${broken.join(", ")}.`;
  if (committed.measurementSha256 === measured.measurementSha256) {
    return "it was measured on this kind of machine. GitHub compares it with Linux x64.";
  }
  return undefined;
}

if (startedDirectly(import.meta.url)) {
  const committed = JSON.parse(readFileSync(EVIDENCE, "utf8"));
  const problem = originProblem(committed, measureReleaseEvidence(process.cwd()));
  if (problem === undefined) {
    console.log(`${EVIDENCE}: PASS - it describes this build and was measured elsewhere.`);
  } else {
    console.error(`${EVIDENCE}: FAIL - ${problem}`);
    process.exitCode = 1;
  }
}
