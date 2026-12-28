#!/usr/bin/env node
// Judges the committed editor bundle evidence on a machine that is not GitHub's (docs/qa/local-ci.md).
//
// scripts/editor-release-evidence.mjs records compressed sizes, and the same file can compress to a
// different size on another processor. The evidence is measured on Linux x64, so its own check could
// call correct evidence stale on an Apple silicon Mac. The built files are the same everywhere. This
// check therefore compares everything but the compressed sizes and judges the budgets. It does not
// judge the sizes: for a build both processors compress alike, equal sizes are correct evidence, and
// nothing tells them from evidence measured here. Only GitHub proves the compressed sizes.

import { readFileSync } from "node:fs";

import { measureReleaseEvidence } from "./editor-release-evidence.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import { uiOutputProblem } from "./lib/ui-output-freshness.mjs";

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
  return undefined;
}

/** What this machine cannot say about the compressed sizes of `committed`. */
export function sizesNote(committed, measured) {
  return committed.measurementSha256 === measured.measurementSha256
    ? "Its compressed sizes equal this machine's; whether Linux x64 measures the same, GitHub says."
    : "Its compressed sizes differ from this machine's; only GitHub judges them.";
}

export function runEditorEvidenceOriginCheck() {
  const committed = JSON.parse(readFileSync(EVIDENCE, "utf8"));
  const stale = uiOutputProblem(process.cwd());
  const measured = stale === undefined ? measureReleaseEvidence(process.cwd()) : undefined;
  const problem = stale ?? originProblem(committed, measured);
  if (problem === undefined) {
    const note = sizesNote(committed, measured);
    console.log(`${EVIDENCE}: PASS - it describes this build and its budgets hold. ${note}`);
  } else {
    console.error(`${EVIDENCE}: FAIL - ${problem}`);
    process.exitCode = 1;
  }
}

if (startedDirectly(import.meta)) runEditorEvidenceOriginCheck();
