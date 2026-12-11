import { describe, expect, it } from "vitest";
import {
  ciReadinessProof,
  parseActivityLogLines,
  type ActivityLogLine,
  type CiReadinessDisplay,
} from "./coding-issue-ci-proof.js";

const SUBJECT: CiReadinessDisplay = {
  state: "technical-ready",
  runId: "run-subject",
  headSha: "a".repeat(40),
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

  it("does not count another readiness state as the technical-ready display", () => {
    expect(ciReadinessProof([display({ deliveryState: "stale" })], SUBJECT).displayed).toBe(0);
  });
});

describe("parseActivityLogLines", () => {
  const complete = JSON.stringify(display());

  it("defers an unfinished tail while polling", () => {
    expect(parseActivityLogLines(`${complete}\n{"op":"client.co\n`, { deferTail: true })).toEqual([
      display(),
    ]);
  });

  it("rejects the unfinished tail when the log is read as final", () => {
    expect(() =>
      parseActivityLogLines(`${complete}\n{"op":"client.co\n`, { deferTail: false }),
    ).toThrow(SyntaxError);
  });

  it("rejects a malformed record before the tail even while polling", () => {
    expect(() => parseActivityLogLines(`{"op":\n${complete}\n`, { deferTail: true })).toThrow(
      SyntaxError,
    );
  });
});
