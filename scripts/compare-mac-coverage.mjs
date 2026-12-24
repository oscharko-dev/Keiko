#!/usr/bin/env node
// Compares what the ten coverage jobs measured on our Mac and on GitHub for the same tree, before a
// proof may answer for them (docs/qa/local-ci.md).
//
//   node scripts/compare-mac-coverage.mjs summarize <folder of uploads> <summary.json.gz>
//   node scripts/compare-mac-coverage.mjs compare <ours.json.gz> <github.json.gz>
//
// The folder holds one folder per upload, as `gh run download` and `ci:local --keep-artifacts` leave
// them. A summary holds every test with its outcome and the covered numbers of every source file, so
// it is small enough to pass on. Exit 0: in all nine package and script shards the same tests ran with
// the same outcome, and both sides hold the UI job's coverage. That job uploads no list of its tests,
// so compare their number in the two logs. Exit 1: not so. Exit 2: nothing could be compared.
// Coverage that differs is listed and not judged: GitHub's own gates judge the numbers of a proof.

import { readFileSync, writeFileSync } from "node:fs";
import { URL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { permittedDirectoryPath, permittedNewPath } from "./lib/json-argument.mjs";
import { COVERAGE, parseFlat, testOutcomes } from "./lib/mac-proof/blob.mjs";
import { uploadedFile, uploadedNames } from "./lib/mac-proof/uploads.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import { coverageChecks } from "./verify-mac-coverage.mjs";
import { REGISTER_PATH } from "./verify-mac-proof.mjs";

const WORKSPACE = "/home/runner/work/Keiko/Keiko";
const BLOB = /^coverage-blob-(?:packages|scripts)-\d+$/u;
const UI = "coverage-report-ui";
const REGISTER = new URL(`../${REGISTER_PATH}`, import.meta.url);
const LISTED = 40;

/** Which statements, functions and branches of a file any shard reached. */
function addHits(files, coverage) {
  for (const [path, entry] of Object.entries(coverage)) {
    const values = [entry.s, entry.f, entry.b].map((part) => Object.values(part).flat());
    const known = files.get(path);
    const hits = values.map((part, kind) =>
      part.map((count, index) => count > 0 || known?.[kind]?.[index] === true),
    );
    files.set(path, hits);
  }
}

function counted(hits) {
  return hits.map((part) => [part.filter(Boolean).length, part.length]);
}

function summarizeUi(folder) {
  const path = uploadedFile(folder, UI, "coverage-summary.json");
  if (path === undefined) return {};
  const rows = Object.entries(JSON.parse(readFileSync(path, "utf8")));
  const files = rows.filter(([name]) => name !== "total");
  return Object.fromEntries(
    files.map(([name, { statements, functions, branches }]) => [
      name.replace(`${WORKSPACE}/`, ""),
      [statements, functions, branches].map(({ covered, total }) => [covered, total]),
    ]),
  );
}

export function summarize(folder) {
  const tests = {};
  const suites = new Map();
  for (const name of uploadedNames(folder).filter((entry) => BLOB.test(entry))) {
    const suite = name.replace(/-\d+$/u, "");
    if (!suites.has(suite)) suites.set(suite, new Map());
    for (const file of uploadedNames(folder, name)) {
      const path = uploadedFile(folder, name, file);
      if (path === undefined) throw new Error(`${name}/${file} is no regular file`);
      const report = parseFlat(readFileSync(path, "utf8"));
      tests[name] = Object.fromEntries(testOutcomes(report, WORKSPACE));
      addHits(suites.get(suite), report[COVERAGE]);
    }
  }
  const coverage = [...suites].map(([suite, files]) => [
    suite,
    Object.fromEntries(
      [...files].map(([path, hits]) => [path.replace(`${WORKSPACE}/`, ""), counted(hits)]),
    ),
  ]);
  const ui = summarizeUi(folder);
  // An empty summary would read as a run that differs, not as a folder that holds no run.
  if (suites.size === 0 && Object.keys(ui).length === 0) {
    throw new Error("the folder holds no report of a coverage job");
  }
  return { tests, coverage: { ...Object.fromEntries(coverage), [UI]: ui } };
}

/** The keys whose value differs, a missing one included. */
function differences(ours, theirs) {
  return union(ours, theirs).filter(
    (key) => JSON.stringify(ours[key]) !== JSON.stringify(theirs[key]),
  );
}

function tally(outcomes) {
  const counts = Object.groupBy(Object.values(outcomes), (outcome) => outcome);
  return Object.entries(counts)
    .map(([outcome, all]) => `${String(all.length)} ${outcome}`)
    .toSorted((a, b) => a.localeCompare(b, "en"))
    .join(", ");
}

function listed(rows) {
  const shown = rows.slice(0, LISTED).map((row) => `    ${row}`);
  const more = rows.length - shown.length;
  return more > 0 ? [...shown, `    and ${String(more)} more`] : shown;
}

/** The test lists a complete run uploads, by the register of the coverage jobs. */
export function registeredShards() {
  const register = JSON.parse(readFileSync(REGISTER, "utf8"));
  const artifacts = coverageChecks(register).flatMap(({ files }) => files);
  return [...new Set(artifacts.map(({ artifact }) => artifact))].filter((name) => BLOB.test(name));
}

/** A test may run in another shard only if the tree differs, so each shard is compared by itself. */
function compareTests(ours, theirs, shards) {
  return shards.map((job) => {
    const [mine, other] = [ours[job] ?? {}, theirs[job] ?? {}];
    const absent = [mine, other].some((outcomes) => Object.keys(outcomes).length === 0);
    if (absent) return { equal: false, lines: [`  ${job}: missing on one side or both`] };
    const rows = differences(mine, other).map(
      (name) => `${name}: ours ${mine[name] ?? "missing"}, GitHub ${other[name] ?? "missing"}`,
    );
    const verdict = rows.length === 0 ? "same tests" : `${String(rows.length)} differ`;
    const lines = [`  ${job}: ${verdict} (ours ${tally(mine)}; GitHub ${tally(other)})`];
    return { equal: rows.length === 0, lines: [...lines, ...listed(rows)] };
  });
}

const shares = (parts) =>
  parts?.map(([covered, total]) => `${String(covered)}/${String(total)}`).join(" ") ?? "missing";

const union = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])];

function compareCoverage(ours, theirs) {
  return union(ours, theirs).flatMap((suite) => {
    const [mine, other] = [ours[suite] ?? {}, theirs[suite] ?? {}];
    const names = differences(mine, other);
    const rows = names.map(
      (name) => `${name}: ours ${shares(mine[name])}, GitHub ${shares(other[name])}`,
    );
    const total = union(mine, other).length;
    const head = `  ${suite}: ${String(total - names.length)} of ${String(total)} files equal`;
    return [head, ...listed(rows)];
  });
}

export function compare(ours, theirs, shards = registeredShards()) {
  const jobs = compareTests(ours.tests, theirs.tests, shards);
  const measured = [ours, theirs].every(
    ({ coverage }) => Object.keys(coverage[UI] ?? {}).length > 0,
  );
  const equal = jobs.length > 0 && jobs.every((job) => job.equal) && measured;
  const lines = [
    `Tests: ${equal ? "EQUAL" : "DIFFERENT"}`,
    ...jobs.flatMap((job) => job.lines),
    `  ${UI}: ${measured ? "there on both sides, its tests are not named" : "missing on one side or both"}`,
    "Coverage (statements, functions, branches), not judged here:",
    ...compareCoverage(ours.coverage, theirs.coverage),
  ];
  return { equal, lines };
}

const readSummary = (path) => JSON.parse(gunzipSync(readFileSync(path)).toString("utf8"));

function inside(path) {
  if (path !== undefined) return path;
  throw new Error(
    "every path must lie in the working directory, the home folder or the temporary folder",
  );
}

const COMMANDS = {
  summarize: (folder, target) => {
    const summary = summarize(inside(permittedDirectoryPath(folder)));
    writeFileSync(inside(permittedNewPath(target)), gzipSync(JSON.stringify(summary)));
    return 0;
  },
  compare: (ours, theirs) => {
    const [mine, other] = [ours, theirs].map((path) => readSummary(inside(permittedNewPath(path))));
    const { equal, lines } = compare(mine, other);
    console.log(lines.join("\n"));
    return equal ? 0 : 1;
  },
};

export function main([command, first, second]) {
  if (!Object.hasOwn(COMMANDS, command ?? "") || second === undefined) {
    console.error("Usage: compare-mac-coverage.mjs summarize <folder> <out> | compare <a> <b>");
    return 2;
  }
  try {
    return COMMANDS[command](first, second);
  } catch (error) {
    console.error(`compare-mac-coverage: nothing compared: ${error.message}`);
    return 2;
  }
}

if (startedDirectly(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
