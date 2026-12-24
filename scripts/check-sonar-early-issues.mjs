#!/usr/bin/env node
// The answer of the early SonarCloud analysis: the open issues of this pull request, minutes into the
// run. It decides nothing (coverage-sonar and its gate do), but it never reads as clean without an
// answer: no scanner report, a failed or unfinished analysis and an analysis of another commit are
// all red, and say that nothing was measured.

import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { sonarJson } from "./check-sonar-pr-quality-gate.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { sanitizeField } from "./report-local-sonar-findings.mjs";
import { SONAR_PROJECT_KEY } from "./sonar-quality-gate-contract.mjs";

const POLL_MILLISECONDS = 5_000;
const POLLS = 36;
export const POLL_BUDGET_MILLISECONDS = POLLS * POLL_MILLISECONDS;
const LISTED = 100;
const TASK_ID = /^ceTaskId=([A-Za-z0-9_-]+)$/mu;

export function taskId(reportTask) {
  const id = TASK_ID.exec(reportTask)?.[1];
  if (id === undefined) throw new Error("the scanner's report names no analysis task.");
  return id;
}

// One budget of waits for everything this answer waits for, so that it ends before the job's limit.
function budget(wait) {
  let left = POLLS;
  return async (failure) => {
    left -= 1;
    if (left <= 0) throw new Error(failure);
    await wait(POLL_MILLISECONDS);
  };
}

async function processed({ id, load, token, pause }) {
  for (;;) {
    const status = (await load(`/api/ce/task?id=${id}`, token)).task?.status;
    if (status === "SUCCESS") return;
    if (status === "FAILED" || status === "CANCELED") {
      throw new Error(`SonarCloud did not process the analysis (${status}).`);
    }
    await pause("SonarCloud did not finish processing the analysis in time."); // NOSONAR javascript:S9382 -- a poll: each wait depends on the previous answer
  }
}

// The issue count SonarCloud stores with the pull request when it processes an analysis.
function countedFor({ pullRequests }, pullRequest, headSha) {
  const entry = pullRequests?.find((candidate) => candidate.key === pullRequest);
  if (entry?.commit?.sha !== headSha) {
    throw new Error("SonarCloud's analysis is not of this head commit.");
  }
  const counts = [entry.status?.bugs, entry.status?.vulnerabilities, entry.status?.codeSmells];
  if (!counts.every(Number.isSafeInteger)) throw new Error("SonarCloud named no issue count.");
  return counts.reduce((sum, count) => sum + count, 0);
}

// The list of issues is filled a moment after the analysis counts as processed. An empty list is an
// answer only when the stored count is zero too.
async function openIssues({ headSha, load, pullRequest, token, pause }) {
  const project = encodeURIComponent(SONAR_PROJECT_KEY);
  const pr = encodeURIComponent(pullRequest);
  const search = `/api/issues/search?componentKeys=${project}&pullRequest=${pr}&resolved=false&ps=${String(LISTED)}`;
  for (;;) {
    const reads = [
      load(`/api/project_pull_requests/list?project=${project}`, token),
      load(search, token),
    ];
    const [list, issues] = await Promise.all(reads); // NOSONAR javascript:S9382 -- a poll
    const counted = countedFor(list, pullRequest, headSha);
    if (!Number.isSafeInteger(issues.total)) throw new Error("SonarCloud named no issue total.");
    if (issues.total > 0 || counted === 0) return issues;
    await pause(`SonarCloud counts ${String(counted)} open issue(s) but lists none.`); // NOSONAR javascript:S9382 -- same poll
  }
}

export function renderIssues(payload) {
  return (payload.issues ?? []).map(
    (issue) =>
      `  ${sanitizeField(issue.rule, "unknown")}  ${sanitizeField(issue.component, "")}:` +
      `${String(Number.isSafeInteger(issue.line) ? issue.line : 0)}\n    ` +
      sanitizeField(issue.message, ""),
  );
}

export async function reportEarlyIssues({
  headSha,
  load = sonarJson,
  log = console.log,
  pullRequest,
  reportTask,
  token,
  wait = delay,
}) {
  const pause = budget(wait);
  await processed({ id: taskId(reportTask), load, token, pause });
  const issues = await openIssues({ headSha, load, pullRequest, token, pause });
  if (issues.total === 0) {
    log(
      `sonar-early: PASS - SonarCloud has no open issue at ${headSha}. ` +
        "Coverage and scanner warnings are judged by coverage-sonar.",
    );
    return 0;
  }
  log(
    [
      `sonar-early: ${String(issues.total)} open SonarCloud issue(s).`,
      ...renderIssues(issues),
    ].join("\n"),
  );
  return 1;
}

function inputsFrom(env) {
  const names = ["SONAR_HEAD_SHA", "SONAR_PULL_REQUEST", "SONAR_REPORT_TASK"];
  const [headSha, pullRequest, reportTaskPath] = names.map((name) => env[name]);
  if (!headSha || !pullRequest || !reportTaskPath) {
    throw new Error(`${names.join(", ")} are required.`);
  }
  return { headSha, pullRequest, reportTaskPath, token: env.SONAR_TOKEN };
}

export async function executeEarlyIssuesCli({
  env = process.env,
  error = console.error,
  read = readFileSync,
  report = reportEarlyIssues,
  setExitCode = (value) => (process.exitCode = value),
} = {}) {
  try {
    const { reportTaskPath, ...inputs } = inputsFrom(env);
    setExitCode(await report({ ...inputs, reportTask: read(reportTaskPath, "utf8") }));
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    error(`sonar-early: NOT MEASURED - ${reason} coverage-sonar still decides.`);
    setExitCode(1);
  }
}

if (isMainModule(import.meta.url)) await executeEarlyIssuesCli();
