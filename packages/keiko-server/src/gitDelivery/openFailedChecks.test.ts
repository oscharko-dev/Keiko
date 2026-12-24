import { describe, expect, it } from "vitest";
import type { VerificationKind, VerificationReport } from "@oscharko-dev/keiko-contracts";
import { MAX_OPEN_FAILURES, OpenFailedChecks, type CheckState } from "./openFailedChecks.js";

function report(kind: VerificationKind, status: "failed" | "passed"): VerificationReport {
  return {
    results: [{ kind, status, detail: "" }],
  } as unknown as VerificationReport;
}

const at = (editRevision: number, runId = "run-1"): CheckState => ({
  runId,
  candidate: undefined,
  editRevision,
});

describe("a red check of another run on the same candidate", () => {
  const candidate = (tree: string): CheckState["candidate"] => ({
    head: { kind: "unborn", ref: "refs/heads/main" },
    base: { kind: "unborn", ref: "refs/heads/main" },
    stagedTreeDigest: tree,
    repositoryDigest: "repository",
    clean: true,
  });

  it("leaves the first run's hold on its revision", () => {
    const checks = new OpenFailedChecks();
    checks.recordRed(report("test", "failed"), {}, { ...at(2), candidate: candidate("a") });
    checks.recordRed(
      report("test", "failed"),
      {},
      { ...at(1, "run-2"), candidate: candidate("a") },
    );

    expect(checks.open({ ...at(2), candidate: candidate("b") })).toEqual(["test"]);
  });
});

describe("the bound of the open red checks", () => {
  function fill(checks: OpenFailedChecks, count: number): void {
    for (let index = 0; index < count; index += 1)
      checks.recordRed(report("lint", "failed"), { targetOf: () => String(index) }, at(1, "other"));
  }

  it("never counts a dropped red check as passed", () => {
    const checks = new OpenFailedChecks();
    checks.recordRed(report("test", "failed"), {}, at(1));

    fill(checks, MAX_OPEN_FAILURES);
    checks.recordPassed(report("test", "passed"), {}, at(1));

    expect(checks.open(at(1))).toEqual(["test"]);
    expect(checks.open(at(2, "run-2"))).toEqual(["test"]);
  });

  it("holds nothing back below the bound", () => {
    const checks = new OpenFailedChecks();
    checks.recordRed(report("test", "failed"), {}, at(1));

    fill(checks, MAX_OPEN_FAILURES - 1);
    checks.recordPassed(report("test", "passed"), {}, at(1));

    expect(checks.open(at(1))).toEqual([]);
  });

  it("forgets the red checks of revisions a run has left, which nothing can match again", () => {
    const checks = new OpenFailedChecks();
    for (let revision = 1; revision <= MAX_OPEN_FAILURES + 1; revision += 1)
      checks.recordRed(report("test", "failed"), {}, at(revision));

    expect(checks.open(at(MAX_OPEN_FAILURES + 1))).toEqual(["test"]);
    expect(checks.open(at(1, "run-2"))).toEqual([]);
  });
});
