import { describe, expect, it } from "vitest";
import { decisions } from "../lib/ci-test-concept.mjs";
import {
  applicableInPlan,
  checksOfRun,
  executionsByCheck,
  MEASUREMENT_PLAN,
  pullRequestExecutions,
} from "../lib/check-execution-inventory.mjs";

// Owner decision 2026-12-17 (#4810): a check runs once per tree on a pull request. A second
// execution is allowed only on another platform, or where its input genuinely differs. These are
// per-runner preconditions: each verifies the runner or checkout it executes on, not the tree.
//
// This is a regression pin, not a complete proof: it sees `run:` steps of workflows that trigger on
// pull_request, follows root package scripts and the installable smokes' prepack, and reads only
// the simple event conditions. Checks hidden inside a script's own child processes, a composite
// action or a reusable workflow are outside its view, as are `npm test`, direct `vitest` calls,
// `npm run --silent X`, `A || B` / `A | B` (one key) and backslash continuations. None of those
// spellings hides a check in ci.yml today; the audit table covers the rest by hand.
const RUNNER_PRECONDITIONS = new Set([
  "scripts/check-runtime-toolchain.mjs --exact",
  "scripts/check-ci-merge-candidate.mjs",
  "check:typescript-toolchain",
  "scripts/check-typescript-toolchain.mjs",
]);

describe("each check runs once per tree on a pull request", () => {
  it.each(["Full", ...Object.keys(decisions), MEASUREMENT_PLAN])(
    "finds no second execution of a check on the same platform for %s",
    (plan) => {
      const duplicates = [...executionsByCheck(pullRequestExecutions(".", plan))]
        .filter(
          ([key, places]) => places.length > 1 && !RUNNER_PRECONDITIONS.has(key.split(" @ ")[0]),
        )
        .map(([key, places]) => `${key}: ${places.join(" | ")}`);
      expect(duplicates).toEqual([]);
    },
  );

  it.each([
    ["Full", "ui"],
    [MEASUREMENT_PLAN, "measurement-records"],
    ["Version cut", "plan-checks"],
  ])("keeps exactly one release evidence reader for %s", (plan, owner) => {
    const readers = pullRequestExecutions(".", plan).filter(
      ({ check }) => check === "scripts/check-release-pr-evidence.mjs",
    );
    expect(readers.map(({ place }) => place.split(" › ")[1])).toEqual([owner]);
  });

  it("reinstates an overlap when either side loses the trusted condition", () => {
    const check = { if: "needs.change-scope.outputs.ci-plan == 'Version cut'" };
    const owner = { if: "${{ !cancelled() && needs.change-scope.outputs.ci-plan != '' }}" };
    expect(applicableInPlan("plan-checks", owner, check, "Full")).toBe(false);
    expect(applicableInPlan("plan-checks", owner, check, "Version cut")).toBe(true);
    expect(applicableInPlan("plan-checks", {}, check, "Full")).toBe(true);
    expect(applicableInPlan("plan-checks", owner, {}, "Full")).toBe(true);
    const guard = "!contains(needs.verified-tree.outputs.ci-out, ',ui,') && !cancelled()";
    const live =
      "(github.event_name != 'pull_request' || github.event.pull_request.state == 'open')";
    const job = { if: "${{ " + guard + " && " + live + " }}" };
    expect(applicableInPlan("ui", job, {}, "Version cut")).toBe(false);
    expect(applicableInPlan("ui", job, {}, "Full")).toBe(true);
    const unknown = { if: job.if.replace(live, "(github.event_name == 'push' || true)") };
    expect(applicableInPlan("ui", unknown, {}, "Version cut")).toBe(true);
    expect(
      applicableInPlan("ui", { if: job.if.replace(" }}", " || true }}") }, {}, "Version cut"),
    ).toBe(true);
  });

  it("counts the measurement job only for a change of measurement records, and nothing it replaces", () => {
    const own = { if: "${{ needs.change-scope.outputs.measurements-only == 'true' }}" };
    expect(applicableInPlan("measurement-records", own, {}, "Full")).toBe(false);
    expect(applicableInPlan("measurement-records", own, {}, MEASUREMENT_PLAN)).toBe(true);
    const replaced = {
      if:
        "${{ !contains(needs.verified-tree.outputs.ci-out, ',ui,') && !cancelled() && " +
        "(github.event_name != 'pull_request' || github.event.pull_request.state == 'open') && " +
        "needs.verified-tree.outputs.measurements-only != 'true' }}",
    };
    expect(applicableInPlan("ui", replaced, {}, "Full")).toBe(true);
    expect(applicableInPlan("ui", replaced, {}, MEASUREMENT_PLAN)).toBe(false);
    // Only the exact conditions partition: any alternative beside them counts in both.
    const widened = { if: replaced.if.replace(" }}", " || true }}") };
    expect(applicableInPlan("ui", widened, {}, MEASUREMENT_PLAN)).toBe(true);
    const other = { if: own.if.replace("== 'true'", "!= 'false'") };
    expect(applicableInPlan("measurement-records", other, {}, "Full")).toBe(true);
  });

  it("follows package scripts, workspace spellings and shell conditions to the checks they run", () => {
    const scripts = {
      typecheck: "npm run build:packages && npm run check:package-graph && tsc",
      "check:package-graph": "node scripts/check-package-graph.mjs",
    };
    expect(checksOfRun("npm run typecheck", scripts)).toEqual([
      "typecheck",
      "scripts/check-package-graph.mjs",
    ]);
    expect(checksOfRun("npm --workspace @x/ui run typecheck", scripts)).toEqual([
      "typecheck --workspace @x/ui",
    ]);
    expect(checksOfRun("if npm run check:package-graph; then echo ok; fi", scripts)).toEqual([
      "scripts/check-package-graph.mjs",
    ]);
  });

  it("detects a duplicate in a workflow that runs one check twice", () => {
    const places = executionsByCheck([
      { check: "check:x", platform: "linux", place: "a" },
      { check: "check:x", platform: "linux", place: "b" },
      { check: "check:x", platform: "macos-15", place: "c" },
    ]);
    expect(places.get("check:x @ linux")).toEqual(["a", "b"]);
    expect(places.get("check:x @ macos-15")).toEqual(["c"]);
  });
});
