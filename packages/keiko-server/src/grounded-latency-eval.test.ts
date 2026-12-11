import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPLORATION_BUDGET,
  isWithinBudget,
} from "@oscharko-dev/keiko-contracts/connected-context";

import { FIXTURE_ANSWER_CLAIMS, runGroundedRetrievalLatencyEval } from "./grounded-latency-eval.js";

// Audit KEIKO-0053. The gate script owns the budget decision; this suite owns the measurement's
// two load-bearing properties: it really runs both stages, and the injected-delay lever really
// moves the entailment measurement. Without the second, the gate's non-tautology proof is vacuous.

describe("runGroundedRetrievalLatencyEval", () => {
  it("measures both stages and reports their sum", async () => {
    const sample = await runGroundedRetrievalLatencyEval();

    expect(sample.retrievalMs).toBeGreaterThan(0);
    expect(sample.entailmentMs).toBeGreaterThan(0);
    expect(sample.totalMs).toBeCloseTo(sample.retrievalMs + sample.entailmentMs, 6);
    expect(sample.followUp).toBeUndefined();
  });

  // The entailment stage short-circuits a claim to `unavailable` WITHOUT calling the judge when the
  // cited excerpt exceeds `maxExcerptChars`. An over-long fixture would therefore skip every judge
  // call and the injected delay would measure nothing — the gate would report PASS over an
  // entailment pass that never ran. This pins that the fixture stays on the judged side of that
  // boundary: every cited claim must reach the judge, even though their delays overlap.
  //
  // The claim count comes from the module under test, not a literal here: a hard-coded 8 would keep
  // passing at a lower expectation the moment the fixture shrank, which is the failure this guards.
  it("runs cited-claim judges in parallel within the bounded stage budget", async () => {
    const delayMs = 20;
    const sample = await runGroundedRetrievalLatencyEval({ injectedJudgeDelayMs: delayMs });

    expect(sample.judgedClaims).toBe(FIXTURE_ANSWER_CLAIMS);
    expect(sample.entailmentMs).toBeGreaterThan(0);
    expect(sample.entailmentMs).toBeLessThan(delayMs * FIXTURE_ANSWER_CLAIMS);
  }, 30_000);

  // Relative, not an absolute millisecond ceiling: an absolute threshold is a wall-clock assertion
  // on a shared runner and would flake under load. The claim that matters is that the delay lever —
  // and only the delay lever — moves the number, so compare the two runs against each other.
  it("is inert when no delay is injected", async () => {
    const delayMs = 20;
    // Warm the module and JIT first: when the shuffled order runs this test first in its file, the
    // cold clean run otherwise carries the warm-up cost and shrinks the delta below the bound.
    await runGroundedRetrievalLatencyEval({ injectedJudgeDelayMs: 0 });
    const clean = await runGroundedRetrievalLatencyEval({ injectedJudgeDelayMs: 0 });
    const delayed = await runGroundedRetrievalLatencyEval({ injectedJudgeDelayMs: delayMs });

    // A DELTA assertion, not an absolute ceiling: the delayed run does strictly more work than the
    // clean one, so machine load slows both and cancels out. The parallel fan-out makes the delay
    // visible once per stage rather than once per claim.
    expect(delayed.entailmentMs - clean.entailmentMs).toBeGreaterThan(delayMs / 2);
  }, 30_000);

  it("measures a genuinely unread file admitted by the actual bounded follow-up", async () => {
    const sample = await runGroundedRetrievalLatencyEval({ scenario: "bounded-follow-up" });

    expect(sample.totalMs).toBeGreaterThan(0);
    expect(sample.retrievalMs).toBe(sample.totalMs);
    expect(sample.entailmentMs).toBe(0);
    expect(sample.judgedClaims).toBe(0);
    expect(sample.followUp).toMatchObject({
      passCount: 1,
      admittedPathCount: 1,
      synthesisCalls: 2,
    });
    const usage = sample.followUp?.usage;
    if (usage === undefined) throw new TypeError("Expected the actual follow-up usage");
    expect(usage.filesRead).toBeGreaterThan(0);
    expect(usage.searchCalls).toBeGreaterThan(0);
    expect(usage.excerptBytes).toBeGreaterThan(0);
    expect(isWithinBudget(usage, DEFAULT_EXPLORATION_BUDGET)).toBe(true);
  });

  it("injects the follow-up regression into the actual second synthesis", async () => {
    const injectedFollowUpDelayMs = 40;
    const clean = await runGroundedRetrievalLatencyEval({ scenario: "bounded-follow-up" });
    const delayed = await runGroundedRetrievalLatencyEval({
      scenario: "bounded-follow-up",
      injectedFollowUpDelayMs,
    });

    expect(clean.followUp).toBeDefined();
    expect(delayed.followUp).toBeDefined();
    expect(delayed.followUp?.synthesisCalls).toBe(2);
    const cleanMs = clean.followUp?.synthesisMs ?? 0;
    const delayedMs = delayed.followUp?.synthesisMs ?? 0;
    expect(delayedMs - cleanMs).toBeGreaterThan(injectedFollowUpDelayMs / 2);
  });
});
