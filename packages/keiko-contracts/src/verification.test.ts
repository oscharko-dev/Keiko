import { describe, expect, it } from "vitest";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "./tools.js";
import {
  DEFAULT_VERIFICATION_LIMITS,
  DEPENDENCY_INSTALL_LIMITS,
  VERIFICATION_FAILURE_MESSAGE_MAX_CHARS,
  VERIFICATION_MAX_FAILURE_LOCATIONS,
  VERIFICATION_SETTLEMENT_GRACE_MS,
  VERIFICATION_TOOL_MAX_DURATION_MS,
  VERIFICATION_TOOL_OPERATOR_DECISION_WAIT_MS,
  countMatchesStatus,
  isVerificationFailureLocation,
  isVerificationReport,
  isVerificationResult,
  matchesOverallStatus,
  verificationVerdictText,
  type VerificationFailureLocation,
  type VerificationReport,
  type VerificationResult,
  type VerificationStatus,
} from "./verification.js";

// A result fixture in the pre-#2210 shape (no `locations` field) must still be a valid
// VerificationResult — the `locations` extension is additive and optional (ADR-0126 D3).
function baselineResult(): VerificationResult {
  return {
    kind: "typecheck",
    scriptName: "typecheck",
    command: "npm",
    args: ["run", "typecheck"],
    status: "failed",
    exitCode: 2,
    signal: null,
    durationMs: 1_200,
    truncated: false,
    redacted: true,
    outputSummary: "command output captured (128 bytes) and omitted from summary",
    appliedLimits: [],
  };
}

function guardedResult(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    ...baselineResult(),
    appliedLimits: [
      { dimension: "wall-time", limit: 120_000, enforced: true },
      { dimension: "output-size", limit: 1_048_576, enforced: true },
      { dimension: "memory", limit: 0, enforced: false, note: "not enforced" },
      { dimension: "network", limit: "none", enforced: true },
    ],
    ...overrides,
  };
}

function guardedReport(result: VerificationResult = guardedResult()): VerificationReport {
  return {
    workspaceRoot: "/workspace",
    results: [result],
    overallStatus: "failed",
    startedAtMs: 1,
    durationMs: 2,
    counts: {
      passed: 0,
      failed: 1,
      skipped: 0,
      denied: 0,
      "timed-out": 0,
      cancelled: 0,
      "resource-exceeded": 0,
    },
  };
}

describe("VerificationResult.locations (additive)", () => {
  it("keeps the pre-existing shape valid without a locations field (backward compatible)", () => {
    const result = baselineResult();
    expect(result.locations).toBeUndefined();
    expect("locations" in result).toBe(false);
  });

  it("carries structured failure locations when present", () => {
    const location: VerificationFailureLocation = {
      file: "src/a.ts",
      line: 12,
      column: 34,
      message: "Type 'string' is not assignable to type 'number'.",
      ruleId: "TS2322",
    };
    const result: VerificationResult = { ...baselineResult(), locations: [location] };
    expect(result.locations).toHaveLength(1);
    expect(result.locations?.[0]?.ruleId).toBe("TS2322");
  });

  it("allows a location with only a file (line/column/ruleId optional)", () => {
    const location: VerificationFailureLocation = { file: "src/b.ts", message: "boom" };
    expect(location.line).toBeUndefined();
    expect(location.column).toBeUndefined();
    expect(location.ruleId).toBeUndefined();
  });
});

describe("verification failure-location caps", () => {
  it("exposes frozen, positive numeric bounds the parser must honor", () => {
    expect(Number.isInteger(VERIFICATION_MAX_FAILURE_LOCATIONS)).toBe(true);
    expect(VERIFICATION_MAX_FAILURE_LOCATIONS).toBeGreaterThan(0);
    expect(Number.isInteger(VERIFICATION_FAILURE_MESSAGE_MAX_CHARS)).toBe(true);
    expect(VERIFICATION_FAILURE_MESSAGE_MAX_CHARS).toBeGreaterThan(0);
  });

  it("gives one verification step thirty minutes and keeps the no-network default", () => {
    // Owner decision 2026-11-24: a Maven build or a full test suite on a self-hosted model setup
    // must not end at two minutes.
    expect(DEFAULT_VERIFICATION_LIMITS.wallTimeMs).toBe(1_800_000);
    expect(DEFAULT_VERIFICATION_LIMITS.network).toBe("none");
  });
});

describe("deep verification wire guards", () => {
  it("accepts only the completed phases of the named passing script", () => {
    const result = { ...guardedResult(), status: "passed", scriptName: "test" };
    expect(isVerificationResult({ ...result, completedScriptNames: ["test"] })).toBe(true);
    expect(
      isVerificationResult({ ...result, completedScriptNames: ["pretest", "test", "posttest"] }),
    ).toBe(true);
    for (const names of [
      [],
      ["pretest"],
      ["posttest", "test"],
      ["test", "test"],
      ["test", "other"],
    ]) {
      expect(isVerificationResult({ ...result, completedScriptNames: names })).toBe(false);
    }
    expect(
      isVerificationResult({ ...result, status: "failed", completedScriptNames: ["test"] }),
    ).toBe(false);
  });

  it("accepts the canonical producer shape", () => {
    expect(isVerificationResult(guardedResult())).toBe(true);
    expect(isVerificationReport(guardedReport())).toBe(true);
  });

  it("accepts the retained and discarded output counts and rejects a hostile one", () => {
    const result = guardedResult();
    expect(
      isVerificationResult({ ...result, outputRetainedBytes: 4_096, outputDiscardedBytes: 26_000 }),
    ).toBe(true);
    expect(isVerificationResult({ ...result, outputDiscardedBytes: -1 })).toBe(false);
    expect(isVerificationResult({ ...result, outputRetainedBytes: 1.5 })).toBe(false);
    expect(isVerificationResult({ ...result, outputDiscardedBytes: "26" })).toBe(false);
  });

  it("rejects open-ended or non-redacted result shapes", () => {
    const result = guardedResult();
    expect(isVerificationResult({ ...result, kind: "deploy" })).toBe(false);
    expect(isVerificationResult({ ...result, status: "warning" })).toBe(false);
    expect(isVerificationResult({ ...result, redacted: false })).toBe(false);
    expect(isVerificationResult({ ...result, extra: "hostile" })).toBe(false);
    expect(isVerificationResult({ ...result, durationMs: Number.NaN })).toBe(false);
    expect(isVerificationResult({ ...result, durationMs: -1 })).toBe(false);
  });

  it("requires a complete, unique, exact applied-limit shape", () => {
    const result = guardedResult();
    expect(
      isVerificationResult({ ...result, appliedLimits: result.appliedLimits.slice(0, 3) }),
    ).toBe(false);
    expect(
      isVerificationResult({
        ...result,
        appliedLimits: [result.appliedLimits[0], ...result.appliedLimits.slice(0, 3)],
      }),
    ).toBe(false);
    expect(
      isVerificationResult({
        ...result,
        appliedLimits: [{ dimension: "cpu", limit: 1, enforced: true }],
      }),
    ).toBe(false);
    expect(
      isVerificationResult({
        ...result,
        appliedLimits: [
          { ...result.appliedLimits[0], note: "ok", secret: "leak" },
          ...result.appliedLimits.slice(1),
        ],
      }),
    ).toBe(false);
  });

  it("validates bounded, workspace-relative failure locations deeply", () => {
    const valid = { file: "src/a.ts", line: 1, column: 2, message: "boom", ruleId: "TS1" };
    expect(isVerificationFailureLocation(valid)).toBe(true);
    for (const file of [
      "/etc/passwd",
      "../escape.ts",
      "src/../escape.ts",
      "C:\\x.ts",
      "\\\\host\\x.ts",
      "src\\a.ts",
      "src/a\u0000.ts",
    ]) {
      expect(isVerificationFailureLocation({ ...valid, file })).toBe(false);
    }
    expect(isVerificationFailureLocation({ ...valid, line: 0 })).toBe(false);
    expect(isVerificationFailureLocation({ ...valid, column: 2_147_483_648 })).toBe(false);
    expect(isVerificationFailureLocation({ ...valid, line: undefined, column: 2 })).toBe(false);
    expect(
      isVerificationFailureLocation({
        ...valid,
        message: "x".repeat(VERIFICATION_FAILURE_MESSAGE_MAX_CHARS + 1),
      }),
    ).toBe(false);
    expect(isVerificationFailureLocation({ ...valid, extra: true })).toBe(false);
  });

  it("rejects oversized location arrays and malformed nested locations", () => {
    const valid = { file: "src/a.ts", message: "boom" };
    expect(
      isVerificationResult({
        ...guardedResult(),
        locations: Array.from({ length: VERIFICATION_MAX_FAILURE_LOCATIONS + 1 }, () => valid),
      }),
    ).toBe(false);
    expect(
      isVerificationResult({ ...guardedResult(), locations: [{ ...valid, file: "/host/a.ts" }] }),
    ).toBe(false);
  });

  it("requires finite consistent status counts and bounded exact report fields", () => {
    const report = guardedReport();
    expect(isVerificationReport({ ...report, overallStatus: "unknown" })).toBe(false);
    expect(isVerificationReport({ ...report, overallStatus: "passed" })).toBe(false);
    expect(isVerificationReport({ ...report, durationMs: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isVerificationReport({ ...report, startedAtMs: -1 })).toBe(false);
    expect(isVerificationReport({ ...report, extra: true })).toBe(false);
    expect(isVerificationReport({ ...report, counts: { ...report.counts, failed: 0 } })).toBe(
      false,
    );
    expect(isVerificationReport({ ...report, counts: { ...report.counts, other: 1 } })).toBe(false);
    expect(
      isVerificationReport({ ...report, counts: { ...report.counts, failed: Number.NaN } }),
    ).toBe(false);
    expect(isVerificationReport({ ...report, workspaceRoot: `/${"😀".repeat(2_048)}` })).toBe(
      false,
    );
  });
});

// KEIKO-0159: matchesOverallStatus and countMatchesStatus used to be private to this module, each
// re-implemented byte-for-byte in editor-agent-verification.ts (its own matchesOverallStatus, and the
// counts-match loop inside parseCounts). Both are exported so editor-agent-verification.ts imports
// them instead of carrying a second copy that can silently drift from this one. The shared parameter
// shape is the minimal `{ status }` projection (not VerificationResult), so RedactedVerificationStep
// -- the agent-facing surface's own, differently-shaped step -- satisfies it without coupling the two
// report types together.
describe("matchesOverallStatus (KEIKO-0159, shared with editor-agent-verification.ts)", () => {
  it.each<[VerificationStatus, readonly VerificationStatus[], boolean]>([
    ["cancelled", ["passed"], true],
    ["cancelled", [], true],
    ["cancelled", ["cancelled"], true],
    // Passed means every planned step ran: a skipped one leaves the report "skipped".
    ["passed", ["passed", "skipped"], false],
    ["skipped", ["passed", "skipped"], true],
    // The orchestrator reports an empty run as failed (KEIKO-0848); the guard reads the same rule.
    ["passed", [], false],
    ["failed", [], true],
    ["skipped", ["skipped"], true],
    ["passed", ["skipped"], false],
    // A refused check is no verdict: never a pass, never a failure.
    ["denied", ["denied"], true],
    ["denied", ["passed", "denied"], true],
    ["denied", ["skipped", "denied"], true],
    ["failed", ["denied"], false],
    ["passed", ["passed", "denied"], false],
    ["failed", ["denied", "failed"], true],
    ["failed", ["passed", "timed-out"], true],
    ["failed", ["passed", "resource-exceeded"], true],
    ["failed", ["passed", "failed"], true],
    ["passed", ["passed", "failed"], false],
    ["failed", ["cancelled"], false],
  ])("matchesOverallStatus(%s, %j) === %s", (overallStatus, statuses, expected) => {
    const items = statuses.map((status) => ({ status }));
    expect(matchesOverallStatus(overallStatus, items)).toBe(expected);
  });

  it("accepts the minimal { status } projection RedactedVerificationStep also satisfies", () => {
    // A bare { status } object -- not a full VerificationResult -- must be accepted: this is exactly
    // the shape editor-agent-verification.ts's RedactedVerificationStep passes through.
    expect(matchesOverallStatus("skipped", [{ status: "passed" }, { status: "skipped" }])).toBe(
      true,
    );
  });
});

describe("verificationVerdictText", () => {
  it.each<[VerificationStatus, string]>([
    ["passed", "passed"],
    ["skipped", "not fully checked"],
    ["denied", "not verified (denied)"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
  ])("a %s report reads %s", (overallStatus, text) => {
    expect(verificationVerdictText({ overallStatus })).toBe(text);
  });
});

describe("countMatchesStatus (KEIKO-0159, shared with editor-agent-verification.ts)", () => {
  it("counts items by status against the minimal { status } projection", () => {
    const items: readonly { readonly status: VerificationStatus }[] = [
      { status: "passed" },
      { status: "passed" },
      { status: "failed" },
    ];
    expect(countMatchesStatus(2, "passed", items)).toBe(true);
    expect(countMatchesStatus(1, "passed", items)).toBe(false);
    expect(countMatchesStatus(1, "failed", items)).toBe(true);
    expect(countMatchesStatus(0, "skipped", items)).toBe(true);
    expect(countMatchesStatus(0, "cancelled", items)).toBe(true);
  });
});

// PR #3452 (F43): the verification tool's budget carries the whole human-decision wait on top of its
// install and step ceilings, so a package-script trust decision never eats a build's own time and
// the retry it enables still fits.
describe("the governed verification tool's settlement budget", () => {
  it("adds the whole package-script trust wait and a grace to its install and step ceilings", () => {
    expect(VERIFICATION_TOOL_OPERATOR_DECISION_WAIT_MS).toBe(GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS);
    // Literal pins (PR #3452 review): the 60-minute wait, the 20-minute install, one 30-minute
    // step and the grace (owner decision 2026-11-24). A budget that lost its grace, or kept only
    // slack, changes the total.
    expect(VERIFICATION_SETTLEMENT_GRACE_MS).toBe(15_000);
    expect(DEPENDENCY_INSTALL_LIMITS.wallTimeMs).toBe(1_200_000);
    expect(VERIFICATION_TOOL_MAX_DURATION_MS).toBe(6_615_000);
  });
});
