import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  CODING_WORKBENCH_UNPROTECTED_REASONS,
  type CodingWorkbenchUnprotectedReason,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";

/**
 * The person's answer to working without the Windows sandbox (ADR-0043 D21).
 *
 * Where Windows does not start Keiko's helper, a run or its project checks can only work with the
 * account's own rights. Nobody decides that but the person in front of Keiko: every path that would
 * start something unguarded asks here first, and without a yes nothing starts.
 *
 * The answer belongs to this process, for every window and task. It is never written to disk, so the
 * next start of Keiko asks again. A yes to runs covers their checks, a yes to checks covers no run.
 */

export const UNGUARDED_SUBJECTS = ["run", "check"] as const;
export type UnguardedSubject = (typeof UNGUARDED_SUBJECTS)[number];

export const UNGUARDED_DECISIONS = ["allow", "decline"] as const;
export type UnguardedDecision = (typeof UNGUARDED_DECISIONS)[number];

/** Why the helper is not there: what a start check found, as the closed words of the launch. */
export const UNGUARDED_OUTCOMES = [
  "missing",
  "policy-refused",
  "spawn-refused",
  "probe-failed",
  "probe-waiting",
  "probe-timeout",
  "probe-mismatch",
  "probe-silent-exit",
  "stopped-before-start",
] as const;
export type UnguardedOutcome = (typeof UNGUARDED_OUTCOMES)[number];

const UNGUARDED_CHOICE_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "process",
  owner: "keiko-server",
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["runtime-process-guard-unavailable"],
  releaseImpact: "patch",
} as const;

const UNGUARDED_CHOICE_ASKED_OPERATION = defineActivityLogOperation({
  ...UNGUARDED_CHOICE_OPERATION_BASE,
  op: "runtime.process-guard.choice-asked",
  emitter: "coding-runtime.unguardedRunChoice.asked",
  fields: {
    subject: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: UNGUARDED_SUBJECTS,
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: CODING_WORKBENCH_UNPROTECTED_REASONS,
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: UNGUARDED_OUTCOMES,
    },
  },
  proofIds: ["runtime.process-guard.choice-asked.line"],
});

const UNGUARDED_CHOICE_ANSWERED_OPERATION = defineActivityLogOperation({
  ...UNGUARDED_CHOICE_OPERATION_BASE,
  op: "runtime.process-guard.choice-answered",
  emitter: "coding-runtime.unguardedRunChoice.answered",
  fields: {
    subject: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: UNGUARDED_SUBJECTS,
    },
    decision: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: UNGUARDED_DECISIONS,
    },
  },
  proofIds: ["runtime.process-guard.choice-answered.line"],
});

/** Something would start without the sandbox and nobody has allowed that yet. */
export class UnguardedChoiceRequiredError extends Error {
  public constructor(public readonly reason: CodingWorkbenchUnprotectedReason) {
    super("unprotected-choice-required");
    this.name = "UnguardedChoiceRequiredError";
  }
}

/**
 * Asked before a start becomes a run: throws {@link UnguardedChoiceRequiredError} while the run
 * would need the person's yes. It settles when Windows starts the sandbox helper, when the person has
 * allowed working without it, and when no verdict was reached: the launch then checks the helper
 * itself and asks there. A check still going on is waited for.
 */
export type ConfirmRunProtection = (
  signal: AbortSignal | undefined,
  correlationId: string | undefined,
) => Promise<void>;

interface RunQuestion {
  readonly reason: CodingWorkbenchUnprotectedReason;
  /** The start that asked: the answer belongs into its timeline. */
  readonly correlationId: string | undefined;
}

interface CheckQuestion {
  readonly reason: CodingWorkbenchUnprotectedReason;
  readonly state: "open" | "declined";
}

let allowed: UnguardedSubject | undefined;
let runQuestion: RunQuestion | undefined;
let lastRunReason: CodingWorkbenchUnprotectedReason | undefined;
const checkQuestions = new Map<string, CheckQuestion>();
/** Runs whose launch met the question before they worked, with the task's run before each. */
const unworkedRuns = new Map<string, string>();

export function unguardedAllowed(subject: UnguardedSubject): boolean {
  return allowed === "run" || (subject === "check" && allowed === "check");
}

/** A start check without an answer in time is told apart from a program Windows refuses. */
export function unprotectedReasonOf(outcome: UnguardedOutcome): CodingWorkbenchUnprotectedReason {
  return outcome === "probe-waiting" || outcome === "probe-timeout" ? "unanswered" : "blocked";
}

function recordAsked(
  subject: UnguardedSubject,
  outcome: UnguardedOutcome,
  correlationId: string | undefined,
  activityLog: ServerLogSink | undefined,
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      UNGUARDED_CHOICE_ASKED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { subject, reason: unprotectedReasonOf(outcome), outcome },
    ),
  );
}

/** Lets a run go on without the sandbox only after the person allowed it; asks otherwise. */
export function requireUnguardedRunChoice(
  outcome: UnguardedOutcome,
  correlationId: string | undefined,
  activityLog?: ServerLogSink,
): void {
  if (unguardedAllowed("run")) return;
  const reason = unprotectedReasonOf(outcome);
  runQuestion = { reason, correlationId };
  lastRunReason = reason;
  recordAsked("run", outcome, correlationId, activityLog);
  throw new UnguardedChoiceRequiredError(reason);
}

/**
 * Windows started the helper: Keiko no longer asks. Scheduled wakes go on in the sandbox. A page that
 * still shows the question gets its yes refused, sends its start again and it runs in the sandbox.
 */
export function settleUnguardedRunQuestion(): void {
  runQuestion = undefined;
}

/**
 * A run that ended in the question never worked, so its task still stands where the run before it
 * left it. Every start makes its own orchestrator and wakes read another one: kept for all of them.
 */
export function noteUnworkedRun(runId: string, runBefore: string): void {
  unworkedRuns.set(runId, runBefore);
}

/** The latest run of a task that worked, given the task's latest run. */
export function latestWorkedRun(runId: string): string {
  return unworkedRuns.get(runId) ?? runId;
}

/** Why Keiko asks about runs; undefined before the first refusal and once the question ended. */
export function unguardedRunQuestion(): CodingWorkbenchUnprotectedReason | undefined {
  return runQuestion?.reason;
}

/** The reason a start was last refused with, also when another start has ended the question since. */
export function lastUnguardedRunReason(): CodingWorkbenchUnprotectedReason | undefined {
  return lastRunReason;
}

/** Opens the question about a run's project checks. A run that heard a no is not asked again. */
export function openUnguardedCheckQuestion(
  runId: string,
  outcome: UnguardedOutcome,
  activityLog?: ServerLogSink,
): boolean {
  if (checkQuestions.get(runId)?.state === "declined") return false;
  checkQuestions.set(runId, { reason: unprotectedReasonOf(outcome), state: "open" });
  recordAsked("check", outcome, runId, activityLog);
  return true;
}

/**
 * What the checks of this run may do; `undefined` while the person has not decided. A no given for
 * this run stands, also when another run hears a yes at the same time.
 */
export function unguardedCheckAnswer(runId: string | undefined): UnguardedDecision | undefined {
  if (runId !== undefined && checkQuestions.get(runId)?.state === "declined") return "decline";
  return unguardedAllowed("check") ? "allow" : undefined;
}

/** The wait ended. An answer stays, an open question goes. */
export function closeUnguardedCheckQuestion(runId: string): void {
  if (checkQuestions.get(runId)?.state === "open") checkQuestions.delete(runId);
}

/** Why the checks of this run wait for the person, while they do. */
export function openUnguardedCheckReason(
  runId: string,
): CodingWorkbenchUnprotectedReason | undefined {
  const question = checkQuestions.get(runId);
  return question?.state === "open" && !unguardedAllowed("check") ? question.reason : undefined;
}

export type UnguardedAnswer =
  | { readonly subject: "run"; readonly decision: UnguardedDecision }
  | { readonly subject: "check"; readonly decision: UnguardedDecision; readonly runId: string };

function questionStands(answer: UnguardedAnswer): boolean {
  return answer.subject === "run"
    ? runQuestion !== undefined && !unguardedAllowed("run")
    : checkQuestions.get(answer.runId)?.state === "open";
}

function applyAnswer(answer: UnguardedAnswer): void {
  if (answer.decision === "allow") {
    if (allowed !== "run") allowed = answer.subject;
    return;
  }
  if (answer.subject === "check") {
    const question = checkQuestions.get(answer.runId);
    if (question !== undefined)
      checkQuestions.set(answer.runId, { reason: question.reason, state: "declined" });
  }
}

/**
 * Takes the person's answer. An answer to a question this process does not ask counts for nothing: a
 * page left open over a restart allows nothing nobody has read, and a no that comes after another
 * window's yes is told so instead of being taken as if it held.
 */
export function answerUnguardedChoice(
  answer: UnguardedAnswer,
  activityLog?: ServerLogSink,
): boolean {
  if (!questionStands(answer)) return false;
  applyAnswer(answer);
  const correlationId = answer.subject === "check" ? answer.runId : runQuestion?.correlationId;
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      UNGUARDED_CHOICE_ANSWERED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { subject: answer.subject, decision: answer.decision },
    ),
  );
  return true;
}

/** A new start of Keiko, for tests. */
export function resetUnguardedChoice(): void {
  allowed = undefined;
  runQuestion = undefined;
  lastRunReason = undefined;
  checkQuestions.clear();
  unworkedRuns.clear();
}
