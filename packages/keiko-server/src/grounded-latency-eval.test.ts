import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EXPLORATION_BUDGET,
  isWithinBudget,
} from "@oscharko-dev/keiko-contracts/connected-context";

import { FIXTURE_ANSWER_CLAIMS, runGroundedRetrievalLatencyEval } from "./grounded-latency-eval.js";

// Charges the faked clock for two kinds of work that otherwise cost no controlled time: opening an
// empty fixture store (which replays its whole schema history) and indexing the corpus. Outside
// controlled time both wrappers only count and delegate.
const STORE_OPEN_COST_MS = 1_000;
const INDEXING_COST_MS = 50;
const charged = vi.hoisted(() => ({ storeOpens: 0 }));

function chargeStoreOpen<T>(store: T): T {
  charged.storeOpens += 1;
  if (vi.isFakeTimers()) vi.advanceTimersByTime(STORE_OPEN_COST_MS);
  return store;
}

vi.mock("./store/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store/index.js")>();
  return {
    ...actual,
    createInMemoryUiStore: (
      ...args: Parameters<typeof actual.createInMemoryUiStore>
    ): ReturnType<typeof actual.createInMemoryUiStore> =>
      chargeStoreOpen(actual.createInMemoryUiStore(...args)),
  };
});

vi.mock("@oscharko-dev/keiko-local-knowledge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@oscharko-dev/keiko-local-knowledge")>();
  return {
    ...actual,
    openKnowledgeStore: (
      ...args: Parameters<typeof actual.openKnowledgeStore>
    ): ReturnType<typeof actual.openKnowledgeStore> =>
      chargeStoreOpen(actual.openKnowledgeStore(...args)),
    refreshRepositoryPod: (
      ...args: Parameters<typeof actual.refreshRepositoryPod>
    ): ReturnType<typeof actual.refreshRepositoryPod> => {
      if (vi.isFakeTimers()) vi.advanceTimersByTime(INDEXING_COST_MS);
      return actual.refreshRepositoryPod(...args);
    },
  };
});

// Audit KEIKO-0053. The gate script owns the budget decision; this suite owns the measurement's
// two load-bearing properties: it really runs both stages, and the injected-delay lever really
// moves the entailment measurement. Without the second, the gate's non-tautology proof is vacuous.
//
// The lever assertions below run under controlled time: `performance.now()` and `setTimeout` are
// faked, and the clock only moves to the next scheduled timer once the event loop is otherwise
// idle. A sample then measures exactly the injected delays, so a scheduling pause on a loaded
// runner cannot move the verdict. The real wall-clock budget stays with
// `check:grounded-retrieval-latency`, which owns the performance decision.
// The driver's own bound, on the real clock (`Date` stays real): a run that can never settle
// fails here and restores real timers, instead of looping after its test has timed out.
const CONTROLLED_TIME_REAL_LIMIT_MS = 20_000;
async function underControlledTime<T>(
  run: () => Promise<T>,
  realLimitMs = CONTROLLED_TIME_REAL_LIMIT_MS,
): Promise<T> {
  const deadline = Date.now() + realLimitMs;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const progress = { settled: false };
    // Settlement handlers attach before the first yield, so a rejecting run reaches the caller
    // through the returned promise and never surfaces as an unhandled rejection meanwhile.
    const outcome = run().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    void outcome.finally(() => {
      progress.settled = true;
    });
    while (!progress.settled) {
      if (Date.now() > deadline)
        throw new Error(`controlled-time run did not settle within ${String(realLimitMs)} ms`);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await vi.advanceTimersToNextTimerAsync();
    }
    const result = await outcome;
    if (!result.ok) throw result.error;
    return result.value;
  } finally {
    vi.useRealTimers();
  }
}

describe("runGroundedRetrievalLatencyEval", () => {
  it("returns a rejecting run's error through controlled time without an unhandled rejection", async () => {
    await expect(
      underControlledTime(() => Promise.reject(new Error("controlled-time-rejection"))),
    ).rejects.toThrow("controlled-time-rejection");
    expect(vi.isFakeTimers()).toBe(false);
  });

  it("bounds a run that never settles and restores real timers", async () => {
    await expect(
      underControlledTime(() => new Promise<never>(() => undefined), 50),
    ).rejects.toThrow("controlled-time run did not settle within 50 ms");
    expect(vi.isFakeTimers()).toBe(false);
  });

  it("measures both stages and reports their sum", async () => {
    const sample = await runGroundedRetrievalLatencyEval();

    expect(sample.retrievalMs).toBeGreaterThan(0);
    expect(sample.entailmentMs).toBeGreaterThan(0);
    expect(sample.totalMs).toBeCloseTo(sample.retrievalMs + sample.entailmentMs, 6);
    expect(sample.followUp).toBeUndefined();
  });

  // An empty store replays every schema migration ever shipped, so its cost grows with each release
  // and says nothing about retrieval: it had reached four fifths of the semantic sample and
  // failed the gate on a slow runner with the retrieval path unchanged. Indexing stays measured.
  it("keeps opening the fixture stores out of the semantic sample but measures indexing", async () => {
    const opensBefore = charged.storeOpens;
    const sample = await underControlledTime(() => runGroundedRetrievalLatencyEval());

    expect(charged.storeOpens - opensBefore).toBe(2);
    expect(sample.retrievalPhases?.storeOpenMs).toBe(
      (charged.storeOpens - opensBefore) * STORE_OPEN_COST_MS,
    );
    expect(sample.retrievalMs).toBeGreaterThanOrEqual(INDEXING_COST_MS);
    expect(sample.retrievalPhases?.fixtureSetupMs).toBeGreaterThanOrEqual(INDEXING_COST_MS);
    const { fixtureSetupMs = 0, requestRetrievalMs, finalizationMs } = sample.retrievalPhases ?? {};
    expect(requestRetrievalMs).toBeLessThan(INDEXING_COST_MS);
    expect(requestRetrievalMs).toBeGreaterThanOrEqual(0);
    expect(finalizationMs).toBeLessThan(INDEXING_COST_MS);
    expect(fixtureSetupMs + (requestRetrievalMs ?? 0) + (finalizationMs ?? 0)).toBeCloseTo(
      sample.retrievalMs,
      6,
    );

    expect(sample.totalMs).toBeLessThan(STORE_OPEN_COST_MS);
  });

  it("keeps opening the fixture store out of the bounded follow-up sample", async () => {
    const opensBefore = charged.storeOpens;
    const injectedFollowUpDelayMs = 40;
    const sample = await underControlledTime(() =>
      runGroundedRetrievalLatencyEval({ scenario: "bounded-follow-up", injectedFollowUpDelayMs }),
    );

    expect(charged.storeOpens - opensBefore).toBe(1);
    expect(sample.totalMs).toBeGreaterThanOrEqual(injectedFollowUpDelayMs);
    expect(sample.totalMs).toBeLessThan(STORE_OPEN_COST_MS);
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
    const sample = await underControlledTime(() =>
      runGroundedRetrievalLatencyEval({ injectedJudgeDelayMs: delayMs }),
    );

    expect(sample.judgedClaims).toBe(FIXTURE_ANSWER_CLAIMS);
    expect(sample.entailmentMs).toBeGreaterThan(0);
    expect(sample.entailmentMs).toBeLessThan(delayMs * FIXTURE_ANSWER_CLAIMS);
  }, 30_000);

  // Relative, not an absolute millisecond ceiling: the claim that matters is that the delay lever —
  // and only the delay lever — moves the number, so compare the two runs against each other. Under
  // controlled time the clean run's entailment stage spends no clock at all and the delayed run
  // spends the delay once, because the cited-claim judges fan out in parallel.
  it("is inert when no delay is injected", async () => {
    const delayMs = 20;
    const clean = await underControlledTime(() =>
      runGroundedRetrievalLatencyEval({ injectedJudgeDelayMs: 0 }),
    );
    const delayed = await underControlledTime(() =>
      runGroundedRetrievalLatencyEval({ injectedJudgeDelayMs: delayMs }),
    );

    expect(clean.judgedClaims).toBe(FIXTURE_ANSWER_CLAIMS);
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
    const clean = await underControlledTime(() =>
      runGroundedRetrievalLatencyEval({ scenario: "bounded-follow-up" }),
    );
    const delayed = await underControlledTime(() =>
      runGroundedRetrievalLatencyEval({ scenario: "bounded-follow-up", injectedFollowUpDelayMs }),
    );

    expect(clean.followUp).toBeDefined();
    expect(delayed.followUp).toBeDefined();
    expect(delayed.followUp?.synthesisCalls).toBe(2);
    const cleanMs = clean.followUp?.synthesisMs ?? 0;
    const delayedMs = delayed.followUp?.synthesisMs ?? 0;
    expect(delayedMs - cleanMs).toBeGreaterThan(injectedFollowUpDelayMs / 2);
  });
});
