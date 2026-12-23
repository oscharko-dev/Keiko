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

async function processed({ id, load, token, wait }) {
  for (let poll = 0; poll < POLLS; poll += 1) {
    const status = (await load(`/api/ce/task?id=${id}`, token)).task?.status;
    if (status === "SUCCESS") return;
    if (status === "FAILED" || status === "CANCELED") {
      throw new Error(`SonarCloud did not process the analysis (${status}).`);
    }
    await wait(POLL_MILLISECONDS);
  }
  throw new Error("SonarCloud did not finish processing the analysis in time.");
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
  await processed({ id: taskId(reportTask), load, token, wait });
  const project = encodeURIComponent(SONAR_PROJECT_KEY);
  const pr = encodeURIComponent(pullRequest);
  const [list, issues] = await Promise.all([
    load(`/api/project_pull_requests/list?project=${project}`, token),
    load(
      `/api/issues/search?componentKeys=${project}&pullRequest=${pr}&resolved=false&ps=${String(LISTED)}`,
      token,
    ),
  ]);
  const commit = list.pullRequests?.find((entry) => entry.key === pullRequest)?.commit?.sha;
  if (commit !== headSha) throw new Error("SonarCloud's analysis is not of this head commit.");
  if (!Number.isSafeInteger(issues.total)) throw new Error("SonarCloud named no issue total.");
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
