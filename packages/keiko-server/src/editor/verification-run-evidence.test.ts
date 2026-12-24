import { describe, expect, it } from "vitest";
import type { VerificationReport, VerificationStatus } from "@oscharko-dev/keiko-contracts";
import { buildEditorVerificationRunEvidenceEntry } from "./verification-run-evidence.js";

function report(overallStatus: VerificationStatus): VerificationReport {
  const counts: Record<VerificationStatus, number> = {
    passed: 0,
    failed: 0,
    skipped: 0,
    denied: 0,
    "timed-out": 0,
    cancelled: 0,
    "resource-exceeded": 0,
  };
  return {
    workspaceRoot: "/ws",
    results: [],
    overallStatus,
    startedAtMs: 1,
    durationMs: 2,
    counts,
  };
}

describe("the outcome a verification run records as evidence", () => {
  it.each([
    ["passed", "completed"],
    ["skipped", "completed"],
    ["denied", "completed"],
    ["failed", "failed"],
    ["resource-exceeded", "failed"],
    ["timed-out", "limit-exceeded"],
    ["cancelled", "cancelled"],
  ] as const)("%s is recorded as %s and keeps its own status", (status, outcome) => {
    const entry = buildEditorVerificationRunEvidenceEntry({
      runId: "run-1",
      projectId: "/ws",
      report: report(status),
      startedAt: 1,
    });
    expect(entry.run.outcome).toBe(outcome);
    expect(entry.verification?.overallStatus).toBe(status);
  });
});
