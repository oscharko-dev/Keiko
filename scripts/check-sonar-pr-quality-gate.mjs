#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { parseChangedFiles } from "./check-mutation-scope.mjs";
import { LCOV_CANDIDATES, readReports } from "./check-new-code-coverage.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { newCodeCoverage, parseDiffAddedLines } from "./lib/new-code-coverage.mjs";
import {
  isCoverableProductSource,
  sonarWildcardMatcher,
  systemGitExecutable,
} from "./sonar-analysis-scope.mjs";
import {
  KEIKO_GATE_ID,
  KEIKO_REPOSITORY_GATE_CONTRACT,
  SONAR_MAIN_BRANCH,
  SONAR_ORGANIZATION,
  SONAR_PROJECT_KEY,
  countAwareRateFailures,
  gateContractFailures,
} from "./sonar-quality-gate-contract.mjs";

const sonarBaseUrl = "https://sonarcloud.io";

function finiteNumber(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// What the pull request's gate and, once a night, dev's gate both judge.
export function evaluateSonarAnalysis({
  analysis,
  analyzable = true,
  customGate,
  headSha,
  issuesTotal,
  measures,
  overallMeasures,
}) {
  return [
    ...analysisFailures(analysis, headSha),
    ...findingFailures(issuesTotal, measures, analyzable),
    ...coverageFailures(measures, analyzable),
    ...duplicationFailures(measures, analyzable),
    ...newHotspotFailures(measures, analyzable),
    ...overallHotspotFailures(overallMeasures),
    ...gateContractFailures(customGate),
  ];
}

// A pull request has two things dev has not: an earlier analysis of the same head may exist, and the
// run holds the change and its coverage reports to compare the analysis with.
export function evaluateSonarPullRequest(evidence) {
  return [
    ...ownAnalysisFailures(evidence.analysis, evidence.scanStartedAt),
    ...unjudgedLineFailures(evidence),
    ...evaluateSonarAnalysis(evidence),
  ];
}

function namedCommit(commitSha) {
  return /^[0-9a-f]{40}$/u.test(commitSha ?? "") ? commitSha : "none";
}

function analysisFailures(analysis, headSha) {
  const failures = [];
  if (analysis === undefined) failures.push("SonarCloud has no analysis for this pull request.");
  if (analysis?.commitSha !== headSha) {
    failures.push(
      "SonarCloud analysis is not bound to the current head commit " +
        `(expected ${headSha}, found ${namedCommit(analysis?.commitSha)}).`,
    );
  }
  if (analysis?.qualityGateStatus !== KEIKO_REPOSITORY_GATE_CONTRACT.nativeGateStatus)
    failures.push(`SonarCloud native quality gate is ${analysis?.qualityGateStatus ?? "missing"}.`);
  return failures;
}

// The commit alone does not name the analysis: an earlier run or attempt of the same head may have
// left one. This gate judges only an analysis made after its own scan started.
function ownAnalysisFailures(analysis, scanStartedAt) {
  const started = Date.parse(scanStartedAt ?? "");
  const analysed = Date.parse(analysis?.analysisDate ?? "");
  // A date that cannot be read proves nothing.
  if (Number.isNaN(started) || Number.isNaN(analysed) || analysed < started) {
    return ["SonarCloud's latest analysis is not the one this job's scan made."];
  }
  return [];
}

function findingFailures(issuesTotal, measures, analyzable) {
  return [
    ...issueTotalFailures(issuesTotal),
    ...violationFailures(measures),
    ...lineCountFailures(measures, analyzable),
  ];
}

function issueTotalFailures(issuesTotal) {
  if (issuesTotal === undefined) return ["SonarCloud issue total is missing."];
  if (issuesTotal !== KEIKO_REPOSITORY_GATE_CONTRACT.unresolvedPullRequestIssuesMaximum) {
    return [`SonarCloud reports ${String(issuesTotal)} unresolved issue(s).`];
  }
  return [];
}

function violationFailures(measures) {
  if (measures.new_violations === undefined) return ["New-code violation metric is missing."];
  if (measures.new_violations !== KEIKO_REPOSITORY_GATE_CONTRACT.newViolationsMaximum)
    return [`SonarCloud reports ${String(measures.new_violations)} new violation(s).`];
  return [];
}

// The new-code re-checks (line count, coverage, duplication, new-code hotspots) re-verify what the
// native Keiko Banking Grade gate already enforces. They fail closed when SonarCloud omits a metric
// because, for a change that touches coverable product source, an absent metric means a partial or
// untrustworthy analysis. When `analyzable` is false the pull request changed no coverable product
// source (docs, workflow, or other non-lcov paths), so SonarCloud legitimately reports no new-code
// metrics and there is nothing for these re-checks to evaluate. The always-on checks — native gate
// status, gate contract, unresolved issues, new violations, and overall hotspot review — still run.
function lineCountFailures(measures, analyzable) {
  if (!analyzable) return [];
  return measures.new_lines === undefined ? ["New-code line count metric is missing."] : [];
}

function coverageFailures(measures, analyzable) {
  if (!analyzable) return [];
  if (measures.new_lines === undefined)
    return ["Cannot evaluate new-code coverage: Sonar did not report a new-code line count."];
  return countAwareRateFailures({
    count: measures.new_lines_to_cover,
    label: "New-code coverage",
    rate: measures.new_coverage,
    violates: (value) => value < KEIKO_REPOSITORY_GATE_CONTRACT.newCodeCoverageMinimum,
  });
}

// An analysis made without coverage counts no line to cover, its native gate says OK and no rate
// exists to fail. This run's own reports say whether there was anything to judge.
function unjudgedLineFailures({ analyzable = true, measurableLines, measures }) {
  if (!analyzable || measurableLines === 0) return [];
  if (measurableLines === undefined)
    return [
      "No coverage report of this run, or no base commit to compare it with: nothing confirms that " +
        "SonarCloud judged coverage.",
    ];
  if (measures.new_lines_to_cover > 0) return [];
  return [
    `SonarCloud judged no new line to cover, but this run's coverage reports record ` +
      `${String(measurableLines)}: its analysis was made without them.`,
  ];
}

// What SonarCloud never analyses can owe it no coverage.
function sonarIgnores(properties) {
  const patterns = properties
    .split(/\r\n?|\n/u)
    .filter((line) => /^sonar\.(?:coverage\.)?exclusions=/u.test(line))
    .flatMap((line) => line.slice(line.indexOf("=") + 1).split(","))
    .filter((pattern) => pattern.length > 0);
  const matchers = patterns.map((pattern) => sonarWildcardMatcher(pattern));
  return (path) => matchers.some((matches) => matches(path));
}

// The new lines of the change that this run's coverage reports recorded and SonarCloud analyses.
// Undefined without a base or a report: nothing can be said then, and the gate refuses. The lines
// are numbered as the measured tree numbers them: the reports and the scan are of the checked-out
// merge candidate, which holds what the base branch added above a changed line. Keep whitespace edits too.
// Git cannot distinguish indentation from a changed string literal. LCOV identifies executable lines.
export function measurableNewLines({
  base,
  execute = execFileSync,
  properties = readFileSync(new URL("../sonar-project.properties", import.meta.url), "utf8"),
  reports = readReports(LCOV_CANDIDATES),
  root = process.cwd(),
}) {
  if (base === undefined || base.length === 0 || reports === undefined) return undefined;
  const diff = execute(
    systemGitExecutable(),
    [
      "diff",
      "-U0",
      "--no-ext-diff",
      "--no-color",
      "--find-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      `${base}...HEAD`,
      "--",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  const ignored = sonarIgnores(properties);
  return newCodeCoverage({
    addedLinesByFile: parseDiffAddedLines(diff),
    inScope: (path) => isCoverableProductSource(path) && !ignored(path),
    lcov: reports.lcov,
  }).linesToCover;
}

function duplicationFailures(measures, analyzable) {
  if (!analyzable) return [];
  return countAwareRateFailures({
    count: measures.new_duplicated_lines,
    label: "New-code duplication",
    rate: measures.new_duplicated_lines_density,
    violates: (value) => value > KEIKO_REPOSITORY_GATE_CONTRACT.newCodeDuplicationMaximum,
  });
}

function newHotspotFailures(measures, analyzable) {
  if (!analyzable) return [];
  return countAwareRateFailures({
    count: measures.new_security_hotspots,
    label: "New-code security-hotspot review",
    rate: measures.new_security_hotspots_reviewed,
    violates: (value) => value < KEIKO_REPOSITORY_GATE_CONTRACT.newCodeHotspotReviewMinimum,
  });
}

// Determines whether the pull request changed any coverable product source. A base revision is
// required to compute the diff; without one we fail closed by treating the change as analyzable so
// the full new-code evidence is still required. Reuses the same diff shape as the sibling LCOV
// source-mapping gate so both gates classify changed files identically.
export function isAnalyzableChange({
  base,
  execute = execFileSync,
  head,
  root = process.cwd(),
} = {}) {
  if (base === undefined || base.length === 0) return true;
  const changed = parseChangedFiles(
    execute(
      systemGitExecutable(),
      ["diff", "--name-status", "--diff-filter=ACMR", `${base}...${head}`],
      { cwd: root, encoding: "utf8" },
    ),
  );
  return changed.some(isCoverableProductSource);
}

function overallHotspotFailures(measures = {}) {
  return countAwareRateFailures({
    count: measures.security_hotspots,
    label: "Overall security-hotspot review",
    rate: measures.security_hotspots_reviewed,
    violates: (value) => value < KEIKO_REPOSITORY_GATE_CONTRACT.overallHotspotReviewMinimum,
  });
}

export async function sonarJson(path, token, request = globalThis.fetch) {
  const headers =
    token === undefined || token.length === 0 ? {} : { Authorization: `Bearer ${token}` };
  const response = await request(`${sonarBaseUrl}${path}`, { headers });
  if (!response.ok) throw new Error(`SonarCloud API returned ${String(response.status)}.`);
  return response.json();
}

export function measuresFromPayload(payload) {
  return Object.fromEntries(
    (payload.component?.measures ?? []).map((measure) => [
      measure.metric,
      finiteNumber(measure.period?.value ?? measure.periods?.[0]?.value ?? measure.value),
    ]),
  );
}

// The pull-request list can still name the previous commit for a while after the scan has ended.
const ANALYSIS_WAIT_MS = 5 * 60_000;
const ANALYSIS_POLL_MS = 10_000;

async function pullRequestAnalysis(pullRequest, token, load) {
  const project = encodeURIComponent(SONAR_PROJECT_KEY);
  const list = await load(`/api/project_pull_requests/list?project=${project}`, token);
  const entry = list.pullRequests?.find((candidate) => candidate.key === pullRequest);
  return entry === undefined
    ? undefined
    : {
        analysisDate: entry.analysisDate,
        commitSha: entry.commit?.sha,
        qualityGateStatus: entry.status?.qualityGateStatus,
      };
}

/** Waits, within a fixed time, until the list names this job's analysis of the head. */
async function awaitOwnAnalysis({
  headSha,
  load = sonarJson,
  now = Date.now,
  pullRequest,
  scanStartedAt,
  sleep = delay,
  token,
}) {
  const deadline = now() + ANALYSIS_WAIT_MS;
  for (;;) {
    const analysis = await pullRequestAnalysis(pullRequest, token, load);
    const isOwn =
      analysis?.commitSha === headSha && ownAnalysisFailures(analysis, scanStartedAt).length === 0;
    if (isOwn || now() >= deadline) return analysis;
    await sleep(ANALYSIS_POLL_MS); // NOSONAR javascript:S9382 -- the next look follows this pause
  }
}

// Read after the list named the analysis, so that the counts are not older than it.
async function fetchEvidence(pullRequest, token, load = sonarJson) {
  const project = encodeURIComponent(SONAR_PROJECT_KEY);
  const pr = encodeURIComponent(pullRequest);
  const metrics =
    "new_coverage,new_duplicated_lines,new_duplicated_lines_density,new_lines,new_lines_to_cover,new_security_hotspots,new_security_hotspots_reviewed,new_violations";
  const overallMetrics = "security_hotspots,security_hotspots_reviewed";
  const organization = encodeURIComponent(SONAR_ORGANIZATION);
  const branch = encodeURIComponent(SONAR_MAIN_BRANCH);
  const [issues, measures, overall, customGate] = await Promise.all([
    load(
      `/api/issues/search?componentKeys=${project}&pullRequest=${pr}&resolved=false&ps=1`,
      token,
    ),
    load(
      `/api/measures/component?component=${project}&pullRequest=${pr}&metricKeys=${metrics}`,
      token,
    ),
    load(
      `/api/measures/component?component=${project}&branch=${branch}&metricKeys=${overallMetrics}`,
      token,
    ),
    load(`/api/qualitygates/show?organization=${organization}&id=${KEIKO_GATE_ID}`, token),
  ]);
  return {
    issuesTotal: finiteNumber(issues.total),
    measures: measuresFromPayload(measures),
    overallMeasures: measuresFromPayload(overall),
    customGate,
  };
}

export async function runSonarPullRequestGateCli(input = {}) {
  const env = input.env ?? process.env;
  const pullRequest = env.SONAR_PULL_REQUEST;
  const headSha = env.SONAR_HEAD_SHA;
  if (pullRequest === undefined || headSha === undefined)
    throw new Error("SONAR_PULL_REQUEST and SONAR_HEAD_SHA are required.");
  const scanStartedAt = env.SONAR_SCAN_STARTED_AT;
  if (Number.isNaN(Date.parse(scanStartedAt ?? "")))
    throw new Error("SONAR_SCAN_STARTED_AT must name when this job's scan started.");
  await (input.run ?? runSonarPullRequestGate)({
    base: env.SONAR_BASE_SHA,
    headSha,
    pullRequest,
    scanStartedAt,
    token: env.SONAR_TOKEN,
  });
}

export async function runSonarPullRequestGate({
  base,
  execute,
  headSha,
  load = sonarJson,
  log = console.log,
  pullRequest,
  reports,
  root,
  now,
  scanStartedAt,
  sleep,
  token,
}) {
  const analysis = await awaitOwnAnalysis({
    headSha,
    load,
    now,
    pullRequest,
    scanStartedAt,
    sleep,
    token,
  });
  const evidence = { analysis, ...(await fetchEvidence(pullRequest, token, load)) };
  const analyzable = isAnalyzableChange({ base, execute, head: headSha, root });
  const measurableLines = analyzable ? measurableNewLines({ base, execute, reports, root }) : 0;
  const failures = evaluateSonarPullRequest({
    ...evidence,
    analyzable,
    headSha,
    measurableLines,
    scanStartedAt,
  });
  if (failures.length > 0) throw new Error(failures.join(" "));
  log(`sonar-pr-quality-gate: PASS - PR #${pullRequest} is clean at ${headSha}.`);
}

export async function executeSonarPullRequestGateCli(input = {}) {
  try {
    await runSonarPullRequestGateCli(input);
  } catch (error) {
    (input.error ?? console.error)(
      `sonar-pr-quality-gate: FAIL - ${error instanceof Error ? error.message : String(error)}`,
    );
    (input.setExitCode ?? ((value) => (process.exitCode = value)))(1);
  }
}

if (isMainModule(import.meta.url)) await executeSonarPullRequestGateCli();
