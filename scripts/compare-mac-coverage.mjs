#!/usr/bin/env node
// Compares what the ten coverage jobs measured on our Mac and on GitHub for the same tree, before a
// proof may answer for them (docs/qa/local-ci.md).
//
//   node scripts/compare-mac-coverage.mjs summarize <folder of uploads> <summary.json.gz>
//   node scripts/compare-mac-coverage.mjs compare <ours.json.gz> <github.json.gz>
//
// The folder holds one folder per upload, as `gh run download` and `ci:local --keep-artifacts` leave
// them. A summary holds every test with its outcome and the covered numbers of every source file, so
// it is small enough to pass on. Exit 0: the same tests ran, passed and were skipped. Exit 1: not so.
// Coverage that differs is listed and not judged: GitHub's own gates judge the numbers of a proof.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { permittedDirectoryPath, permittedNewPath } from "./lib/json-argument.mjs";
import { COVERAGE, parseFlat, testOutcomes } from "./lib/mac-proof/blob.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const WORKSPACE = "/home/runner/work/Keiko/Keiko";
const BLOB = /^coverage-blob-(?:packages|scripts)-\d+$/u;
const UI = "coverage-report-ui";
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
  const path = join(folder, UI, "coverage-summary.json");
  if (!existsSync(path)) return {};
  const { total: _total, ...files } = JSON.parse(readFileSync(path, "utf8"));
  return Object.fromEntries(
    Object.entries(files).map(([name, { statements, functions, branches }]) => [
      name.replace(`${WORKSPACE}/`, ""),
      [statements, functions, branches].map(({ covered, total }) => [covered, total]),
    ]),
  );
}

export function summarize(folder) {
  const tests = {};
  const suites = new Map();
  for (const name of readdirSync(folder).filter((entry) => BLOB.test(entry))) {
    const suite = name.replace(/-\d+$/u, "");
    if (!suites.has(suite)) suites.set(suite, new Map());
    for (const file of readdirSync(join(folder, name))) {
      const report = parseFlat(readFileSync(join(folder, name, file), "utf8"));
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
  return { tests, coverage: { ...Object.fromEntries(coverage), [UI]: summarizeUi(folder) } };
}

/** The keys whose value differs, a missing one included. */
function differences(ours, theirs) {
  const keys = new Set([...Object.keys(ours), ...Object.keys(theirs)]);
  return [...keys].filter((key) => JSON.stringify(ours[key]) !== JSON.stringify(theirs[key]));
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

/** A test may run in another shard only if the tree differs, so each shard is compared by itself. */
function compareTests(ours, theirs) {
  const jobs = [...new Set([...Object.keys(ours), ...Object.keys(theirs)])].toSorted((a, b) =>
    a.localeCompare(b, "en"),
  );
  return jobs.map((job) => {
    const [mine, other] = [ours[job] ?? {}, theirs[job] ?? {}];
    const rows = differences(mine, other).map(
      (name) => `${name}: ours ${mine[name] ?? "missing"}, GitHub ${other[name] ?? "missing"}`,
    );
    const verdict = rows.length === 0 ? "same tests" : `${String(rows.length)} differ`;
    const lines = [`  ${job}: ${verdict} (ours ${tally(mine)}; GitHub ${tally(other)})`];
    return { equal: rows.length === 0, lines: [...lines, ...listed(rows)] };
  });
}

const share = ([covered, total]) => `${String(covered)}/${String(total)}`;

function compareCoverage(ours, theirs) {
  return Object.keys(theirs).flatMap((suite) => {
    const [mine, other] = [ours[suite] ?? {}, theirs[suite]];
    const names = differences(mine, other);
    const rows = names.map(
      (name) =>
        `${name}: ours ${mine[name]?.map(share).join(" ")}, GitHub ${other[name]?.map(share).join(" ")}`,
    );
    const total = Object.keys(other).length;
    const head = `  ${suite}: ${String(total - names.length)} of ${String(total)} files equal`;
    return [head, ...listed(rows)];
  });
}

export function compare(ours, theirs) {
  const jobs = compareTests(ours.tests, theirs.tests);
  const equal = jobs.length > 0 && jobs.every((job) => job.equal);
  const lines = [
    `Tests: ${equal ? "EQUAL" : "DIFFERENT"}`,
    ...jobs.flatMap((job) => job.lines),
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
  return COMMANDS[command](first, second);
}

if (startedDirectly(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
