import { describe, expect, it } from "vitest";

import { unclosedOutcome } from "../testing/release-lab/customer-workbench.mjs";

describe("a run the application-control case cannot judge", () => {
  it("names its end and only its own closed log fields", () => {
    const lines = [
      { op: "runtime.confinement.failed", errorKind: "internal", correlationId: "run-1" },
      { op: "runtime.process-guard.unavailable", correlationId: "run-1", extra: { reason: "x" } },
      { op: "other.run", correlationId: "run-2" },
      { op: "server.diagnostic.failure", correlationId: "run-1", diagnosticSummary: "never shown" },
    ];
    expect(unclosedOutcome(lines, { runId: "run-1", state: "failed", failureCode: "F" })).toBe(
      "unclosed outcome: state failed, failure F, run lines runtime.confinement.failed:internal " +
        "runtime.process-guard.unavailable:x server.diagnostic.failure",
    );
  });

  it("says so when there was no run or no line", () => {
    // A line without a correlation belongs to no run, also when there is none.
    expect(unclosedOutcome([{ op: "other.run" }], undefined)).toBe(
      "unclosed outcome: state none, failure none, run lines none",
    );
  });
});
