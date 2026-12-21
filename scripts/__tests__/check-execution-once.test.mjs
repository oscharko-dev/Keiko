import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  checksOfRun,
  devPushJobs,
  executionsByCheck,
  nativeTagQualifications,
  pullRequestExecutions,
  tagSourceCheckExecutions,
} from "../lib/check-execution-inventory.mjs";

// Owner decision 2026-12-17 (#4810): a check runs once per tree on a pull request. A second
// execution is allowed only on another platform, or where its input genuinely differs. These are
// per-runner preconditions: each verifies the runner or checkout it executes on, not the tree.
//
// The inventory reads PR and tag steps, package scripts, the gate wrappers, and native npm calls.
// Arbitrary shell control flow, action internals and indirect subprocesses still require review.
const RUNNER_PRECONDITIONS = new Set([
  "scripts/check-runtime-toolchain.mjs --exact",
  "scripts/check-ci-merge-candidate.mjs",
  "check:typescript-toolchain",
  "scripts/check-typescript-toolchain.mjs",
]);

const BUILT_ARTIFACT_CHECKS = new Set([
  "check:editor-release-evidence",
  "scripts/check-package-surface.mjs",
]);

describe("each check runs once per tree on a pull request", () => {
  it("finds no second execution of a check on the same platform", () => {
    const duplicates = [...executionsByCheck(pullRequestExecutions("."))]
      .filter(
        ([key, places]) => places.length > 1 && !RUNNER_PRECONDITIONS.has(key.split(" @ ")[0]),
      )
      .map(([key, places]) => `${key}: ${places.join(" | ")}`);
    expect(duplicates).toEqual([]);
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

  it("leaves only the proof and release tag coordination on dev push", () => {
    expect(devPushJobs(".")).toEqual([
      "ci.yml › dev-tree",
      "release-candidate.yml › plan",
      "release-candidate.yml › tag",
    ]);
  });

  it("proves sandbox egress through coverage or the documentation lane on Linux", () => {
    const { jobs } = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    const fallback = jobs["core-quality"].steps.filter((step) =>
      String(step.run).includes("npm --workspace @oscharko-dev/keiko-sandbox test"),
    );
    expect(fallback).toHaveLength(1);
    expect(fallback[0].if).toBe("${{ needs.verified-tree.outputs.hotfix-lane == 'true' }}");
    expect(jobs["coverage-packages"].if).toContain(
      "needs.verified-tree.outputs.hotfix-lane != 'true'",
    );
    const owners = pullRequestExecutions(".").filter(
      ({ check }) => check === "workspace-tests keiko-sandbox",
    );
    expect(owners).toHaveLength(1);
    expect(owners[0].place).toContain("ci.yml › coverage-packages ›");
  });

  it("qualifies each concrete native npm platform through one tag workflow call", () => {
    const native = nativeTagQualifications(".");
    expect(native.map(({ platform }) => platform).sort()).toEqual([
      "macos-15",
      "macos-15-intel",
      "windows-2025",
    ]);
    expect([...new Set(native.map(({ place }) => place))]).toEqual([
      "portable-assets.yml › qualify-npm-runtime",
    ]);
  });

  it("includes the reusable customer gates under required CI", () => {
    const checks = pullRequestExecutions(".");
    const workbench = checks.filter(
      ({ check }) => check === "qualify:coding-workbench:customer-shape",
    );
    expect(workbench).toHaveLength(1);
    expect(workbench[0].place).toContain("ci.yml › pr-customer-shape ›");
    expect(checks.some(({ place }) => place.includes("ci.yml › pr-native-boundary ›"))).toBe(true);
  });

  it("skips the history and hotfix checks when an edit reuses a complete proof", () => {
    const { jobs } = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
    for (const id of ["hotfix-lane", "secret-scan"]) {
      expect([jobs[id].needs].flat()).toContain("verified-tree");
      expect(jobs[id].if).toContain("needs.verified-tree.outputs.tree-verified != 'true'");
    }
  });

  it("does not run a PR source check again during staging or publishing", () => {
    const tagChecks = tagSourceCheckExecutions(".").filter(
      ({ check, place, reusesPr }) =>
        !reusesPr &&
        (!place.startsWith("portable-assets.yml › stage-npm-root › ") ||
          !BUILT_ARTIFACT_CHECKS.has(check)),
    );
    const places = executionsByCheck([...pullRequestExecutions("."), ...tagChecks]);
    const repeated = [...places].filter(
      ([key, locations]) => !RUNNER_PRECONDITIONS.has(key.split(" @ ")[0]) && locations.length > 1,
    );
    expect(repeated).toEqual([]);
  });
});
