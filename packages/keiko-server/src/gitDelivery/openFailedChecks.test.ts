import { describe, expect, it } from "vitest";
import type {
  VerificationKind,
  VerificationReport,
  VerificationStatus,
} from "@oscharko-dev/keiko-contracts";
import { OpenFailedChecks, type CheckState } from "./openFailedChecks.js";

function report(kind: VerificationKind, status: VerificationStatus): VerificationReport {
  return {
    results: [{ kind, status, detail: "" }],
    startedAtMs: 10,
  } as unknown as VerificationReport;
}

const at = (editRevision: number, runId = "run-1"): CheckState => ({
  runId,
  checkout: "A",
  candidate: undefined,
  editRevision,
});

describe("a red check of another run on the same candidate", () => {
  const candidate = (tree: string): NonNullable<CheckState["candidate"]> => ({
    head: { kind: "unborn", branch: "main", objectIdLength: 40 },
    base: { kind: "unborn", branch: "main", objectIdLength: 40 },
    stagedTreeDigest: tree,
    checkout: "A",
    repositoryDigest: "repository",
    clean: true,
  });

  it("keeps both holds and releases local across equal staged trees", () => {
    const ledger = new OpenFailedChecks();
    const a = { ...at(1), candidate: candidate("same") };
    const b = { ...a, checkout: "B", candidate: { ...a.candidate, checkout: "B" }, runId: "run-2" };
    const again = { ...a, runId: "run-3" };
    ledger.recordRed(report("test", "failed"), { packageDir: "app" }, a, 10);
    expect(ledger.open(again)).toEqual(["test"]);
    expect(ledger.openPackages(b)).toEqual([]);
    expect(ledger.openTargets(b)).toEqual([]);
    ledger.recordPassed(report("test", "passed"), { admittedAtMs: 20 }, b);
    expect(ledger.open(a)).toEqual(["test"]);
    ledger.recordPassed(report("test", "passed"), { admittedAtMs: 20 }, again);
    expect(ledger.open(a)).toEqual([]);
  });

  it("bounds the shared detail ledger while keeping overflow with its checkout", () => {
    const ledger = new OpenFailedChecks(1);
    const other = { ...at(1), checkout: "B" };
    ledger.recordRed(report("test", "failed"), {}, at(1), 10);
    ledger.recordRed(report("lint", "failed"), {}, other, 11);
    expect(ledger.openTargets(other)).toEqual(["lint"]);
    expect(ledger.openTargets(at(1))).toEqual(["dropped:test"]);
  });

  it("isolates revision-only results and overflow in two checkouts", () => {
    const ledger = new OpenFailedChecks(1);
    const other = { ...at(1), checkout: "B" };
    ledger.recordRed(report("test", "failed"), {}, at(1), 10);
    ledger.recordRed(report("lint", "failed"), {}, at(1), 12);
    expect(ledger.open(other)).toEqual([]);
    ledger.recordPassed(report("lint", "passed"), { admittedAtMs: 20 }, other);
    expect(ledger.open(at(1))).toEqual(["lint", "test"]);
  });

  it("leaves the first run's hold on its revision", () => {
    const checks = new OpenFailedChecks();
    checks.recordRed(report("test", "failed"), {}, { ...at(2), candidate: candidate("a") }, 10);
    checks.recordRed(
      report("test", "failed"),
      {},
      { ...at(1, "run-2"), candidate: candidate("a") },
      10,
    );

    expect(checks.open({ ...at(2), candidate: candidate("b") })).toEqual(["test"]);
  });
});

describe("two red results recorded in the other order than they arrived", () => {
  it("are answered only by a run admitted after the newest one", () => {
    const checks = new OpenFailedChecks();
    checks.recordRed(report("test", "failed"), {}, at(1), 200);
    checks.recordRed(report("test", "failed"), {}, at(1), 100);

    checks.recordPassed(report("test", "passed"), { admittedAtMs: 150 }, at(1));
    expect(checks.open(at(1))).toEqual(["test"]);
    checks.recordPassed(report("test", "passed"), { admittedAtMs: 250 }, at(1));
    expect(checks.open(at(1))).toEqual([]);
  });
});

describe("the bound of the open red checks", () => {
  const MAX = 16;

  function fill(checks: OpenFailedChecks, count: number): void {
    for (let index = 0; index < count; index += 1)
      checks.recordRed(
        report("lint", "failed"),
        { targetOf: () => String(index) },
        at(1, "other"),
        10,
      );
  }

  it("never counts a dropped red check as passed", () => {
    const checks = new OpenFailedChecks(MAX);
    checks.recordRed(report("test", "failed"), {}, at(1), 10);

    fill(checks, MAX);
    checks.recordPassed(report("test", "passed"), { admittedAtMs: 11 }, at(1));

    expect(checks.open(at(1))).toEqual(["test"]);
    expect(checks.open(at(2, "run-2"))).toEqual(["test"]);
  });

  it("holds nothing back below the bound", () => {
    const checks = new OpenFailedChecks(MAX);
    checks.recordRed(report("test", "failed"), {}, at(1), 10);

    fill(checks, MAX - 1);
    checks.recordPassed(report("test", "passed"), { admittedAtMs: 11 }, at(1));

    expect(checks.open(at(1))).toEqual([]);
  });

  it("forgets the red checks of revisions a run has left, which nothing can match again", () => {
    const checks = new OpenFailedChecks(MAX);
    for (let revision = 1; revision <= MAX + 1; revision += 1)
      checks.recordRed(report("test", "failed"), {}, at(revision), 10);

    expect(checks.open(at(MAX + 1))).toEqual(["test"]);
    expect(checks.open(at(1, "run-2"))).toEqual([]);
  });
});

describe("what counts as a red check", () => {
  it.each([
    ["failed", 1],
    ["timed-out", 1],
    ["resource-exceeded", 1],
    ["denied", 0],
    ["cancelled", 0],
    ["skipped", 0],
  ] as const)("holds a step that ended %s %i time(s)", (status, held) => {
    const checks = new OpenFailedChecks();
    checks.recordRed(report("test", status), {}, at(1), 10);

    expect(checks.open(at(1))).toHaveLength(held);
  });
});

describe("a candidate's red check", () => {
  it("is not forgotten when the run moves to a later revision", () => {
    const checks = new OpenFailedChecks();
    const staged: CheckState = {
      ...at(2),
      candidate: {
        head: { kind: "unborn", branch: "main", objectIdLength: 40 },
        base: { kind: "unborn", branch: "main", objectIdLength: 40 },
        stagedTreeDigest: "a",
        checkout: "A",
        repositoryDigest: "repository",
        clean: true,
      },
    };
    checks.recordRed(report("test", "failed"), {}, staged, 10);
    checks.recordRed(report("lint", "failed"), {}, at(3), 10);

    expect(checks.open({ ...staged, editRevision: 4 })).toEqual(["test"]);
  });
});

describe("a pass of a call admitted before the red result arrived", () => {
  it("does not answer it, however late its report says it started", () => {
    const checks = new OpenFailedChecks();
    checks.recordRed(report("test", "failed"), {}, at(1), 9);

    checks.recordPassed(report("test", "passed"), { admittedAtMs: 8 }, at(1));
    expect(checks.open(at(1))).toEqual(["test"]);

    // The same millisecond proves no order, so it does not answer it either.
    checks.recordPassed(report("test", "passed"), { admittedAtMs: 9 }, at(1));
    expect(checks.open(at(1))).toEqual(["test"]);

    checks.recordPassed(report("test", "passed"), { admittedAtMs: 10 }, at(1));
    expect(checks.open(at(1))).toEqual([]);
  });
});

describe("the folders of red checks past the limit", () => {
  // A forgotten check still holds, so its kind can no longer list its folders as if they were all.
  it("answers an unknown folder for a kind whose check was dropped", () => {
    const checks = new OpenFailedChecks(1);
    const first = { packageDir: "packages/a", targetOf: (): string => "tests-package-a" };
    const second = { packageDir: "packages/b", targetOf: (): string => "tests-package-b" };
    checks.recordRed(report("test", "failed"), first, at(1), 1);
    checks.recordRed(report("test", "failed"), second, at(1), 2);
    expect(checks.openPackages(at(1))).toEqual([
      { kind: "test", packageDir: "packages/b" },
      { kind: "test", packageDir: "" },
    ]);
  });
});
