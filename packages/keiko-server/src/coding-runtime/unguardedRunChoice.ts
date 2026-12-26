import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  CODING_WORKBENCH_UNPROTECTED_REASONS,
  type CodingWorkbenchUnprotectedReason,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { correlationIdOrUnknown, UNKNOWN_CORRELATION_ID } from "../correlation.js";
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

/**
 * How a question ended for a start. `withdrawn`: Windows started the helper before the person
 * answered. `superseded`: so many newer starts wait that Keiko no longer keeps this one.
 */
const UNGUARDED_ENDINGS = ["allow", "decline", "withdrawn", "superseded"] as const;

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
      values: UNGUARDED_ENDINGS,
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
 * itself. A helper that started at the last check is not checked again; without such an answer the
 * check from the opening of the Workbench is waited for while it goes on. A block since then is found
 * by the launch: it asks when Windows refuses the helper, and fails when the helper starts without
 * proving itself. The next start then checks and asks.
 */
export type ConfirmRunProtection = (
  signal: AbortSignal | undefined,
  correlationId: string | undefined,
) => Promise<void>;

/** A start that was refused with the question. */
interface RefusedStart {
  readonly reason: CodingWorkbenchUnprotectedReason;
  /** Its timeline still lacks the end of the question. */
  readonly waits: boolean;
}

interface CheckQuestion {
  readonly reason: CodingWorkbenchUnprotectedReason;
  /** `closed`: nobody waits for the answer any more, also because another window said yes. */
  readonly state: "open" | "closed" | "declined";
  /** A check of this run started without the sandbox. A later no does not stop that one. */
  readonly begun?: true;
}

// The starts whose reason and timeline are kept; the oldest one goes first.
const MAX_REFUSED_STARTS = 32;

let allowed: UnguardedSubject | undefined;
// Why Keiko asks about runs. A no keeps it: the starts that come after can still hear a yes.
let runQuestion: CodingWorkbenchUnprotectedReason | undefined;
let runRefusals = 0;
const refusedStarts = new Map<string, RefusedStart>();
const checkQuestions = new Map<string, CheckQuestion>();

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

function recordEnded(
  subject: UnguardedSubject,
  decision: (typeof UNGUARDED_ENDINGS)[number],
  correlationId: string | undefined,
  activityLog: ServerLogSink | undefined,
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      UNGUARDED_CHOICE_ANSWERED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { subject, decision },
    ),
  );
}

// The first answer ends the question for every start that waits, so each of their timelines shows it
// once and a later answer is not theirs. Tells how many starts it reached.
function recordRunQuestionEnded(
  decision: (typeof UNGUARDED_ENDINGS)[number],
  activityLog: ServerLogSink | undefined,
): number {
  const waiting = [...refusedStarts].filter(([, { waits }]) => waits);
  for (const [correlationId, { reason }] of waiting) {
    recordEnded("run", decision, correlationId, activityLog);
    refusedStarts.set(correlationId, { reason, waits: false });
  }
  return waiting.length;
}

function noteRefusedStart(
  correlationId: string | undefined,
  reason: CodingWorkbenchUnprotectedReason,
  activityLog: ServerLogSink | undefined,
): void {
  const id = correlationId ?? UNKNOWN_CORRELATION_ID;
  refusedStarts.delete(id);
  refusedStarts.set(id, { reason, waits: true });
  const [oldest] = refusedStarts;
  if (refusedStarts.size <= MAX_REFUSED_STARTS || oldest === undefined) return;
  const [oldestId, { waits }] = oldest;
  refusedStarts.delete(oldestId);
  if (waits) recordEnded("run", "superseded", oldestId, activityLog);
}

/** Lets a run go on without the sandbox only after the person allowed it; asks otherwise. */
export function requireUnguardedRunChoice(
  outcome: UnguardedOutcome,
  correlationId: string | undefined,
  activityLog?: ServerLogSink,
): void {
  if (unguardedAllowed("run")) return;
  const reason = unprotectedReasonOf(outcome);
  noteRefusedStart(correlationId, reason, activityLog);
  runQuestion = reason;
  runRefusals += 1;
  recordAsked("run", outcome, correlationId, activityLog);
  throw new UnguardedChoiceRequiredError(reason);
}

/**
 * Windows started the helper: Keiko no longer asks. Scheduled wakes go on in the sandbox. A page that
 * still shows the question gets its yes refused, sends its start again and it runs in the sandbox.
 * A question asked since `refusalsBefore` was read stands: that launch is newer than the check.
 */
export function settleUnguardedRunQuestion(
  refusalsBefore: number = runRefusals,
  activityLog?: ServerLogSink,
): void {
  if (runQuestion === undefined || runRefusals !== refusalsBefore) return;
  recordRunQuestionEnded("withdrawn", activityLog);
  runQuestion = undefined;
}

/** How often a start was refused with the question, to tell a later refusal from an earlier one. */
export function unguardedRunRefusals(): number {
  return runRefusals;
}

/** Why Keiko asks about runs; undefined before the first refusal and once the question ended. */
export function unguardedRunQuestion(): CodingWorkbenchUnprotectedReason | undefined {
  return runQuestion;
}

/**
 * The reason this start was refused with, whatever other starts have met since. A start whose launch
 * asked is known by its run id, any other one by the correlation id of its request.
 */
export function unguardedStartReason(
  correlationId: string | undefined,
): CodingWorkbenchUnprotectedReason | undefined {
  return refusedStarts.get(correlationId ?? UNKNOWN_CORRELATION_ID)?.reason;
}

/** A check of this run starts without the sandbox now. */
export function noteUnguardedCheckBegun(runId: string | undefined): void {
  const question = runId === undefined ? undefined : checkQuestions.get(runId);
  if (runId !== undefined && question !== undefined)
    checkQuestions.set(runId, { ...question, begun: true });
}

/** Whether a check of this run had started without the sandbox when the person answered. */
export function unguardedCheckBegun(runId: string): boolean {
  return checkQuestions.get(runId)?.begun === true;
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

/** The wait ended. An answer stays, an open question closes. */
export function closeUnguardedCheckQuestion(runId: string): void {
  const question = checkQuestions.get(runId);
  if (question?.state === "open") checkQuestions.set(runId, { ...question, state: "closed" });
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

// A no to a run's checks is taken as long as that run was asked, also after another window's yes: it
// holds for every check of the run that has not started. A yes needs a question that is still open.
function questionStands(answer: UnguardedAnswer): boolean {
  if (answer.subject === "run") return runQuestion !== undefined && !unguardedAllowed("run");
  const state = checkQuestions.get(answer.runId)?.state;
  return state === "open" || (state === "closed" && answer.decision === "decline");
}

function applyAnswer(answer: UnguardedAnswer): void {
  if (answer.decision === "allow") {
    if (allowed !== "run") allowed = answer.subject;
    if (answer.subject === "check") closeUnguardedCheckQuestion(answer.runId);
    return;
  }
  if (answer.subject === "check") {
    const question = checkQuestions.get(answer.runId);
    if (question !== undefined)
      checkQuestions.set(answer.runId, { ...question, state: "declined" });
  }
}

/**
 * Takes the person's answer. An answer to a question this process does not ask counts for nothing: a
 * page left open over a restart allows nothing nobody has read, and a no to a start that comes after
 * another window's yes is told so: it ends that start alone, never the yes. An answer that no start
 * waits for any more, given after another window's no, is logged under `correlationId`, the request
 * that brought it.
 */
export function answerUnguardedChoice(
  answer: UnguardedAnswer,
  activityLog?: ServerLogSink,
  correlationId?: string,
): boolean {
  if (!questionStands(answer)) return false;
  applyAnswer(answer);
  if (answer.subject === "check") recordEnded("check", answer.decision, answer.runId, activityLog);
  else if (recordRunQuestionEnded(answer.decision, activityLog) === 0)
    recordEnded("run", answer.decision, correlationId, activityLog);
  return true;
}

/** A new start of Keiko, for tests. */
export function resetUnguardedChoice(): void {
  allowed = undefined;
  runQuestion = undefined;
  runRefusals = 0;
  refusedStarts.clear();
  checkQuestions.clear();
}
