import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { interpolate, expressionScope, evaluateCondition } from "../lib/ci-local/expressions.mjs";
import { portableMacReport } from "../report-portable-macs.mjs";

const source = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
const job = source.jobs.stage;
const attempt = { id: 52353587468, run_attempt: 2, head_sha: "a".repeat(40) };

function completed(platform_target) {
  return {
    name: interpolate(job.name, expressionScope({ matrix: { platform_target } })),
    run_id: attempt.id,
    run_attempt: 2,
    head_sha: attempt.head_sha,
    runner_id: 1000424949,
    status: "completed",
    conclusion: "success",
    steps: job.steps
      .filter(
        (step) =>
          step.name?.startsWith("Functionally smoke") ||
          step.name?.startsWith("Stage stable") ||
          step.name?.startsWith("Run executable secure-read") ||
          step.name === "Smoke test the staged artifact",
      )
      .map((step) => ({ name: step.name, conclusion: "success" })),
  };
}

function report(...jobs) {
  return portableMacReport(attempt, { total_count: jobs.length, jobs });
}

const arm = completed("macos-arm64");
const intel = completed("macos-x64");

describe("nightly portable results", () => {
  it("reports the unassigned runner in 52353587468 attempt 2 even if Intel completed", () => {
    const rows = report({ ...arm, runner_id: 0, conclusion: "cancelled", steps: [] }, intel);
    expect(rows).toEqual(["macos-arm64: not measured", "macos-x64: passed"]);
  });

  it("requires both measured smokes and preserves failures after assignment", () => {
    expect(report(arm, intel)).toEqual(["macos-arm64: passed", "macos-x64: passed"]);
    expect(report({ ...arm, conclusion: "failure" }, intel)).toContain("macos-arm64: failed");
    expect(report(arm, { ...intel, steps: [] })).toContain("macos-x64: not measured");
  });

  it.each([
    { runner_id: -1 },
    { runner_id: "0" },
    { run_id: 3 },
    { run_attempt: 1 },
    { head_sha: "b".repeat(40) },
    { status: "in_progress" },
    { conclusion: "cancelled" },
    { steps: [{ name: "Other smoke", conclusion: "success" }] },
  ])("refuses unrelated or inconclusive evidence %#", (change) => {
    expect(report({ ...arm, ...change }, intel)).toContain("macos-arm64: not measured");
  });

  it.each([
    { conclusion: "timed_out" },
    { runner_id: 0, conclusion: "failure", steps: [{ conclusion: "failure" }] },
    { conclusion: "cancelled", steps: [{ conclusion: "failure" }] },
  ])("keeps a failed measurement red when execution evidence exists %#", (change) => {
    expect(report({ ...arm, ...change }, intel)).toContain("macos-arm64: failed");
  });

  it("requires staging, both native smokes, launch and native helper coverage", () => {
    expect(arm.steps).toHaveLength(6);
    for (const step of arm.steps) {
      const rest = arm.steps.filter((entry) => entry !== step);
      expect(report({ ...arm, steps: rest }, intel)).toContain("macos-arm64: not measured");
    }
  });

  it("rejects a partial, missing or ambiguous job list", () => {
    expect(report(intel)).toContain("macos-arm64: not measured");
    expect(report(arm, arm, intel)).toContain("macos-arm64: not measured");
    expect(portableMacReport(attempt, { total_count: 3, jobs: [arm, intel] })).toEqual([
      "macos-arm64: not measured",
      "macos-x64: not measured",
    ]);
  });

  it.each([
    { jobs: [intel], code: 1, armResult: "not measured" },
    { jobs: [arm, intel], code: 0, armResult: "passed" },
  ])(
    "exits with $code and writes each architecture to the summary",
    ({ jobs, code, armResult }) => {
      const dir = mkdtempSync(join(tmpdir(), "portable-measurement-"));
      try {
        const file = join(dir, "completed.json");
        writeFileSync(file, JSON.stringify({ workflow_run: attempt }));
        const result = spawnSync(process.execPath, ["scripts/report-portable-macs.mjs"], {
          encoding: "utf8",
          env: { ...process.env, GITHUB_EVENT_PATH: file },
          input: JSON.stringify({ total_count: jobs.length, jobs }),
        });
        expect(result.status).toBe(code);
        expect(result.stdout).toContain("macos-arm64: " + armResult);
        expect(result.stdout).toContain("macos-x64: passed");
        if (code) expect(result.stderr).toContain("::error::macos-arm64: not measured");
        else expect(result.stderr).toBe("");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("keeps the independent observer on Ubuntu even when the original run was cancelled", () => {
    const observer = parse(readFileSync(".github/workflows/infra-failure-retry.yml", "utf8"));
    const measurement = observer.jobs["portable-measurements"];
    const scope = (event) =>
      expressionScope(
        {
          github: {
            event_name: "workflow_run",
            event: {
              workflow_run: {
                path: ".github/workflows/portable-assets.yml",
                event,
                head_branch: "dev",
                conclusion: "cancelled",
                run_attempt: 2,
              },
            },
          },
        },
        { success: () => true },
      );
    expect(evaluateCondition(measurement.if, scope("schedule"))).toBe(true);
    expect(evaluateCondition(measurement.if, scope("push"))).toBe(false);
    expect(evaluateCondition(measurement.if, scope("pull_request"))).toBe(false);
    const run = {
      event_name: "workflow_run",
      event: {
        workflow_run: {
          path: ".github/workflows/portable-assets.yml",
          event: "schedule",
          head_branch: "dev",
          id: attempt.id,
        },
      },
    };
    expect(interpolate(observer.concurrency.group, expressionScope({ github: run }))).toContain(
      String(attempt.id),
    );
    expect(observer.on.workflow_run.workflows).toContain(source.name);
    expect(observer.on.workflow_run.types).toEqual(["completed"]);
    expect(measurement.steps[0].with.ref).toContain("github.event.repository.default_branch");
    expect(measurement.steps.at(-1).env.ATTEMPT).toContain("github.event.workflow_run.run_attempt");
    expect(measurement["runs-on"]).toBe("ubuntu-latest");
    expect(measurement.permissions).toEqual({ contents: "read", actions: "read" });
    expect(measurement.steps.at(-1).run).toContain("/attempts/$ATTEMPT/jobs");
  });
});
