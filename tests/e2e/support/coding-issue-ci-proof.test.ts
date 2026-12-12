import { describe, expect, it } from "vitest";
import {
  ciReadinessProof,
  completeSegmentRecords,
  settleCiReceiptEvidence,
  terminatedSegmentRecords,
  type ActivityLogLine,
  type CiReadinessDisplay,
  type CiReceiptSample,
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

describe("settleCiReceiptEvidence", () => {
  const pair = `${JSON.stringify(observation())}\n${JSON.stringify(display())}\n`;
  function sample(text: string): CiReceiptSample {
    return { complete: true, segments: [text], window: [text] };
  }
  // A scripted clock: each sleep advances it, so the deadline is reached without wall time.
  function scripted(samples: readonly CiReceiptSample[]): {
    readonly read: () => CiReceiptSample;
    readonly options: Parameters<typeof settleCiReceiptEvidence>[2];
    readonly reads: () => number;
  } {
    let clock = 0;
    let index = 0;
    return {
      read: () => samples[Math.min(index++, samples.length - 1)] ?? sample(""),
      options: {
        timeoutMs: 1_000,
        intervalMs: 100,
        now: () => clock,
        sleep: (ms): Promise<void> => {
          clock += ms;
          return Promise.resolve();
        },
      },
      reads: () => index,
    };
  }

  it("reads again after a short write and settles on the completed record", async () => {
    const shortWrite = `${pair}${JSON.stringify({ op: "unrelated" })}`;
    const run = scripted([sample(shortWrite), sample(`${shortWrite}\n`)]);
    const evidence = await settleCiReceiptEvidence(run.read, SUBJECT, run.options);
    expect(evidence).toMatchObject({ observations: 1, displayed: 1 });
    expect(evidence.log).toBe(`${shortWrite}\n`);
    expect(run.reads()).toBe(2);
  });

  it("reads again when a sample taken across a segment seal misses the pair", async () => {
    const run = scripted([{ complete: true, segments: [], window: [] }, sample(pair)]);
    await expect(settleCiReceiptEvidence(run.read, SUBJECT, run.options)).resolves.toMatchObject({
      observations: 1,
      displayed: 1,
    });
    expect(run.reads()).toBe(2);
  });

  it("reads again when a listed segment vanished, so a later segment's content is not lost", async () => {
    const marker = `${JSON.stringify({ op: "unrelated", note: "FORBIDDEN_MARKER" })}\n`;
    const run = scripted([
      { complete: false, segments: [pair], window: [pair] },
      { complete: true, segments: [pair, marker], window: [pair, marker] },
    ]);
    const evidence = await settleCiReceiptEvidence(run.read, SUBJECT, run.options);
    expect(evidence.log).toContain("FORBIDDEN_MARKER");
    expect(run.reads()).toBe(2);
  });

  it("fails at the deadline when a tail never completes", async () => {
    const run = scripted([sample(`${pair}{"op":"unrelated"`)]);
    await expect(settleCiReceiptEvidence(run.read, SUBJECT, run.options)).rejects.toThrow(
      "Activity Log receipt did not settle: a record is still being written",
    );
  });

  it("fails at the deadline when the pair never appears", async () => {
    const run = scripted([sample(`${JSON.stringify(observation())}\n`)]);
    await expect(settleCiReceiptEvidence(run.read, SUBJECT, run.options)).rejects.toThrow(
      "Activity Log receipt did not settle: the causal pair is missing",
    );
  });

  it("fails at once on a malformed newline-terminated record", async () => {
    const run = scripted([sample(`${pair}{"op":\n`)]);
    await expect(settleCiReceiptEvidence(run.read, SUBJECT, run.options)).rejects.toThrow(
      SyntaxError,
    );
    expect(run.reads()).toBe(1);
  });
});
