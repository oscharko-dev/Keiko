import { describe, expect, it } from "vitest";
import {
  checksOfRun,
  executionsByCheck,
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
  it("finds no second execution of a check on the same platform", () => {
    const duplicates = [...executionsByCheck(pullRequestExecutions("."))]
      .filter(
        ([key, places]) => places.length > 1 && !RUNNER_PRECONDITIONS.has(key.split(" @ ")[0]),
      )
      .map(([key, places]) => `${key}: ${places.join(" | ")}`);
    expect(duplicates).toEqual([]);
  });

  it("keeps exactly one release evidence reader", () => {
    const readers = pullRequestExecutions(".").filter(
      ({ check }) => check === "scripts/check-release-pr-evidence.mjs",
    );
    expect(readers.map(({ place }) => place.split(" › ")[1])).toEqual(["ui"]);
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
