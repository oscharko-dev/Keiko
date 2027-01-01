#!/usr/bin/env node
// All-round release lab (#4857), Tier 1, one command:
//
//   npm run lab:release                       # pack the built checkout, install, run, report
//   npm run lab:release -- --from npm 1.5.18  # a published release (negative controls)
//   npm run lab:release -- --from tarball <path.tgz>
//   npm run lab:release -- --out <dir> --grep <pattern>
//
// It installs the artifact into a fresh directory, runs the chromium journeys against the installed
// `keiko ui`, and writes `<out>/result.json` and `<out>/summary.md`: product version, lab version,
// every journey's state from the catalogue and its cases' outcomes. The report is body-free: ids,
// titles, statuses, durations; never page content, prompts or logs.
//
// Exit codes: 0 every selected case passed; 1 a journey case failed or was flaky; 2 the lab could
// not produce a trustworthy result (install, start or report missing).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { release, tmpdir } from "node:os";
import { playwrightEnvironment } from "./playwright-environment.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { flagValue } from "./flag-value.mjs";
import { isLabEntryPoint } from "./entry-point.mjs";
import { namesConcreteTitle } from "./journey-match.mjs";
import { parseArgs as parsePrepareArgs, prepareArtifact } from "./prepare-artifact.mjs";
import { assertCmdQuotable } from "./windows-command.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CATALOGUE = "tests/e2e/journeys/catalogue.json";
const LAB_SOURCE_ROOTS = ["tests/e2e", "scripts/testing/release-lab"];
const REPORT_FILES = ["playwright.json", "result.json", "summary.md"];

export function splitArgs(argv, platform = process.platform) {
  const prepare = [];
  const run = { out: join(repoRoot, ".keiko-lab", "release"), grep: "@smoke" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--grep" || argument === "--out") {
      const value = flagValue(argv, index + 1, argument);
      if (argument === "--grep")
        run.grep = platform === "win32" ? assertCmdQuotable(value, "--grep") : value;
      else run.out = resolve(value);
      index += 1;
    } else {
      prepare.push(argument);
    }
  }
  return { prepare: [...prepare, "--out", join(run.out, "artifact")], run };
}

/**
 * The lab's own version: the catalogue's number plus a digest of the working journey and lab
 * sources (line endings normalised), so a lab change never reads as a product change.
 */
export function labVersion(root = repoRoot) {
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...LAB_SOURCE_ROOTS],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  if (listed.status !== 0) throw new Error("git ls-files failed; the lab needs a git checkout");
  const hash = createHash("sha256");
  for (const file of [...new Set(listed.stdout.split("\0").filter(Boolean))].sort()) {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile()) throw new Error("non-file release lab source");
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(path, "utf8").replaceAll("\r\n", "\n"));
  }
  const { labVersion: number } = JSON.parse(readFileSync(join(root, CATALOGUE), "utf8"));
  return `${String(number)}+${hash.digest("hex").slice(0, 12)}`;
}

/** Playwright's own verdict per test: expected, unexpected, flaky or skipped. */
function specStatus(spec) {
  const verdicts = (spec.tests ?? []).map((test) => test.status ?? "skipped");
  if (verdicts.length === 0) return "skipped";
  if (verdicts.includes("unexpected")) return "failed";
  if (verdicts.includes("flaky")) return "flaky";
  if (spec.tests.some((test) => test.expectedStatus === "failed")) return "failed";
  return verdicts.every((verdict) => verdict === "expected") ? "passed" : "skipped";
}

export function collectResults(suite, results = [], parentFile = "") {
  const file = suite.file ?? parentFile;
  for (const child of suite.suites ?? []) collectResults(child, results, file);
  for (const spec of suite.specs ?? []) {
    results.push({ file: spec.file ?? file, title: spec.title, status: specStatus(spec) });
  }
  return results;
}

export function caseOutcome(results, reference) {
  const statuses = results
    .filter(
      (entry) => entry.file === reference.spec && namesConcreteTitle(reference.title, entry.title),
    )
    .map((entry) => entry.status);
  if (statuses.length === 0) return "not-run";
  for (const outcome of ["failed", "flaky", "skipped"]) {
    if (statuses.includes(outcome)) return outcome;
  }
  return "passed";
}

function journeyState(journey, outcomes) {
  if (outcomes.length === 0) return "gap";
  if (outcomes.includes("failed") || outcomes.includes("flaky")) return "red";
  if (outcomes.every((outcome) => outcome === "passed")) {
    return journey.status === "partial" ? "partial" : "green";
  }
  return outcomes.includes("passed") ? "partly-run" : "not-run";
}

export function journeyReport(catalogue, results) {
  return catalogue.journeys.map((journey) => {
    const cases = journey.cases.map((reference) => ({
      ...reference,
      outcome: caseOutcome(results, reference),
    }));
    const state = journeyState(
      journey,
      cases.map((entry) => entry.outcome),
    );
    return { id: journey.id, goal: journey.goal, state, cases };
  });
}

function failureSection(result) {
  const failures = result.journeys.flatMap((journey) =>
    journey.cases
      .filter(({ outcome }) => outcome === "failed" || outcome === "flaky")
      .map((entry) => `- ${journey.id} · ${entry.outcome} · ${entry.spec} · ${entry.title}`),
  );
  if (result.globalErrors > 0) failures.push(`- Playwright errors: ${String(result.globalErrors)}`);
  const { failed, flaky } = result.counts;
  if (failed + flaky > 0) {
    failures.unshift(`- Runner totals: ${String(failed)} failed, ${String(flaky)} flaky`);
  }
  return failures.length ? ["", "## Failures", "", ...failures] : [];
}

function summaryMarkdown(result) {
  const lines = [
    `# Release lab: Keiko ${result.productVersion} (${result.from})`,
    "",
    `Lab version ${result.labVersion}; tests: ${String(result.counts.passed)} passed, ${String(
      result.counts.failed,
    )} failed, ${String(result.counts.flaky)} flaky, ${String(result.counts.skipped)} skipped.`,
    "",
    "| Journey | State | Goal |",
    "| --- | --- | --- |",
    ...result.journeys.map(
      (entry) => `| ${entry.id} | ${entry.state} | ${entry.goal.replaceAll("|", "\\|")} |`,
    ),
    ...failureSection(result),
  ];
  return `${lines.join("\n")}\n`;
}

export function runPlaywright(run, jsonPath, spawn = spawnSync, host = process.env) {
  // Invoke the installed runner directly so npm cannot add startup options.
  const args = [
    createRequire(import.meta.url).resolve("@playwright/test/cli"),
    "test",
    "--config",
    "tests/e2e/config/playwright.config.ts",
    "--project=chromium",
    "--grep",
    run.grep,
    "--reporter=line,json",
  ];
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-release-"));
  try {
    const record = join(run.out, "artifact", "artifact.json");
    return spawn(process.execPath, args, {
      cwd: repoRoot,
      stdio: "inherit",
      env: playwrightEnvironment(root, record, jsonPath, host),
    });
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function countStatuses(results) {
  const count = (status) => results.filter((entry) => entry.status === status).length;
  return {
    passed: count("passed"),
    failed: count("failed"),
    flaky: count("flaky"),
    skipped: count("skipped"),
  };
}

function journeyCounts(journeys) {
  const counts = { green: 0, partial: 0, red: 0, "partly-run": 0, "not-run": 0, gap: 0 };
  for (const { state } of journeys) counts[state] += 1;
  return counts;
}

export function runReleaseLab(argv, { prepare = prepareArtifact, play = runPlaywright } = {}) {
  const { prepare: args, run } = splitArgs(argv);
  mkdirSync(run.out, { recursive: true });
  // A report from an earlier run must never stand in for this one.
  for (const name of REPORT_FILES) rmSync(join(run.out, name), { force: true });
  const metadata = {
    schemaVersion: 1,
    date: new Date().toISOString(),
    nodeVersion: process.version,
    os: `${process.platform} ${release()}`,
    playwrightVersion: createRequire(import.meta.url)("@playwright/test/package.json").version,
    grep: run.grep,
  };
  const resultPath = join(run.out, "result.json");
  let evidence;
  try {
    evidence = gatherEvidence(run, args, prepare, play);
  } catch (error) {
    writeFileSync(resultPath, JSON.stringify({ ...metadata, trustworthy: false }) + "\n");
    throw error;
  }
  const exit = evidence?.exit ?? 2;
  const result = { ...metadata, ...evidence?.result, trustworthy: exit !== 2 };
  if (evidence) writeFileSync(join(run.out, "summary.md"), summaryMarkdown(result));
  writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`release-lab: report in ${run.out}\n`);
  return exit;
}

function gatherEvidence(run, args, prepare, play) {
  const version = labVersion();
  const artifact = prepare(parsePrepareArgs(args));
  const jsonPath = join(run.out, "playwright.json");
  const playwright = play(run, jsonPath);
  if (!existsSync(jsonPath)) {
    process.stderr.write("release-lab: Playwright wrote no report; see its output above.\n");
    return undefined;
  }
  const report = JSON.parse(readFileSync(jsonPath, "utf8"));
  const results = collectResults(report);
  const journeys = journeyReport(
    JSON.parse(readFileSync(join(repoRoot, CATALOGUE), "utf8")),
    results,
  );
  const result = {
    grep: run.grep,
    productVersion: artifact.productVersion,
    from: artifact.from,
    labVersion: version,
    counts: countStatuses(results),
    globalErrors: (report.errors ?? []).length,
    journeys,
    journeyCounts: journeyCounts(journeys),
  };
  return { result, exit: releaseLabExitCode(result, playwright.status) };
}

function hasTimeAdvanceProof(journeys) {
  const checks = journeys
    .filter((journey) => journey.id === "J22")
    .flatMap((journey) => journey.cases)
    .filter(
      (entry) => entry.spec === "user-findings.spec.ts" && entry.title.startsWith("uf-4630 "),
    );
  return checks.length === 1 && checks[0].outcome === "passed";
}

export function releaseLabExitCode(result, playwrightStatus) {
  // A run in which nothing passed proves nothing, even when nothing failed.
  if (!Number.isInteger(playwrightStatus) || result.globalErrors > 0 || result.counts.passed === 0)
    return 2;
  const red = playwrightStatus !== 0 || result.counts.failed > 0 || result.counts.flaky > 0;
  if (red) return 1;
  if (result.counts.skipped > 0) return 2;
  if (result.grep === "@smoke" && !hasTimeAdvanceProof(result.journeys)) return 2;
  return 0;
}

if (isLabEntryPoint(import.meta.url)) {
  try {
    process.exitCode = runReleaseLab(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `release-lab: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
