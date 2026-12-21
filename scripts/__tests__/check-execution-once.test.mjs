import { describe, expect, it } from "vitest";
import {
  checksOfRun,
  devPushJobs,
  executionsByCheck,
  pullRequestExecutions,
  tagSourceCheckExecutions,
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
