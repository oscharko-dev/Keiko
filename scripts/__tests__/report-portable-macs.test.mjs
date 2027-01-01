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

function withUpload(leg) {
  const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  return { ...leg, steps: [...leg.steps, { name: upload.name, conclusion: "success" }] };
}
const uploadedArm = withUpload(arm);
const uploadedIntel = withUpload(intel);

describe("release PR package visibility", () => {
  const reportJob = source.jobs["release-packages"];
  it("reports both uploads on Linux only for release PRs, even after a failed matrix", () => {
    expect(reportJob["runs-on"]).toBe("ubuntu-latest");
    expect(reportJob.permissions).toEqual({ actions: "read", contents: "read" });
    expect(reportJob.needs).toEqual([
      "release-files",
      "stage",
      "attest-release-files",
      "attest-npm-root",
    ]);
    const selected = (event_name, build) =>
      evaluateCondition(
        reportJob.if,
        expressionScope(
          {
            github: { event_name },
            needs: { "release-files": { outputs: { build } }, stage: { result: "failure" } },
          },
          { cancelled: () => false, success: () => false },
        ),
      );
    expect(selected("pull_request", "true")).toBe(true);
    expect(selected("pull_request", "false")).toBe(false);
    expect(selected("push", "true")).toBe(false);
    const step = reportJob.steps.at(-1);
    expect(step.name).toBe("Check both Mac package uploads in this attempt");
    expect(reportJob.name).toBe("Report release PR packages");
    expect(reportJob.steps.at(-2).run).toContain("/attempts/$GITHUB_RUN_ATTEMPT/jobs");
    expect(step.run).toContain("node scripts/report-portable-macs.mjs");
    expect(step.run).toContain("GITHUB_STEP_SUMMARY");
  });

  it("refuses a partial retry before staging and replaces fixed upload names on a full retry", () => {
    for (const id of [
      "stage",
      "stage-npm-root",
      "attest-release-files",
      "attest-npm-root",
      "release-packages",
    ]) {
      const first = source.jobs[id].steps[0];
      expect(first.run, id).toContain("Re-run all jobs");
      const key = id === "attest-npm-root" ? "stage-npm-root" : "release-files";
      const partial = (event_name, plan) =>
        evaluateCondition(
          first.if,
          expressionScope(
            {
              github: { event_name, run_attempt: "2" },
              needs: { [key]: { outputs: { "build-attempt": plan } } },
            },
            { success: () => true },
          ),
        );
      expect(partial("pull_request", "1")).toBe(true);
      expect(partial("pull_request", "")).toBe(true);
      expect(partial("pull_request", "2")).toBe(false);
      expect(partial("push", "1")).toBe(false);
    }
    for (const id of ["stage", "attest-release-files"]) {
      const upload = source.jobs[id].steps.find((step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      );
      expect(upload.with.overwrite).toContain("github.event_name == 'pull_request'");
    }
  });

  it("fails on a missing upload even after a successful smoke", () => {
    const lines = portableMacReport(
      { ...attempt, event: "pull_request" },
      { total_count: 2, jobs: [uploadedArm, intel] },
    );
    expect(lines).toEqual(["macos-arm64: passed", "macos-x64: not measured"]);
  });
});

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
    { jobs: [uploadedIntel], code: 1, armResult: "not measured", release: true },
    { jobs: [uploadedArm, uploadedIntel], code: 0, armResult: "passed", release: true },
    { jobs: [arm, intel], code: 0, armResult: "passed" },
  ])(
    "exits with $code and writes each architecture to the summary",
    ({ jobs, code, armResult, release }) => {
      const dir = mkdtempSync(join(tmpdir(), "portable-measurement-"));
      try {
        const file = join(dir, "completed.json");
        const event = release
          ? { pull_request: { head: { sha: attempt.head_sha } } }
          : { workflow_run: attempt };
        writeFileSync(file, JSON.stringify(event));
        const result = spawnSync(process.execPath, ["scripts/report-portable-macs.mjs"], {
          encoding: "utf8",
          env: {
            ...process.env,
            GITHUB_EVENT_PATH: file,
            GITHUB_RUN_ID: String(attempt.id),
            GITHUB_RUN_ATTEMPT: String(attempt.run_attempt),
          },
          input: JSON.stringify({ total_count: jobs.length, jobs }),
        });
        expect(result.status).toBe(code);
        expect(result.stdout.includes("Re-run all jobs")).toBe(Boolean(release && code));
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
