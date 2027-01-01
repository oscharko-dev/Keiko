import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { conditionAllowsEvent } from "../check-e2e-suite-wiring.mjs";

import {
  cancellationImmuneJobIds,
  carriesExplicitStatusFunction,
  hasIfCondition,
  impliedSuccessTraps,
  needsOf,
  skippableJobIds,
  pullRequestJobNames,
  workflowJobNameForEvent,
} from "../lib/workflow-trigger-scenarios.mjs";

const repoRoot = new URL("../../", import.meta.url);
const workflowsDir = fileURLToPath(new URL(".github/workflows/", repoRoot));

function loadWorkflow(name) {
  return parse(readFileSync(join(workflowsDir, name), "utf8"));
}

describe("nightly test-selection control", () => {
  it("calls the shared CI matrix through a distinct check context namespace", () => {
    const workflow = parse(
      readFileSync(
        new URL("../../.github/workflows/nightly-test-control.yml", import.meta.url),
        "utf8",
      ),
    );
    const control = workflow.jobs["full-control"];
    expect(workflow.on.schedule).toHaveLength(1);
    expect(control.name).toBe("Nightly full control");
    expect(control.uses).toBe("./.github/workflows/ci.yml");
    expect(control.secrets).toBeUndefined();
  });

  it("keeps provenance signing out of scheduled runs", () => {
    const ci = loadWorkflow("ci.yml");
    // The nightly caller needs the callee's permissions at startup. Its branch gate
    // also relies on scheduled runs using the default branch (dev).
    const provenance = ci.jobs["sbom-provenance"];
    expect(conditionAllowsEvent(provenance.if, "schedule")).toBe(false);
    expect(conditionAllowsEvent(provenance.if, "push")).toBe(true);
  });
});

describe("CI pull-request lifecycle admission", () => {
  const workflow = loadWorkflow("ci.yml");
  it.each(Object.entries(workflow.jobs))(
    "%s excludes closed metadata events before executing candidate work",
    (_id, job) => {
      expect(conditionAllowsEvent(job.if, "pull_request", "closed")).toBe(false);
      expect(conditionAllowsEvent(job.if, "pull_request", "")).toBe(false);
    },
  );

  it.each([
    "protected-branch-gate",
    "change-scope",
    "verified-tree",
    "secret-scan",
    "semantic-duplication",
    "core-quality",
    "ui",
    "ci",
  ])("%s still admits an open pull request", (id) => {
    expect(conditionAllowsEvent(workflow.jobs[id].if, "pull_request", "open")).toBe(true);
  });

  it.each(["push", "merge_group", "workflow_dispatch"])(
    "keeps the lifecycle entry gates available for %s",
    (event) => {
      for (const id of [
        "protected-branch-gate",
        "change-scope",
        "verified-tree",
        "secret-scan",
        "ci",
      ])
        expect(conditionAllowsEvent(workflow.jobs[id].if, event)).toBe(true);
    },
  );

  it.each([
    ["ci", "ci"],
    ["ui", "ui"],
    ["build-scan-sbom-smoke", "Build, scan, SBOM, smoke"],
  ])("%s never publishes its required name on inactive PR events", (id, requiredName) => {
    const expected =
      "${{ (github.event_name != 'pull_request' || github.event.pull_request.state == 'open') && '" +
      requiredName +
      "' || 'inactive PR - " +
      requiredName +
      "' }}";
    expect(workflow.jobs[id].name).toBe(expected);
  });

  it("retains every live candidate trigger", () => {
    expect(workflow.on.pull_request.types).toEqual(["opened", "reopened", "synchronize"]);
    expect(workflow.on.merge_group.branches).toContain("dev");
    expect(workflow.on.push.branches).toContain("dev");
    expect(workflow.on).toHaveProperty("workflow_dispatch");
  });
});

describe("carriesExplicitStatusFunction", () => {
  it.each([
    ["success()", true],
    ["failure()", true],
    ["always()", true],
    ["cancelled()", true],
    ["!cancelled() && needs.readiness.outputs.ready == 'true'", true],
    ["github.event_name == 'push'", false],
    ["", false],
    [undefined, false],
    [null, false],
    [42, false],
  ])("recognises %j as %s", (expr, expected) => {
    expect(carriesExplicitStatusFunction(expr)).toBe(expected);
  });
});

describe("needsOf", () => {
  it("normalises a scalar need to a one-element list", () => {
    expect(needsOf({ needs: "one" })).toStrictEqual(["one"]);
  });

  it("keeps a sequence of needs as a filtered list of strings", () => {
    expect(needsOf({ needs: ["one", "two"] })).toStrictEqual(["one", "two"]);
  });

  it("strips non-string entries from a needs sequence", () => {
    expect(needsOf({ needs: ["one", 42, null, "two"] })).toStrictEqual(["one", "two"]);
  });

  it("returns an empty array when needs is absent or invalid", () => {
    expect(needsOf({})).toStrictEqual([]);
    expect(needsOf(undefined)).toStrictEqual([]);
    expect(needsOf({ needs: {} })).toStrictEqual([]);
  });
});

describe("hasIfCondition", () => {
  it.each([
    [{ if: "github.event_name == 'push'" }, true],
    [{ if: "success()" }, true],
    [{ if: "" }, false],
    [{ if: "   " }, false],
    [{}, false],
    [{ if: 42 }, false],
    [undefined, false],
  ])("classifies %j as %s", (job, expected) => {
    expect(hasIfCondition(job)).toBe(expected);
  });
});

describe("skippableJobIds", () => {
  it("marks a job with an `if:` as skippable", () => {
    const workflow = {
      jobs: {
        gate: { if: "github.event_name == 'push'" },
        alwaysOn: {},
      },
    };
    expect(skippableJobIds(workflow)).toStrictEqual(new Set(["gate"]));
  });

  it("marks a job whose need is skippable as transitively skippable", () => {
    const workflow = {
      jobs: {
        gate: { if: "github.event_name == 'push'" },
        assembler: { needs: "gate" },
        publisher: { needs: ["assembler"] },
      },
    };
    expect(skippableJobIds(workflow)).toStrictEqual(new Set(["gate", "assembler", "publisher"]));
  });

  it("does not mark a job whose needs never touch a skippable one", () => {
    const workflow = {
      jobs: {
        build: {},
        publish: { needs: ["build"] },
      },
    };
    expect(skippableJobIds(workflow)).toStrictEqual(new Set());
  });
});

describe("impliedSuccessTraps", () => {
  it("reports a downstream job that has no explicit status function", () => {
    // The v1.0.0 tag-build shape: rehearsal-readiness is skipped on a tag push, and assembler
    // "needs: rehearsal-readiness" without an if — GitHub's implicit success() then made the
    // whole chain skip silently while the run concluded success (incident-register row 10).
    const workflow = {
      jobs: {
        readiness: { if: "github.event_name == 'push' && github.ref == 'refs/heads/dev'" },
        assembler: { needs: "readiness" },
        publish: { needs: "assembler" },
      },
    };
    const traps = impliedSuccessTraps(workflow);
    expect(traps.map((t) => t.jobId)).toStrictEqual(["assembler", "publish"]);
  });

  it("accepts a downstream job that carries an explicit status function", () => {
    const workflow = {
      jobs: {
        readiness: { if: "github.event_name == 'push' && github.ref == 'refs/heads/dev'" },
        assembler: {
          needs: "readiness",
          if: "!cancelled() && needs.readiness.outputs.ready == 'true'",
        },
      },
    };
    expect(impliedSuccessTraps(workflow)).toStrictEqual([]);
  });

  it("returns nothing when no need is skippable", () => {
    const workflow = { jobs: { a: {}, b: { needs: "a" }, c: { needs: "b" } } };
    expect(impliedSuccessTraps(workflow)).toStrictEqual([]);
  });
});

describe("cancellationImmuneJobIds", () => {
  it("names a job whose if: calls always() and not one that uses !cancelled()", () => {
    const workflow = {
      jobs: {
        immune: { if: "${{ always() && needs.a.result == 'success' }}" },
        cancellable: { if: "${{ !cancelled() && needs.a.result == 'success' }}" },
        plain: {},
      },
    };
    expect(cancellationImmuneJobIds(workflow)).toStrictEqual(["immune"]);
  });

  it("returns nothing for a workflow without jobs", () => {
    expect(cancellationImmuneJobIds({})).toStrictEqual([]);
    expect(cancellationImmuneJobIds(undefined)).toStrictEqual([]);
  });
});

describe("every job stops when its run is cancelled (regression pin)", () => {
  // ADR-0157: a job-level `always()` kept every superseded pull-request run's long jobs running
  // after `cancel-in-progress` and `gh run cancel`, so the run held its concurrency group and the
  // new head's run sat `pending` with zero jobs until the old jobs finished (PR #3625). Only the
  // required `ci` aggregate keeps `always()`: it must report on a cancelled run too, fails closed
  // there, and only waits on its needs.
  const REVIEWED = { "ci.yml": ["ci"] };
  const workflowFiles = readdirSync(workflowsDir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .sort();

  it.each(workflowFiles)("%s has no cancellation-immune job beyond the reviewed ones", (file) => {
    expect(cancellationImmuneJobIds(loadWorkflow(file))).toStrictEqual(REVIEWED[file] ?? []);
  });
});

describe("release workflow trigger scenarios (regression pin)", () => {
  // Every release workflow whose job graph a tag build must execute cleanly. A trap here is the
  // v1.0.0 class of failure: a job with `needs:` on a skippable job but no `if:` with an explicit
  // status function is silently skipped when the need is skipped, and the run still concludes
  // success. The list is exhaustive rather than by suffix so a new release workflow surfaces here
  // as a missing check, not a silently-covered one.
  const RELEASE_WORKFLOWS = [
    "release.yml",
    "release-advance.yml",
    "release-candidate.yml",
    "release-alignment.yml",
    "portable-assets.yml",
    "main-promotion.yml",
  ];

  it("release workflow list stays in sync with .github/workflows/", () => {
    const present = readdirSync(workflowsDir)
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .sort();
    for (const wf of RELEASE_WORKFLOWS) {
      expect(present).toContain(wf);
    }
  });

  it.each(RELEASE_WORKFLOWS)(
    "%s carries no implicit-success trap in its job graph",
    (workflowFile) => {
      const workflow = loadWorkflow(workflowFile);
      const traps = impliedSuccessTraps(workflow);
      if (traps.length > 0) {
        const detail = traps
          .map(
            (t) =>
              `  - ${t.jobId} needs [${t.dependsOnSkippable.join(", ")}] but has no explicit status function`,
          )
          .join("\n");
        throw new Error(
          `${workflowFile} has ${String(traps.length)} implicit-success trap(s) — every job whose need can be skipped by an if-guard must itself declare success()/failure()/always()/cancelled() so a skipped need does not silently skip the dependent job (incident-register row 10, Epic #3495):\n${detail}`,
        );
      }
    },
  );
});

describe("required context lifecycle namespace", () => {
  const workflow = loadWorkflow("ci.yml");
  const required = [
    ["ci", "ci"],
    ["ui", "ui"],
    ["build-scan-sbom-smoke", "Build, scan, SBOM, smoke"],
  ];
  it.each([
    ["pull_request", "open", true],
    ["pull_request", "closed", false],
    ["pull_request", "", false],
    ["pull_request", undefined, false],
    ["pull_request", "unknown", false],
    ["push", undefined, true],
    ["merge_group", undefined, true],
    ["workflow_dispatch", undefined, true],
  ])("keeps required names exclusive to admitted %s/%s events", (event, state, admitted) => {
    for (const [id, name] of required) {
      expect(workflowJobNameForEvent(workflow.jobs[id].name, event, state)).toBe(
        admitted ? name : `inactive PR - ${name}`,
      );
    }
  });
  it.each([
    "${{ true && 'ci' || 'inactive PR - ci' }}",
    "${{ github.event_name == 'pull_request' && 'ci' || 'inactive PR - ci' }}",
    "${{ (github.event_name != 'pull_request' || github.event.pull_request.state == 'closed') && 'ci' || 'inactive PR - ci' }}",
    "${{ (github.event_name != 'pull_request' || github.event.pull_request.state == 'open') && 'ci' || 'ci' }}",
  ])("does not recognize an unreviewed conditional %s", (expression) => {
    expect(pullRequestJobNames(expression)).toBeUndefined();
    expect(workflowJobNameForEvent(expression, "pull_request", "open")).toBeUndefined();
  });
  it("retains literal names and rejects nonstring names", () => {
    expect(workflowJobNameForEvent("actionlint", "pull_request", "closed")).toBe("actionlint");
    expect(workflowJobNameForEvent(undefined, "pull_request", "open")).toBeUndefined();
  });
});
