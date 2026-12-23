#!/usr/bin/env node

// Changed-file scope of the pull-request SonarCloud analysis (ADR-0131, amendment 2026-12-05).
//
// The whole-project analysis does not fit a hosted runner on a pull request (amendment 2026-11-21),
// so `dev` was the first place where the SonarCloud analyzer, its scanner warnings and its quality
// gate saw a change. This module bounds the same analyzer to the files a pull request changed:
//
// - `sonar.inclusions` and `sonar.test.inclusions` name the changed files exactly and stay disjoint,
//   partitioned by the same rule as the local pre-push scan (`partitionSonarInclusions`);
// - `sonar.typescript.tsconfigPaths` names programs rooted at the changed files, so SonarJS never
//   builds the 6,400-file root program (`writeChangedTypeScriptPrograms`);
// - `sonar.javascript.lcov.reportPaths` names copies of the merged LCOV reports reduced to the
//   analysed sources, because the scanner warns about every LCOV record whose file it did not index
//   and the analysis-log check rejects every scanner warning. The copies live beside the merged
//   reports under `coverage/`, which Git ignores and the project's own exclusions keep unindexed.
//   When no analysed source has a record, one empty report is named, because the scanner also
//   warns when the property names no report it can read.
//
// It fails closed when the scope cannot be expressed exactly. It never answers with a whole-project
// scan: the workflow refuses to start a pull-request analysis without the arguments written here.

import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { coverageSelection, selectLcovReports } from "./lib/ci-test-selection.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
  readPathListProperty,
  writeChangedTypeScriptPrograms,
} from "./local-sonar-typescript-programs.mjs";
import {
  optionValue,
  partitionSonarInclusions,
  sonarExclusionMatchers,
  sonarInclusionPathsNeedFullScan,
  systemGitExecutable,
} from "./sonar-analysis-scope.mjs";

const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const LCOV_REPORT_PATHS_PROPERTY = "sonar.javascript.lcov.reportPaths";
// Linux refuses a single argument above 128 KiB (MAX_ARG_STRLEN). Fail with a named limit instead of
// an "Argument list too long" from the scanner launcher.
const MAXIMUM_ARGUMENT_BYTES = 120_000;

const LCOV_SCOPE_DIRECTORY = "coverage/sonar-pull-request";
// Measured with the pinned scanner: an empty report property, like a report that does not exist,
// makes the coverage sensor warn "No coverage information will be saved because all LCOV files
// cannot be found". An existing report without a record is read without a warning.
const LCOV_EMPTY_REPORT = `${LCOV_SCOPE_DIRECTORY}/lcov-none.info`;

export const SCAN_SKIPPED_WITHOUT_CREDENTIAL =
  "no SonarCloud credential is available to this pull request (Dependabot or a fork)";
export const SCAN_SKIPPED_WITHOUT_FILES = "the pull request changes no file SonarCloud analyses";

/** Decodes Git's NUL-framed path list. Bytes that are not UTF-8 cannot name an exact inclusion. */
export function decodeChangedPaths(bytes) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw new TypeError("a changed path is not valid UTF-8");
  }
  return [...new Set(text.split("\0").filter((path) => path.length > 0))].sort((left, right) =>
    left.localeCompare(right),
  );
}

export function readLcovReportPaths(properties) {
  return readPathListProperty(properties, LCOV_REPORT_PATHS_PROPERTY);
}

/**
 * Keeps the LCOV records whose source file is analysed. A record runs from its first line to
 * `end_of_record`; one without an `SF:` line, or a report that ends inside a record, is malformed.
 */
export function filterLcovReport(contents, sources) {
  const kept = [];
  let record = [];
  let records = 0;
  for (const line of contents.split(/\r?\n/u)) {
    if (line.length === 0 && record.length === 0) continue;
    record.push(line);
    if (line !== "end_of_record") continue;
    const source = record.find((entry) => entry.startsWith("SF:"))?.slice(3);
    if (source === undefined) throw new TypeError("an LCOV record names no source file");
    if (sources.has(source)) kept.push(...record);
    records += 1;
    record = [];
  }
  if (record.length > 0) throw new TypeError("an LCOV report ends inside a record");
  return { records, text: kept.length === 0 ? "" : `${kept.join("\n")}\n` };
}

export function pullRequestScannerArguments({ id, lcovReports, partition, tsconfigPaths }) {
  // A path in sonar.test.inclusions is classified as test code, so both properties must stay
  // disjoint. An excluded sentinel keeps a side that has no changed file bounded instead of open.
  const sources = partition.sources.join(",") || `.keiko/sonar-pull-request-empty-source-${id}`;
  const tests = partition.tests.join(",") || `.keiko/sonar-pull-request-empty-test-${id}`;
  if (lcovReports.length === 0) {
    throw new TypeError("the pull-request analysis names no LCOV report");
  }
  const scannerArguments = [
    `-Dsonar.inclusions=${sources}`,
    `-Dsonar.test.inclusions=${tests}`,
    `-D${LCOV_REPORT_PATHS_PROPERTY}=${lcovReports.join(",")}`,
    ...(tsconfigPaths.length > 0
      ? [`-Dsonar.typescript.tsconfigPaths=${tsconfigPaths.join(",")}`]
      : []),
  ];
  const oversized = scannerArguments.find(
    (argument) => Buffer.byteLength(argument, "utf8") > MAXIMUM_ARGUMENT_BYTES,
  );
  if (oversized !== undefined) {
    throw new TypeError(
      `${oversized.slice(0, oversized.indexOf("="))} exceeds ` +
        `${String(MAXIMUM_ARGUMENT_BYTES)} bytes: the pull request changes too many files for ` +
        "an exact changed-file scope",
    );
  }
  return scannerArguments;
}

function changedPaths({ base, execute, head, root }) {
  return decodeChangedPaths(
    execute(
      systemGitExecutable(),
      ["diff", "-z", "--name-only", "--diff-filter=ACMR", `${base}...${head}`],
      { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
    ),
  );
}

// The early analysis runs before any coverage exists and names one empty report.
function emptyLcovReport({ makeDirectory, root, write }) {
  makeDirectory(resolve(root, LCOV_SCOPE_DIRECTORY), { recursive: true });
  write(resolve(root, LCOV_EMPTY_REPORT), "");
  return [LCOV_EMPTY_REPORT];
}

function writeFilteredLcovReports({
  makeDirectory,
  properties,
  read,
  root,
  selection,
  sources,
  write,
}) {
  const analysed = new Set(sources);
  const reports = [];
  makeDirectory(resolve(root, LCOV_SCOPE_DIRECTORY), { recursive: true });
  const reportPaths = selectLcovReports(readLcovReportPaths(properties), selection);
  for (const [index, reportPath] of reportPaths.entries()) {
    const { text } = filterLcovReport(read(resolve(root, reportPath), "utf8"), analysed);
    if (text.length === 0) continue;
    const target = `${LCOV_SCOPE_DIRECTORY}/lcov-${String(index)}.info`;
    write(resolve(root, target), text);
    reports.push(target);
  }
  if (reports.length > 0) return reports;
  return emptyLcovReport({ makeDirectory, root, write });
}

function reportOutcome({ githubOutput, log, outcome, write }) {
  if (githubOutput !== undefined) write(githubOutput, `scan=${String(outcome.scan)}\n`);
  log(
    outcome.scan
      ? `sonar-pull-request-scope: PASS - ${String(outcome.sources)} source and ` +
          `${String(outcome.tests)} test file(s) scoped; ${String(outcome.excluded)} changed ` +
          "file(s) excluded in sonar-project.properties."
      : `sonar-pull-request-scope: SKIPPED - ${outcome.reason}; the full analysis of dev remains.`,
  );
  return outcome;
}

const DEFAULT_DEPENDENCIES = Object.freeze({
  append: appendFileSync,
  execute: execFileSync,
  log: console.log,
  makeDirectory: mkdirSync,
  read: readFileSync,
  write: writeFileSync,
  writePrograms: writeChangedTypeScriptPrograms,
});

function resolveScopeInput(input) {
  if (!COMMIT_SHA.test(input.base ?? "") || !COMMIT_SHA.test(input.head ?? "")) {
    throw new TypeError("--base and --head must be full commit SHAs");
  }
  if (input.directory === undefined) throw new TypeError("--directory is required");
  const dependencies = Object.fromEntries(
    Object.entries(DEFAULT_DEPENDENCIES).map(([name, fallback]) => [name, input[name] ?? fallback]),
  );
  return {
    ...dependencies,
    base: input.base,
    directory: input.directory,
    head: input.head,
    root: input.root ?? process.cwd(),
    selection: input.selection ?? null,
    withoutCoverage: input.withoutCoverage === true,
  };
}

export async function runPullRequestScope(input = {}) {
  const scope = resolveScopeInput(input);
  const finish = (outcome) =>
    reportOutcome({
      githubOutput: input.githubOutput,
      log: scope.log,
      outcome,
      write: scope.append,
    });
  if (input.tokenAvailable !== true) {
    // GitHub withholds secrets from Dependabot and fork pull requests only. On any other pull
    // request a missing credential is a removed or renamed secret, and a silent skip would turn
    // this analysis off for the whole repository.
    if (input.credentialExpected !== false) {
      throw new TypeError(
        "the SonarCloud credential is missing on a pull request of this repository",
      );
    }
    return finish({ reason: SCAN_SKIPPED_WITHOUT_CREDENTIAL, scan: false });
  }
  const paths = changedPaths(scope);
  if (sonarInclusionPathsNeedFullScan(paths)) {
    throw new TypeError("a changed path cannot be represented as an exact Sonar inclusion");
  }
  const properties = scope.read(resolve(scope.root, "sonar-project.properties"), "utf8");
  const partition = partitionSonarInclusions(paths, sonarExclusionMatchers(properties));
  if (partition.sources.length + partition.tests.length === 0) {
    return finish({ reason: SCAN_SKIPPED_WITHOUT_FILES, scan: false });
  }
  const id = scope.head.slice(0, 12);
  scope.makeDirectory(scope.directory, { recursive: true });
  const scannerArguments = pullRequestScannerArguments({
    id,
    lcovReports: scope.withoutCoverage
      ? emptyLcovReport(scope)
      : writeFilteredLcovReports({ ...scope, properties, sources: partition.sources }),
    partition,
    tsconfigPaths: await scope.writePrograms({
      changedPaths: paths,
      checkoutId: id,
      repoRoot: scope.root,
    }),
  });
  scope.write(join(scope.directory, "scanner.args"), `${scannerArguments.join("\n")}\n`);
  return finish({
    excluded: partition.excluded.length,
    scan: true,
    sources: partition.sources.length,
    tests: partition.tests.length,
  });
}

export async function executePullRequestScopeCli(input = {}) {
  const argv = input.argv ?? process.argv.slice(2);
  const env = input.env ?? process.env;
  try {
    await (input.run ?? runPullRequestScope)({
      base: optionValue(argv, "--base"),
      directory: optionValue(argv, "--directory"),
      githubOutput: env.GITHUB_OUTPUT,
      head: optionValue(argv, "--head"),
      credentialExpected: env.SONAR_TOKEN_EXPECTED !== "false",
      tokenAvailable: env.SONAR_TOKEN_AVAILABLE === "true",
      selection: coverageSelection(env.KEIKO_CI_TEST_PACKAGES ?? ""),
      withoutCoverage: argv.includes("--without-coverage"),
    });
  } catch (error) {
    (input.error ?? console.error)(
      `sonar-pull-request-scope: FAIL - ${error instanceof Error ? error.message : String(error)}`,
    );
    (input.setExitCode ?? ((value) => (process.exitCode = value)))(1);
  }
}

if (isMainModule(import.meta.url)) await executePullRequestScopeCli();
