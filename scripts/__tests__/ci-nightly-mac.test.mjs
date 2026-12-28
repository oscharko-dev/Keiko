import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { interpolate, expressionScope } from "../lib/ci-local/expressions.mjs";

const workflow = (file) => parse(readFileSync(file, "utf8"));
const ci = workflow(".github/workflows/ci.yml");
describe("Mac scheduling", () => {
  it.each([
    ".github/workflows/macos-native-boundary.yml",
    ".github/workflows/npm-folder-qualify.yml",
  ])("measures %s on dev nightly and on request", (file) => {
    const triggers = workflow(file).on;
    expect(triggers.pull_request).toBeUndefined();
    expect(triggers.schedule[0].cron).toBeTruthy();
    expect(triggers).toHaveProperty("workflow_dispatch");
    expect(triggers).toHaveProperty("workflow_call");
  });
  it("dispatches customer qualification only with a measurable package", () => {
    const jobs = workflow(".github/workflows/coding-workbench-customer-shape.yml").jobs;
    expect(jobs.qualify.if).toContain("github.event_name != 'pull_request'");
    expect(jobs["repository-relay"].if).toContain("github.event_name != 'pull_request'");
    expect(jobs["pr-status"]["runs-on"]).toBe("ubuntu-latest");
    expect(jobs["pr-status"].steps[0].run).toContain("cannot measure");
  });
  it("measures both Apple Silicon legs and Intel in full control", () => {
    expect(
      workflow(".github/workflows/nightly-test-control.yml").jobs["full-control"].with[
        "run-intel-secure-read"
      ],
    ).toBe(true);
  });
  it.each([
    ["portable-secure-read", "mac-proof", { platform_target: "macos-arm64", runner: "macos-26" }],
    ["cross-platform-smoke", "mac-smoke-proof", { os: "macos-latest", leg: "full" }],
  ])("avoids a hosted Mac in %s even with the decision disabled", (key, decision, matrix) => {
    const job = ci.jobs[key];
    const runner = (event_name, ours, run_id) =>
      interpolate(
        job["runs-on"],
        expressionScope({
          matrix,
          github: { event_name, run_id, base_ref: "dev", ref: "refs/heads/dev" },
          needs: { [decision]: { outputs: { ours } }, "verified-tree": { outputs: {} } },
        }),
      );
    for (const state of [undefined, "true", "false"]) {
      expect(runner("pull_request", state)).toBe("ubuntu-latest");
      expect(runner("push", state)).toBe("ubuntu-latest");
      expect(runner("pull_request", state, "5028")).toBe("ubuntu-latest");
      expect(runner("push", state, "5028")).toBe("ubuntu-latest");
    }
    expect(runner("schedule")).toMatch(/^macos-/u);
    expect(runner("workflow_dispatch")).toMatch(/^macos-/u);
    expect(runner("merge_group")).toMatch(/^macos-/u);
    const deferred = job.steps.find((step) => step.name === "Mac measurement deferred");
    const secure = decision === "mac-proof" ? "env.PROVEN != 'true' && " : "";
    const route = "env.OURS == 'true' && needs." + decision + ".outputs.ours";
    expect(deferred.if).toBe(secure + route + " != 'true'");
    expect(deferred.run).toContain("Nightly full control");
    // A green job that measured nothing says so on the run's summary page, not only in its own log.
    expect(deferred.run).toContain("::warning title=macOS not measured on this head::");
    const installs = job.steps.filter((step) => step.run?.includes("npm ci"));
    expect(installs.length).toBeGreaterThan(0);
    for (const step of installs) expect(step.if).toContain("env.OURS != 'true'");
    const required = job.steps.find((step) => step.name === "Require the signed proof of our Mac");
    expect(required.if).toBe(route + " == 'true'");
    expect(required.run).toContain("grep -q");
    expect(deferred.run).not.toContain("check passed");
    expect(deferred.run).toContain("not measured on this head");
    expect(required.run).toContain("--require");
  });
});
it("keeps local proof decisions, expiry and switches independent from runner selection", () => {
  for (const id of ["mac-proof", "mac-smoke-proof"]) {
    const job = ci.jobs[id];
    expect(job.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(job.if).toContain("!startsWith(github.head_ref, 'dependabot/')");
    expect(job.if).toContain("vars.KEIKO_MAC_PROOF != 'off'");
    expect(job.outputs.ours).toContain("steps.decide.outputs.covered");
    expect(job.outputs.ours).not.toContain("outputs.open");
  }
});
