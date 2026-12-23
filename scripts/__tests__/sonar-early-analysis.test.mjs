import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  executeEarlyIssuesCli,
  POLL_BUDGET_MILLISECONDS,
  reportEarlyIssues,
  taskId,
} from "../check-sonar-early-issues.mjs";
import {
  evaluateSonarPullRequest,
  runSonarPullRequestGate,
  runSonarPullRequestGateCli,
} from "../check-sonar-pr-quality-gate.mjs";

// The early SonarCloud analysis answers minutes into a pull-request run. It decides nothing, and the
// final gate never takes it for its own.
const workflow = parse(
  readFileSync(join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"),
);
const early = workflow.jobs["sonar-early"];
const final = workflow.jobs["coverage-sonar"];
const stepOf = (job, name) => job.steps.find((entry) => entry.name === name);
const HEAD = "a".repeat(40);

const counts = (codeSmells) => ({ bugs: 0, vulnerabilities: 0, codeSmells });

function cloud({
  status = "SUCCESS",
  commit = HEAD,
  issues = { issues: [], total: 0 },
  counted = counts(issues.total ?? 0),
} = {}) {
  return vi.fn(async (path) => {
    if (path.startsWith("/api/ce/task")) return { task: { status } };
    if (path.startsWith("/api/project_pull_requests")) {
      return { pullRequests: [{ commit: { sha: commit }, key: "7", status: counted }] };
    }
    return issues;
  });
}

const report = (load, log = vi.fn()) =>
  reportEarlyIssues({
    headSha: HEAD,
    load,
    log,
    pullRequest: "7",
    reportTask: "projectKey=p\nceTaskId=AZ-1_x\n",
    token: "t",
    wait: () => Promise.resolve(),
  });

async function cli(overrides) {
  const error = vi.fn();
  const setExitCode = vi.fn();
  await executeEarlyIssuesCli({
    env: { SONAR_HEAD_SHA: HEAD, SONAR_PULL_REQUEST: "7", SONAR_REPORT_TASK: "r" },
    error,
    read: () => "ceTaskId=abc",
    setExitCode,
    ...overrides,
  });
  return { code: setExitCode.mock.calls[0][0], said: String(error.mock.calls[0]?.[0] ?? "") };
}

describe("the early SonarCloud answer", () => {
  it("is green only on zero open issues", async () => {
    expect(await report(cloud())).toBe(0);
  });

  it("is red on open issues and names them, without control characters", async () => {
    const log = vi.fn();
    const issues = {
      total: 1,
      issues: [{ rule: "javascript:S7757", component: "p:a.mjs", line: 3, message: "x\u001b[2J" }],
    };

    expect(await report(cloud({ issues }), log)).toBe(1);
    expect(log.mock.calls[0][0]).toContain("javascript:S7757  p:a.mjs:3");
    expect(log.mock.calls[0][0]).not.toContain("\u001b");
  });

  it("waits for the issue list while SonarCloud already counts issues (#4971)", async () => {
    const counted = counts(1);
    const late = { total: 1, issues: [{ rule: "javascript:S4624", component: "p:a.mjs" }] };
    const answers = [{ total: 0, issues: [] }, late];
    const load = cloud({ counted });
    const served = load.getMockImplementation();
    load.mockImplementation((path) =>
      path.startsWith("/api/issues/search") ? Promise.resolve(answers.shift()) : served(path),
    );

    expect(await report(load)).toBe(1);
    expect(answers).toHaveLength(0);
  });

  it.each([
    ["counted issues that are never listed", cloud({ counted: counts(2) }), "but lists none"],
    ["an answer without an issue count", cloud({ counted: {} }), "named no issue count"],
    ["a failed analysis", cloud({ status: "FAILED" }), "did not process"],
    ["a cancelled analysis", cloud({ status: "CANCELED" }), "did not process"],
    ["an analysis that never finishes", cloud({ status: "PENDING" }), "in time"],
    ["an analysis of another commit", cloud({ commit: "b".repeat(40) }), "not of this head"],
    ["an answer without a total", cloud({ issues: {} }), "no issue total"],
  ])("never passes %s", async (_, load, reason) => {
    await expect(report(load)).rejects.toThrow(reason);
  });

  it("is red and says not measured when the scan left no report", async () => {
    const missing = await cli({
      read: () => {
        throw new Error("ENOENT: no report-task.txt.");
      },
    });
    const empty = await cli({ read: () => "" });

    expect(missing.code).toBe(1);
    expect(missing.said).toContain("NOT MEASURED");
    expect(empty.said).toContain("names no analysis task");
    expect(() => taskId("ceTaskId=a&b=1")).toThrow("names no analysis task");
  });

  it("refuses to run without its inputs", async () => {
    expect((await cli({ env: {} })).code).toBe(1);
  });
});

describe("the final gate and the early analysis", () => {
  const gateOf = (analysisDate) =>
    evaluateSonarPullRequest({
      analysis: { analysisDate, commitSha: HEAD, qualityGateStatus: "OK" },
      headSha: HEAD,
      issuesTotal: 0,
      measures: { new_violations: 0 },
      scanStartedAt: "2026-12-22T10:30:00Z",
    });
  const refused = "SonarCloud's latest analysis is not the one this job's scan made.";

  it("refuses an analysis of the same commit made before its own scan started", () => {
    expect(gateOf("2026-12-22T10:05:00+0000")).toContain(refused);
    expect(gateOf(undefined)).toContain(refused);
    expect(gateOf("2026-12-22T10:30:00+0000")).not.toContain(refused);
    expect(gateOf("2026-12-22T10:41:07+0000")).not.toContain(refused);
  });

  it("forwards that start from the entry point to the verdict", async () => {
    const gate = (analysisDate) =>
      runSonarPullRequestGate({
        headSha: HEAD,
        load: (path) => {
          if (path.includes("project_pull_requests")) {
            const status = { qualityGateStatus: "OK" };
            const entry = { analysisDate, commit: { sha: HEAD }, key: "7", status };
            return Promise.resolve({ pullRequests: [entry] });
          }
          if (path.includes("issues/search")) return Promise.resolve({ total: 0 });
          const measure = { metric: "new_violations", periods: [{ value: "0" }] };
          return Promise.resolve({ component: { measures: [measure] } });
        },
        log: vi.fn(),
        pullRequest: "7",
        scanStartedAt: "2026-12-22T10:30:00Z",
      });

    await expect(gate("2026-12-22T10:05:00+0000")).rejects.toThrow(refused);
    await expect(gate("2026-12-22T10:41:07+0000")).rejects.not.toThrow(refused);
  });

  it("requires the start of its own scan", async () => {
    const env = { SONAR_HEAD_SHA: HEAD, SONAR_PULL_REQUEST: "7" };

    await expect(runSonarPullRequestGateCli({ env, run: vi.fn() })).rejects.toThrow(
      "SONAR_SCAN_STARTED_AT",
    );
  });

  it("is given that start by the job's own scan, which writes it before the scanner runs", () => {
    const scan = stepOf(final, "SonarCloud CI-based analysis (ADR-0131 / ADR-0134)");

    expect(scan.id).toBe("sonar-scan");
    expect(scan.run.indexOf('echo "started=')).toBeGreaterThanOrEqual(0);
    expect(scan.run.indexOf('echo "started=')).toBeLessThan(scan.run.indexOf('sonar-scanner"'));
    expect(
      stepOf(final, "Verify SonarCloud Banking Grade pull-request evidence").env,
    ).toMatchObject({ SONAR_SCAN_STARTED_AT: "${{ steps.sonar-scan.outputs.started }}" });
  });

  it("starts only after the early analysis has ended, whatever its result", () => {
    expect(final.needs).toContain("sonar-early");
    expect(final.if).toContain("!cancelled()");
    expect(early["continue-on-error"]).toBe(true);
    expect(workflow.jobs.ci.needs).not.toContain("sonar-early");
  });
});

describe("who gets the early SonarCloud analysis", () => {
  const cloudSteps = [
    "Scope the early SonarCloud analysis to the changed files",
    "Analyse the changed files with SonarCloud",
    "Report the open SonarCloud issues",
  ];

  it("is this repository's own pull requests, never a fork or Dependabot", () => {
    expect(early.env.SONARCLOUD_ANSWERS).toBe(
      "${{ github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]' && needs.verified-tree.outputs.hotfix-lane != 'true' }}",
    );
    expect(stepOf(early, cloudSteps[0]).if).toBe("${{ env.SONARCLOUD_ANSWERS == 'true' }}");
    for (const name of cloudSteps.slice(1)) {
      expect(stepOf(early, name).if).toContain("steps.early-scope.outputs.scan == 'true'");
    }
  });

  it("hands the credential to those steps only", () => {
    const holding = early.steps
      .filter((entry) => JSON.stringify(entry.env ?? {}).includes("secrets.SONAR_TOKEN"))
      .map((entry) => entry.name);

    expect(holding).toEqual(cloudSteps);
    expect(JSON.stringify(early.env)).not.toContain("secrets.");
  });

  it("leaves a fork the local analyzer", () => {
    expect(stepOf(early, "Report Sonar findings on new lines").if).toBe(
      "${{ env.SONARCLOUD_ANSWERS != 'true' }}",
    );
  });

  it("never takes a hotfix, which has no final analysis to follow", () => {
    expect(early.env.SONARCLOUD_ANSWERS).toContain("hotfix-lane != 'true'");
    expect(final.if).toContain("hotfix-lane != 'true'");
  });

  it("judges no coverage, which does not exist yet", () => {
    expect(stepOf(early, cloudSteps[0]).run).toContain("--without-coverage");
    expect(stepOf(early, cloudSteps[1]).run).toContain("-Dsonar.coverage.exclusions='**/*'");
  });

  it("reads the report the scanner writes into its working directory", () => {
    expect(stepOf(early, cloudSteps[1]).run).toContain(
      '-Dsonar.working.directory="$RUNNER_TEMP/sonar-early-work"',
    );
    expect(stepOf(early, cloudSteps[2]).env.SONAR_REPORT_TASK).toBe(
      "${{ runner.temp }}/sonar-early-work/report-task.txt",
    );
  });

  it("ends its scan and its wait before the job's own limit would", () => {
    const [, kill, scan] = /timeout --kill-after=(\d+)s (\d+)m/u.exec(
      stepOf(early, cloudSteps[1]).run,
    );
    const setupMinutes = 5;
    const answer = Number(scan) + (Number(kill) + POLL_BUDGET_MILLISECONDS / 1000) / 60;

    expect(answer + setupMinutes).toBeLessThan(early["timeout-minutes"]);
  });

  it("shares the final analysis's one-at-a-time group", () => {
    expect(early.concurrency).toEqual(final.concurrency);
  });

  it("downloads the same pinned scanner as the final analysis, with the same digest check", () => {
    const commands = (job) =>
      stepOf(job, "Download Sonar Scanner CLI")
        .run.split("\n")
        .filter((line) => !line.startsWith("#"));

    expect(commands(early)).toEqual(commands(final));
  });
});
