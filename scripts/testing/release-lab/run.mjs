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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { namesConcreteTitle } from "./journey-match.mjs";
import {
  assertLabOutputPath,
  flagValue,
  parseArgs as parsePrepareArgs,
  prepareArtifact,
} from "./prepare-artifact.mjs";
import { assertCmdQuotable, hostCommand } from "./windows-command.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CATALOGUE = join("tests", "e2e", "journeys", "catalogue.json");
const LAB_SOURCE_ROOTS = ["tests/e2e", "scripts/testing/release-lab"];
const REPORT_FILES = ["playwright.json", "result.json", "summary.md"];

export function splitArgs(argv, platform = process.platform) {
  const prepare = [];
  const run = { out: join(repoRoot, ".keiko-lab", "release"), grep: "@smoke" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--grep" || argument === "--out") {
      const value = flagValue(argv, index, argument);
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
 * The lab's own version includes the exact bytes of present tracked and non-ignored sources.
 */
export function labVersion(root = repoRoot) {
  const listed = spawnSync(
    "git",
    ["ls-files", "-z", "-co", "--exclude-standard", "--", ...LAB_SOURCE_ROOTS],
    {
      cwd: root,
      encoding: "utf8",
    },
  );
  if (listed.status !== 0) throw new Error("git ls-files failed; the lab needs a git checkout");
  const hash = createHash("sha256");
  for (const file of [...new Set(listed.stdout.split("\0").filter(Boolean))].sort()) {
    try {
      const bytes = readFileSync(join(root, file));
      hash.update(`${file}\0${String(bytes.length)}\0`);
      hash.update(bytes);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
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
  return verdicts.every((verdict) => verdict === "expected") ? "passed" : "skipped";
}

export function collectResults(suite, results = [], parentFile = "") {
  const file = suite.file ?? parentFile;
  for (const child of suite.suites ?? []) collectResults(child, results, file);
  for (const spec of suite.specs ?? []) {
    const status = specStatus(spec);
    const traces = [
      ...new Set((spec.tests ?? []).flatMap((test) => (test.results ?? []).flatMap(tracePaths))),
    ];
    results.push({ file: spec.file ?? file, title: spec.title, status, traces });
  }
  return results;
}

function tracePaths(result) {
  return (result.attachments ?? []).flatMap(({ name, path }) => {
    if (name !== "trace" || typeof path !== "string") return [];
    const localPath = relative(repoRoot, resolve(repoRoot, path));
    if (
      !localPath ||
      isAbsolute(localPath) ||
      localPath === ".." ||
      localPath.startsWith(`..${sep}`)
    )
      return [];
    return [localPath.split(sep).join("/")];
  });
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
    return {
      id: journey.id,
      goal: journey.goal,
      state,
      cases,
      gap: journey.gap,
      userFindings: journey.userFindings,
    };
  });
}

function summaryMarkdown(result) {
  const lines = [
    `# Release lab: Keiko ${result.productVersion} (${result.from})`,
    "",
    `Lab version ${result.labVersion}; tests: ${String(result.counts.passed)} passed, ${String(
      result.counts.failed,
    )} failed, ${String(result.counts.flaky)} flaky, ${String(result.counts.skipped)} skipped.`,
    ...(result.trustworthy ? [] : ["The run did not produce trustworthy evidence."]),
    "",
    "| Journey | State | Goal | User findings | Gap |",
    "| --- | --- | --- | --- | --- |",
    ...result.journeys.map(
      (entry) =>
        `| ${entry.id} | ${entry.state} | ${markdownCell(entry.goal)} | ${(entry.userFindings ?? []).map((issue) => `#${String(issue)}`).join(", ")} | ${markdownCell(entry.gap ?? "")} |`,
    ),
    ...failureLines(result.failures),
  ];
  return `${lines.join("\n")}\n`;
}

function markdownCell(text) {
  return text.replaceAll("|", "\\|").replace(/\r?\n/gu, " ");
}

function failureLines(failures) {
  if (failures.length === 0) return [];
  const lines = failures.map(({ file, title, status, traces }) => {
    const locations = traces.length ? ` — ${traces.map((trace) => `\`${trace}\``).join(", ")}` : "";
    return `- ${markdownCell(title)} (${file}, ${status})${locations}`;
  });
  return ["", "## Failures", "", ...lines];
}

function runPlaywright(run, jsonPath) {
  const npx = hostCommand("npx", [
    "playwright",
    "test",
    "--config",
    "tests/e2e/config/playwright.config.ts",
    "--project=chromium",
    "--grep",
    run.grep,
    "--reporter=line,json",
  ]);
  return spawnSync(npx.command, npx.args, {
    cwd: repoRoot,
    stdio: "inherit",
    // SECURITY-SHELL-OK: true on win32 only, to run npx.cmd; hostCommand quotes every argument
    // and refuses one that a quoted cmd.exe argument cannot carry literally.
    shell: npx.shell,
    env: {
      ...labTestEnvironment(process.env),
      KEIKO_E2E_ARTIFACT: join(run.out, "artifact", "artifact.json"),
      PLAYWRIGHT_JSON_OUTPUT_NAME: jsonPath,
    },
  });
}

const LAB_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "LANG",
  "LC_ALL",
  "CI",
  "PLAYWRIGHT_BROWSERS_PATH",
]);

export function labTestEnvironment(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => LAB_ENV_KEYS.has(key.toUpperCase())),
  );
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

export function reportOutcome(report, catalogue, playwrightStatus) {
  const results = collectResults(report ?? {});
  const counts = countStatuses(results);
  const globalErrors = (report?.errors ?? []).length;
  const journeys = journeyReport(catalogue, results);
  const byState = Map.groupBy(journeys, (entry) => entry.state);
  const journeyCounts = Object.fromEntries(
    [...byState].map(([state, entries]) => [state, entries.length]),
  );
  const failures = results.filter(({ status }) => status === "failed" || status === "flaky");
  const exitCode = labExitCode(counts, globalErrors, playwrightStatus);
  return {
    counts,
    globalErrors,
    journeys,
    journeyCounts,
    failures,
    exitCode,
    trustworthy: exitCode !== 2,
  };
}

function labExitCode(counts, globalErrors, playwrightStatus) {
  if (globalErrors > 0 || playwrightStatus === null) return 2;
  if (counts.failed > 0 || counts.flaky > 0) return 1;
  return counts.passed > 0 && playwrightStatus === 0 ? 0 : 2;
}

function writeReport(run, artifact, version, report, outcome) {
  const result = {
    schemaVersion: 1,
    productVersion: artifact.productVersion ?? null,
    from: artifact.from,
    labVersion: version,
    grep: run.grep,
    recordedAt: new Date().toISOString(),
    toolchain: {
      node: process.version,
      os: process.platform,
      osRelease: release(),
      arch: process.arch,
      playwright: report?.config?.version ?? null,
    },
    ...outcome,
  };
  writeFileSync(join(run.out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(run.out, "summary.md"), summaryMarkdown(result));
  process.stdout.write(`release-lab: report in ${run.out}\n`);
  return result.exitCode;
}

function main(argv) {
  const { prepare, run } = splitArgs(argv);
  const options = parsePrepareArgs(prepare);
  assertLabOutputPath(run.out);
  mkdirSync(run.out, { recursive: true });
  // A report from an earlier run must never stand in for this one.
  for (const name of REPORT_FILES) rmSync(join(run.out, name), { force: true });
  const catalogue = JSON.parse(readFileSync(join(repoRoot, CATALOGUE), "utf8"));
  const version = labVersion();
  let artifact = { from: options.from };
  let report;
  let status = null;
  try {
    artifact = prepareArtifact(options);
    const jsonPath = join(run.out, "playwright.json");
    const playwright = runPlaywright(run, jsonPath);
    if (!existsSync(jsonPath)) throw new Error("Playwright wrote no report; see its output above.");
    report = JSON.parse(readFileSync(jsonPath, "utf8"));
    status = playwright.status;
  } catch (error) {
    process.stderr.write(
      `release-lab: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  return writeReport(run, artifact, version, report, reportOutcome(report, catalogue, status));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `release-lab: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
