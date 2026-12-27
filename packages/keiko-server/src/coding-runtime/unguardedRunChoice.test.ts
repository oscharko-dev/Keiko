import { beforeEach, describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  answerUnguardedChoice,
  closeUnguardedCheckQuestion,
  openUnguardedCheckQuestion,
  openUnguardedCheckReason,
  requireUnguardedRunChoice,
  resetUnguardedChoice,
  settleUnguardedRunQuestion,
  unguardedAllowed,
  unguardedCheckAnswer,
  unguardedRunQuestion,
  unguardedRunRefusals,
  unguardedStartReason,
  UnguardedChoiceRequiredError,
  type UnguardedOutcome,
} from "./unguardedRunChoice.js";

const log = createBufferedServerLogSink();

function ask(outcome: UnguardedOutcome = "spawn-refused", start = "corr-choice"): void {
  expect(() => {
    requireUnguardedRunChoice(outcome, start, log);
  }).toThrow(UnguardedChoiceRequiredError);
}

function lines(op: string): string[] {
  return log.events.filter((event) => event.op === op).map(formatActivityLogProofLine);
}

/** The starts and runs whose timeline shows this end of the question, in order. */
function ended(decision: string): (string | undefined)[] {
  return log.events
    .filter(
      (event) =>
        event.op === "runtime.process-guard.choice-answered" && event.extra?.decision === decision,
    )
    .map((event) => event.correlationId);
}

describe("the answer to working without the Windows sandbox (ADR-0043 D21)", () => {
  beforeEach(() => {
    resetUnguardedChoice();
    log.events.length = 0;
  });

  it("allows nothing until a person was asked and said yes", () => {
    expect(unguardedAllowed("run")).toBe(false);
    expect(answerUnguardedChoice({ subject: "run", decision: "allow" }, log)).toBe(false);
    expect(unguardedAllowed("run")).toBe(false);
    ask();
    expect(answerUnguardedChoice({ subject: "run", decision: "allow" }, log)).toBe(true);
    expect(unguardedAllowed("run")).toBe(true);
    expect(() => {
      requireUnguardedRunChoice("spawn-refused", "corr", log);
    }).not.toThrow();
  });

  it("asks again after a no and after Keiko was started again", () => {
    ask();
    answerUnguardedChoice({ subject: "run", decision: "decline" }, log);
    ask();
    answerUnguardedChoice({ subject: "run", decision: "allow" }, log);
    resetUnguardedChoice();
    ask();
  });

  it.each([
    ["probe-waiting", "unanswered"],
    ["probe-timeout", "unanswered"],
    ["missing", "blocked"],
    ["policy-refused", "blocked"],
    ["probe-mismatch", "blocked"],
  ] as const)("tells a check without an answer from a refused program (%s)", (outcome, reason) => {
    ask(outcome);
    expect(unguardedRunQuestion()).toBe(reason);
  });

  it("lets a yes to runs cover their checks, never the other way round", () => {
    openUnguardedCheckQuestion("run-1", "spawn-refused", log);
    answerUnguardedChoice({ subject: "check", decision: "allow", runId: "run-1" }, log);
    expect(unguardedAllowed("check")).toBe(true);
    expect(unguardedAllowed("run")).toBe(false);
    ask();
    answerUnguardedChoice({ subject: "run", decision: "allow" }, log);
    expect(unguardedAllowed("check")).toBe(true);
    openUnguardedCheckQuestion("run-2", "spawn-refused", log);
    answerUnguardedChoice({ subject: "check", decision: "allow", runId: "run-2" }, log);
    expect(unguardedAllowed("run")).toBe(true);
  });

  it("keeps a no to checks for that run and shows the question only while it is open", () => {
    expect(openUnguardedCheckQuestion("run-00000001", "probe-waiting", log)).toBe(true);
    expect(openUnguardedCheckReason("run-00000001")).toBe("unanswered");
    expect(log.events).toMatchObject([
      {
        op: "runtime.process-guard.choice-asked",
        correlationId: "run-00000001",
        extra: { subject: "check", reason: "unanswered", outcome: "probe-waiting" },
      },
    ]);
    expect(unguardedCheckAnswer("run-00000001")).toBeUndefined();
    answerUnguardedChoice({ subject: "check", decision: "decline", runId: "run-00000001" }, log);
    expect(unguardedCheckAnswer("run-00000001")).toBe("decline");
    expect(openUnguardedCheckReason("run-00000001")).toBeUndefined();
    closeUnguardedCheckQuestion("run-00000001");
    expect(openUnguardedCheckQuestion("run-00000001", "spawn-refused", log)).toBe(false);
    // Another run asks for itself, and one answer reaches every run that waits.
    expect(openUnguardedCheckQuestion("run-2", "spawn-refused", log)).toBe(true);
    expect(openUnguardedCheckQuestion("run-3", "spawn-refused", log)).toBe(true);
    answerUnguardedChoice({ subject: "check", decision: "allow", runId: "run-2" }, log);
    expect(unguardedCheckAnswer("run-3")).toBe("allow");
    expect(openUnguardedCheckReason("run-3")).toBeUndefined();
  });

  it("takes no answer to a check question that ended or belongs to another run", () => {
    openUnguardedCheckQuestion("run-1", "spawn-refused", log);
    const answer = { subject: "check", decision: "allow" } as const;
    expect(answerUnguardedChoice({ ...answer, runId: "run-9" }, log)).toBe(false);
    closeUnguardedCheckQuestion("run-1");
    expect(answerUnguardedChoice({ ...answer, runId: "run-1" }, log)).toBe(false);
    expect(unguardedAllowed("check")).toBe(false);
  });

  it("tells a no that came after another window's yes that it changed nothing", () => {
    ask();
    expect(answerUnguardedChoice({ subject: "run", decision: "allow" }, log)).toBe(true);
    expect(answerUnguardedChoice({ subject: "run", decision: "decline" }, log)).toBe(false);
    expect(unguardedAllowed("run")).toBe(true);
    expect(lines("runtime.process-guard.choice-answered")).toHaveLength(1);
  });

  it("keeps a no to one run's checks beside another run's yes, in either order", () => {
    openUnguardedCheckQuestion("run-1", "spawn-refused", log);
    openUnguardedCheckQuestion("run-2", "spawn-refused", log);
    openUnguardedCheckQuestion("run-3", "spawn-refused", log);
    const no = { subject: "check", decision: "decline" } as const;
    expect(answerUnguardedChoice({ ...no, runId: "run-1" }, log)).toBe(true);
    answerUnguardedChoice({ subject: "check", decision: "allow", runId: "run-2" }, log);
    expect(answerUnguardedChoice({ ...no, runId: "run-3" }, log)).toBe(true);
    expect(["run-1", "run-2", "run-3"].map(unguardedCheckAnswer)).toEqual([
      "decline",
      "allow",
      "decline",
    ]);
    // A no that was taken cannot be turned into a yes by answering the same question again.
    const again = { subject: "check", decision: "allow", runId: "run-1" } as const;
    expect(answerUnguardedChoice(again, log)).toBe(false);
    expect(unguardedCheckAnswer("run-1")).toBe("decline");
    // Checks without a run of their own follow the process-wide answer.
    expect(unguardedCheckAnswer(undefined)).toBe("allow");
  });

  it("takes a no to a run's checks after another window's yes to the same question", () => {
    openUnguardedCheckQuestion("run-checks-1", "spawn-refused", log);
    const answer = { subject: "check", runId: "run-checks-1" } as const;
    expect(answerUnguardedChoice({ ...answer, decision: "allow" }, log)).toBe(true);
    expect(unguardedCheckAnswer("run-checks-1")).toBe("allow");
    // An answered question takes no second yes, and the no counts for what has not started.
    expect(answerUnguardedChoice({ ...answer, decision: "allow" }, log)).toBe(false);
    expect(answerUnguardedChoice({ ...answer, decision: "decline" }, log)).toBe(true);
    expect(unguardedCheckAnswer("run-checks-1")).toBe("decline");
    expect(unguardedCheckAnswer("run-checks-2")).toBe("allow");
    expect([ended("allow"), ended("decline")]).toEqual([["run-checks-1"], ["run-checks-1"]]);
  });

  it("takes a no to a run's checks after its wait ended on another run's yes", () => {
    openUnguardedCheckQuestion("run-checks-1", "spawn-refused", log);
    openUnguardedCheckQuestion("run-checks-2", "spawn-refused", log);
    const yes = { subject: "check", decision: "allow", runId: "run-checks-2" } as const;
    const no = { subject: "check", decision: "decline", runId: "run-checks-1" } as const;
    expect(answerUnguardedChoice(yes, log)).toBe(true);
    // This run's own question is still open: only the end of its wait closes it, and then a yes to
    // it counts for nothing.
    closeUnguardedCheckQuestion("run-checks-1");
    expect(answerUnguardedChoice({ ...no, decision: "allow" }, log)).toBe(false);
    expect(answerUnguardedChoice(no, log)).toBe(true);
    expect(unguardedCheckAnswer("run-checks-1")).toBe("decline");
    expect([ended("allow"), ended("decline")]).toEqual([["run-checks-2"], ["run-checks-1"]]);
  });

  it("shows the answer in the timeline of every start that asked, once", () => {
    ask("spawn-refused", "start-corr-a");
    ask("spawn-refused", "scheduled-wake-b");
    answerUnguardedChoice({ subject: "run", decision: "decline" }, log);
    expect(ended("decline")).toEqual(["start-corr-a", "scheduled-wake-b"]);
    // Those two are over: the yes to the next start is not theirs.
    ask("spawn-refused", "start-corr-c");
    answerUnguardedChoice({ subject: "run", decision: "allow" }, log);
    expect(ended("allow")).toEqual(["start-corr-c"]);
  });

  // Two windows show the question: the answer of the second is not the end of a start that is over.
  it.each(["allow", "decline"] as const)(
    "logs a later %s, which no start waits for, under its own request",
    (decision) => {
      ask("spawn-refused", "start-corr-a");
      ask("spawn-refused", "start-corr-b");
      answerUnguardedChoice({ subject: "run", decision: "decline" }, log, "answer-corr-1");
      expect(ended("decline")).toEqual(["start-corr-a", "start-corr-b"]);
      log.events.length = 0;
      expect(answerUnguardedChoice({ subject: "run", decision }, log, "answer-corr-2")).toBe(true);
      expect(ended(decision)).toEqual(["answer-corr-2"]);
      expect(unguardedAllowed("run")).toBe(decision === "allow");
    },
  );

  it("keeps the newest starts when very many ask before anybody answers", () => {
    for (let start = 1; start <= 33; start += 1)
      ask("spawn-refused", `start-corr-${String(start)}`);
    // The one that is let go gets its end at once, and no second one with the answer.
    expect(ended("superseded")).toEqual(["start-corr-1"]);
    answerUnguardedChoice({ subject: "run", decision: "allow" }, log);
    const answered = ended("allow");
    expect(answered).toHaveLength(32);
    expect(answered).not.toContain("start-corr-1");
    expect(answered).toContain("start-corr-33");
  });

  it("writes no second end for an answered start that newer ones replace", () => {
    ask("spawn-refused", "start-corr-0");
    answerUnguardedChoice({ subject: "run", decision: "decline" }, log);
    for (let start = 1; start <= 32; start += 1)
      ask("spawn-refused", `start-corr-${String(start)}`);
    expect(ended("superseded")).toEqual([]);
  });

  it("logs a question that ends without an answer, and none that was declined", () => {
    settleUnguardedRunQuestion(undefined, log);
    ask("spawn-refused", "start-corr-a");
    settleUnguardedRunQuestion(undefined, log);
    expect(unguardedRunQuestion()).toBeUndefined();
    ask("spawn-refused", "start-corr-b");
    answerUnguardedChoice({ subject: "run", decision: "decline" }, log);
    settleUnguardedRunQuestion(undefined, log);
    expect(ended("withdrawn")).toEqual(["start-corr-a"]);
  });

  it("keeps a question that is newer than the check that would end it", () => {
    const before = unguardedRunRefusals();
    ask();
    settleUnguardedRunQuestion(before, log);
    expect(unguardedRunQuestion()).toBe("blocked");
    settleUnguardedRunQuestion(unguardedRunRefusals(), log);
    expect(unguardedRunQuestion()).toBeUndefined();
  });

  it("names the reason of each refused start, not the latest one", () => {
    ask("probe-waiting", "start-corr-a");
    ask("spawn-refused", "start-corr-b");
    settleUnguardedRunQuestion(undefined, log);
    expect(["start-corr-a", "start-corr-b", "start-corr-c"].map(unguardedStartReason)).toEqual([
      "unanswered",
      "blocked",
      undefined,
    ]);
  });

  it("writes one line per question and answer, without content", () => {
    ask("probe-waiting");
    answerUnguardedChoice({ subject: "run", decision: "decline" }, log);
    const asked = lines("runtime.process-guard.choice-asked");
    const answered = lines("runtime.process-guard.choice-answered");
    expect(asked).toHaveLength(1);
    expect(answered).toHaveLength(1);
    expect(
      expectActivityLogProof("runtime.process-guard.choice-asked.line", asked[0] ?? ""),
    ).toMatchObject({
      subject: "run",
      reason: "unanswered",
      outcome: "probe-waiting",
      correlationId: "corr-choice",
    });
    expect(
      expectActivityLogProof("runtime.process-guard.choice-answered.line", answered[0] ?? ""),
    ).toMatchObject({ subject: "run", decision: "decline", correlationId: "corr-choice" });
  });
});
