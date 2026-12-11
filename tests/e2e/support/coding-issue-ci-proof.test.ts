import { describe, expect, it } from "vitest";
import {
  ciReadinessProof,
  completeSegmentRecords,
  terminatedSegmentRecords,
  type ActivityLogLine,
  type CiReadinessDisplay,
} from "./coding-issue-ci-proof.js";

const SUBJECT: CiReadinessDisplay = {
  state: "technical-ready",
  runId: "run-subject",
  headSha: "a".repeat(40),
  logCursor: new Map(),
};

function observation(overrides: Partial<Record<string, unknown>> = {}): ActivityLogLine {
  return {
    op: "git.ci-observation",
    runId: SUBJECT.runId,
    correlationId: SUBJECT.runId,
    phase: "observed",
    state: "technical-ready",
    headSha: SUBJECT.headSha,
    ...overrides,
  };
}
function display(overrides: Partial<Record<string, unknown>> = {}): ActivityLogLine {
  return {
    op: "client.coding-workbench.interaction",
    interaction: "delivery-step-shown",
    deliveryStep: "ci-readiness",
    deliveryState: "technical-ready",
    correlationId: SUBJECT.runId,
    ...overrides,
  };
}

describe("ciReadinessProof", () => {
  it("counts the subject run's observation and display", () => {
    expect(ciReadinessProof([observation(), display()], SUBJECT)).toEqual({
      observations: 1,
      displayed: 1,
    });
  });

  it("proves nothing from another run's records", () => {
    const other = "run-other";
    const lines = [
      observation({ runId: other, correlationId: other }),
      display({ correlationId: other }),
    ];
    expect(ciReadinessProof(lines, SUBJECT)).toEqual({ observations: 0, displayed: 0 });
  });

  it("requires a completed technical-ready observation at the captured head", () => {
    const lines = [
      observation({ phase: "started", state: undefined }),
      observation({ state: "pending" }),
      observation({ headSha: "b".repeat(40) }),
    ];
    expect(ciReadinessProof(lines, SUBJECT).observations).toBe(0);
  });

  it("does not certify the new head with a display of the same run's previous head", () => {
    const previous = "b".repeat(40);
    const lines = [observation({ headSha: previous }), display(), observation()];
    expect(ciReadinessProof(lines, SUBJECT)).toEqual({ observations: 1, displayed: 0 });
  });

  it("ends eligibility when the run later observes another head", () => {
    const lines = [observation(), observation({ headSha: "b".repeat(40) }), display()];
    expect(ciReadinessProof(lines, SUBJECT)).toEqual({ observations: 1, displayed: 0 });
  });

  it("ends eligibility when the run later observes another state", () => {
    const lines = [observation(), observation({ state: "pending" }), display()];
    expect(ciReadinessProof(lines, SUBJECT).displayed).toBe(0);
  });

  it("does not count another readiness state as the technical-ready display", () => {
    expect(ciReadinessProof([display({ deliveryState: "stale" })], SUBJECT).displayed).toBe(0);
  });
});

describe("completeSegmentRecords", () => {
  const complete = `${JSON.stringify(display())}\n`;

  it("defers each segment's unterminated tail while polling", () => {
    expect(completeSegmentRecords([`${complete}{"op":"client.co`, complete])).toEqual([
      display(),
      display(),
    ]);
  });

  it("rejects a terminated malformed record in the newest segment", () => {
    expect(() => completeSegmentRecords([complete, `{"op":\n`])).toThrow(SyntaxError);
  });

  it("rejects a terminated malformed record before a segment's tail", () => {
    expect(() => completeSegmentRecords([`{"op":\n${complete}`])).toThrow(SyntaxError);
  });
});

describe("terminatedSegmentRecords", () => {
  const complete = `${JSON.stringify(observation())}\n`;

  it("parses a final window of terminated records", () => {
    expect(terminatedSegmentRecords([complete, ""])).toEqual([observation()]);
  });

  it("rejects valid JSON whose terminator a short write has not added yet", () => {
    expect(() => terminatedSegmentRecords([`${complete}${JSON.stringify(display())}`])).toThrow(
      "unterminated record",
    );
  });

  it("rejects a terminated malformed record", () => {
    expect(() => terminatedSegmentRecords([`{"op":\n`])).toThrow(SyntaxError);
  });
});
