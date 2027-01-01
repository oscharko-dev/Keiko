import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { evaluateCondition, expressionScope, interpolate } from "../lib/ci-local/expressions.mjs";

const workflow = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
const { stage, assemble } = workflow.jobs;
const dev = "refs/heads/dev";

function context(event, ref, owner, build = "true", runId = "", overrides = {}) {
  return expressionScope(
    {
      github: { event_name: event, ref, ref_name: ref.split("/").at(-1), run_id: "52353587468" },
      needs: {
        "rehearsal-readiness": { outputs: { ready: String(owner === "dev-rehearsal") } },
        "release-files": { result: "success", outputs: { build, "run-id": runId } },
        "release-inputs": { result: ref === dev ? "skipped" : "success" },
        "secure-read-harness": { result: "success" },
        stage: { result: "success" },
        ...overrides,
      },
    },
    { cancelled: () => false, success: () => true },
  );
}

function targets(scope) {
  if (!evaluateCondition(stage.if, scope)) return [];
  return interpolate(stage.strategy.matrix.include, scope).map((leg) => leg.runner);
}

describe("portable runner allocation before any runner is requested", () => {
  it.each(["dev-rehearsal", "stable-tag", "none", undefined])(
    "stages Windows only on a dev push even when the owner is %s",
    (owner) => {
      const push = context("push", dev, owner);
      expect(targets(push)).toEqual(["windows-2025"]);
      expect(evaluateCondition(assemble.if, push)).toBe(false);
      expect(evaluateCondition(workflow.jobs["secure-read-harness"].if, push)).toBe(true);
      expect(stage.needs).toBe("release-files");
      const summary = stage.steps.find((step) => step.run?.includes("GITHUB_STEP_SUMMARY"));
      expect(evaluateCondition(summary.if, push)).toBe(true);
      expect(summary.run).toContain("Mac packages were not measured on this commit");
      expect(interpolate(workflow.concurrency.group, push)).toContain("52353587468");
      expect(interpolate(workflow.concurrency["cancel-in-progress"], push)).toBe(false);
    },
  );

  it("measures both architectures every night independently of rehearsal ownership", () => {
    expect(workflow.on.schedule).toEqual([{ cron: "37 1 * * *" }]);
    expect(
      stage.steps.find((step) => step.run?.includes("smoke:portable-launch-setup")),
    ).toBeDefined();
    expect(stage["continue-on-error"]).toBeUndefined();
    expect(stage.steps.some((step) => step["continue-on-error"])).toBe(false);
    expect(stage["runs-on"]).toBe("${{ matrix.runner }}");
    expect(stage.steps.find((step) => step.run?.includes(" --release")).if).toContain(
      "github.event_name != 'workflow_dispatch'",
    );
    expect(stage.strategy["fail-fast"]).toBe(false);
    for (const owner of ["stable-tag", "none", "dev-rehearsal"]) {
      const night = context("schedule", dev, owner);
      expect(targets(night)).toEqual(["windows-2025", "macos-26", "macos-15-intel"]);
      expect(evaluateCondition(workflow.jobs["secure-read-harness"].if, night)).toBe(true);
      expect(evaluateCondition(assemble.if, night)).toBe(owner === "dev-rehearsal");
    }
  });

  it("requires reviewed reuse or a complete new stage before assembly on a stable tag", () => {
    const admission = (runId, overrides = {}) =>
      context("push", "refs/tags/v1.13.1", undefined, "true", runId, {
        "rehearsal-readiness": { result: "skipped", outputs: {} },
        stage: { result: "skipped" },
        ...overrides,
      });
    expect(evaluateCondition(assemble.if, admission("42"))).toBe(true);
    expect(evaluateCondition(assemble.if, admission(""))).toBe(false);
    for (const job of ["release-inputs", "secure-read-harness", "stage"]) {
      expect(
        evaluateCondition(assemble.if, admission("42", { [job]: { result: "failure" } })),
      ).toBe(false);
    }
    const blocked = context("push", "refs/tags/v1.13.1", undefined, "true", "", {
      "release-files": { result: "failure", outputs: {} },
    });
    expect(targets(blocked)).toEqual([]);
    expect(workflow.jobs["release-files"].steps.at(-1).run).toContain("exit 1");
  });

  it("keeps all release targets on an unbuilt tag and an approved release PR", () => {
    const tag = "refs/tags/v1.13.1";
    const full = ["windows-2025", "macos-26", "macos-15-intel"];
    expect(targets(context("push", tag))).toEqual(full);

    expect(evaluateCondition(workflow.jobs["secure-read-harness"].if, context("push", tag))).toBe(
      true,
    );
    expect(targets(context("push", tag, undefined, "true", "42"))).toEqual([]);
    expect(targets(context("push", tag + "-rc"))).toEqual([]);
    expect(targets(context("pull_request", "refs/pull/42/merge"))).toEqual(full);
    expect(targets(context("pull_request", "refs/pull/42/merge", undefined, "false"))).toEqual([]);
    expect(targets(context("workflow_dispatch", dev))).toEqual(full);
  });
});
