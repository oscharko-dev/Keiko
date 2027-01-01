import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { interpolate, expressionScope } from "../lib/ci-local/expressions.mjs";

const workflow = (file) => parse(readFileSync(file, "utf8"));
const ci = workflow(".github/workflows/ci.yml");
const HOSTED = ["mac-hosted-secure-read", "mac-hosted-smoke"];

const runsHosted = (condition, event_name, ref = "refs/heads/dev", base_ref = "") =>
  String(
    interpolate(`\${{ ${condition} }}`, expressionScope({ github: { event_name, ref, base_ref } })),
  ) === "true";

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
  it("takes a hosted Mac only in its own two jobs", () => {
    const onMac = Object.entries(ci.jobs).filter(([, job]) =>
      JSON.stringify([job["runs-on"], job.strategy ?? null]).includes("macos-"),
    );
    expect(onMac.map(([id]) => id).sort()).toEqual(HOSTED);
  });
  it.each(HOSTED)("runs %s nightly and on request, never for a pull request into dev", (id) => {
    const condition = ci.jobs[id].if;
    expect(runsHosted(condition, "schedule")).toBe(true);
    expect(runsHosted(condition, "workflow_dispatch")).toBe(true);
    expect(runsHosted(condition, "push", "refs/heads/release/1.0")).toBe(true);
    expect(runsHosted(condition, "pull_request", "refs/pull/1/merge", "release/1.0")).toBe(true);
    expect(runsHosted(condition, "pull_request", "refs/pull/1/merge", "dev")).toBe(false);
    expect(runsHosted(condition, "push")).toBe(false);
  });
  it("requires the hosted Mac jobs in exactly the runs that start them", () => {
    const required = ci.jobs.ci.steps.find((step) => step.env?.HOSTED_MAC).env.HOSTED_MAC;
    for (const id of HOSTED) expect(required).toBe(`\${{ ${ci.jobs[id].if} }}`);
    expect(ci.jobs.ci.needs).toEqual(expect.arrayContaining(HOSTED));
  });
});
