import { afterEach, expect, it } from "vitest";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { fitGroundedHistory, type GroundedHistoryPlan } from "./grounded-history-fit.js";

afterEach(() => {
  resetServerLogger();
});

function planFor(answerContext: string): GroundedHistoryPlan {
  const initial = {
    assistantReferents: [],
    continuityReferentSource: "none",
    answerContext: "",
    retrievalContent: "private retrieval",
    compaction: undefined,
  } as const;
  return {
    correlationId: "corr-history-fit",
    initial,
    selected: initial,
    overhead: () => 0,
    assemble: () => ({ ...initial, answerContext }),
    question: (history) => history,
  };
}

function prompt(content: string): { messages: { role: "user"; content: string }[] } {
  return { messages: [{ role: "user", content }] };
}

it.each([
  { history: "", limit: 2048, overhead: 0, inputBudget: 2048, attempts: 1, over: 0 },
  { history: "private history", limit: 2048, overhead: 0, inputBudget: 2048, attempts: 3, over: 1 },
  { history: "private history", limit: 0, overhead: 0, inputBudget: 0, attempts: 0, over: 0 },
  { history: "private history", limit: 128, overhead: 129, inputBudget: 0, attempts: 0, over: 0 },
])(
  "records the baseline fallback after $attempts attempts with budget $limit and overhead $overhead",
  ({ history, limit, overhead, inputBudget, attempts, over }) => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const plan = { ...planFor(history), overhead: (): number => overhead };
    const baseline = prompt("private question");
    expect(
      fitGroundedHistory(
        plan,
        { effectiveInputBudget: limit, byteOverage: () => 1 },
        baseline,
        prompt,
      ),
    ).toBe(baseline);
    expect(plan.selected).toBe(plan.initial);
    const events = sink.events.filter((event) => event.op === "chat.continuity.degraded");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId: "corr-history-fit",
      extra: {
        attempts,
        inputBudget,
        over,
        reason: history === "" ? "empty" : "budget-exceeded",
      },
    });
    const line = formatActivityLogProofLine(events[0] ?? {});
    expectActivityLogProof("chat.continuity.degraded.line", line);
    expect(analyzeLogText(line).sufficiency.status).toBe("complete");
    expect(JSON.stringify(sink.events)).not.toContain("private");
  },
);

it("selects the expanded history without reporting a fallback", () => {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  const plan = planFor("expanded");
  const baseline = prompt("question");
  const window = { effectiveInputBudget: 2048 };
  expect(fitGroundedHistory(plan, window, baseline, prompt)).toEqual(prompt("expanded"));
  expect(plan.selected.answerContext).toBe("expanded");
  expect(fitGroundedHistory({ ...plan, initial: plan.selected }, window, baseline, prompt)).toBe(
    baseline,
  );
  expect(fitGroundedHistory(undefined, window, baseline, prompt)).toBe(baseline);
  expect(fitGroundedHistory(plan, undefined, baseline, prompt)).toBe(baseline);
  expect(sink.events).toHaveLength(0);
});
