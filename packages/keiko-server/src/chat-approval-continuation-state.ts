import {
  CHAT_REVIEW_AUTHORITY_LOST,
  CHAT_REVIEW_LEASE_EXPIRED,
} from "./chat-tool-turn-deadline.js";
import type { ChatMessage, UiStore } from "./store/index.js";
import type { AppSession } from "./coding-app-session/sessionRegistry.js";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { processServerLogSink } from "./process-log-sink.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";

const CONTINUATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.approval-continuation.state",
  category: "security",
  owner: "keiko-server",
  emitter: "chat-approval-continuation-state.writeContinuationState",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "registered",
        "detached",
        "resumed",
        "cancelled",
        "expired",
        "authority-lost",
        "released",
        "stop-matched",
        "stop-unmatched",
      ],
    },
    turnDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    sessionDigest: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    activeCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-approval-continuation"],
  proofIds: ["chat.approval-continuation.state.line"],
  releaseImpact: "patch",
});
type Phase =
  "registered" | "detached" | "resumed" | "cancelled" | "expired" | "authority-lost" | "released";
type StopPhase = "stop-matched" | "stop-unmatched";
export interface ReviewDecider {
  readonly live: () => boolean;
  readonly release: () => void;
}
export interface Continuation {
  observedApprovalIds?: Set<string>;
  expiresAt?: number;
  informationDeadline?: DOMException;
  readonly message: ChatMessage;
  readonly controller: AbortController;
  readonly sessionId: string;
  /** Other sessions that took this review over after its connection closed. */
  resumedBy?: Set<string>;
  /** Sessions other than the starting one that decided; each must stay live until the turn ends. */
  deciders?: Map<string, ReviewDecider>;
  readonly live: () => boolean;
  readonly correlationId: string;
}
export const continuations = new WeakMap<UiStore, Map<string, Continuation>>();

export function recordContinuation(entry: Continuation, phase: Phase): void {
  writeContinuationState(
    entry.correlationId,
    phase,
    entry.message.canonicalTurnRef,
    phase === "released" || entry.controller.signal.aborted ? 0 : 1,
  );
}
/**
 * A Stop request is recorded under its own correlation with the requested turn digest, so a Stop
 * that matched nothing is reconstructable and a matched one joins the turn's `cancelled` line.
 */
export function recordStopRequest(
  correlationId: string,
  turnDigest: string,
  matched: boolean,
  sessionId?: string,
): void {
  writeContinuationState(
    correlationId,
    matched ? "stop-matched" : "stop-unmatched",
    turnDigest,
    0,
    sessionId === undefined ? undefined : sha256Hex(sessionId),
  );
}
function writeContinuationState(
  correlationId: string,
  phase: Phase | StopPhase,
  turnDigest: string | undefined,
  activeCount: number,
  sessionDigest?: string,
): void {
  try {
    if (turnDigest === undefined) throw new TypeError("Missing admitted Chat turn identity");
    processServerLogSink().write(
      activityLogEvent(
        CONTINUATION,
        { correlationId },
        {
          phase,
          turnDigest,
          activeCount,
          ...(sessionDigest === undefined ? {} : { sessionDigest }),
          completeness: "complete",
          loss: "none",
        },
      ),
    );
  } catch (error) {
    emitServerDiagnostic(undefined, continuationDiagnostic(correlationId, error));
  }
}
function continuationDiagnostic(
  correlationId: string,
  error: unknown,
): ReturnType<typeof serverDiagnosticFromError> {
  return serverDiagnosticFromError({
    correlationId,
    operation: "chat.approval-continuation.state",
    source: "chat-approval-continuation",
    error,
    redact: () => "server-operation-failed",
  });
}
export function entriesFor(store: UiStore): Map<string, Continuation> {
  const entries = continuations.get(store) ?? new Map<string, Continuation>();
  continuations.set(store, entries);
  return entries;
}

/** No lease preserves the existing request-owned authority path. */
export function chatApprovalContinuationIsLive(store: UiStore, messageId: string): boolean {
  const message = store.findMessageById(messageId);
  const entry =
    message?.canonicalTurnRef === undefined
      ? undefined
      : continuations.get(store)?.get(message.canonicalTurnRef);
  return entry === undefined || (entry.message.id === messageId && validateEntry(entry));
}
function sessionsLive(entry: Continuation): boolean {
  return entry.live() && [...(entry.deciders?.values() ?? [])].every((other) => other.live());
}
function validateEntry(entry: Continuation): boolean {
  if (entry.expiresAt === undefined || Date.now() < entry.expiresAt) return validateSessions(entry);
  expireContinuation(entry);
  return false;
}

// The timer may win the race with the session watchdog. Revocation still ends the review.
export function expireContinuation(entry: Continuation): void {
  if (!validateSessions(entry)) return;
  entry.controller.abort(entry.informationDeadline ?? CHAT_REVIEW_LEASE_EXPIRED);
  recordContinuation(entry, "expired");
}

function validateSessions(entry: Continuation): boolean {
  if (entry.controller.signal.aborted) return false;
  try {
    if (sessionsLive(entry)) return true;
  } catch (error) {
    emitServerDiagnostic(undefined, continuationDiagnostic(entry.correlationId, error));
  }
  entry.controller.abort(CHAT_REVIEW_AUTHORITY_LOST);
  recordContinuation(entry, "authority-lost");
  return false;
}
type ReviewCaller = Pick<AppSession, "sessionId">;

/**
 * Who may see, decide or stop a retained review: the app session that started the turn and, once
 * the turn's connection has closed (`expiresAt` is set when the worker detaches), another paired
 * session - the person who came back. Every paired session belongs to the one local person, however
 * it was issued. While that connection is open no other session may steer the turn. The starting
 * session still has to be live (`validateEntry`): its sign-out or revocation ends the review.
 */
export function admitsChatReviewCaller(entry: Continuation, caller: ReviewCaller): boolean {
  return caller.sessionId === entry.sessionId || entry.expiresAt !== undefined;
}
export function recordResumedReview(entry: Continuation, caller: ReviewCaller): void {
  if (caller.sessionId === entry.sessionId || entry.resumedBy?.has(caller.sessionId) === true)
    return;
  entry.resumedBy ??= new Set<string>();
  entry.resumedBy.add(caller.sessionId);
  writeContinuationState(
    entry.correlationId,
    "resumed",
    entry.message.canonicalTurnRef,
    1,
    sha256Hex(caller.sessionId),
  );
}

/**
 * A session that took a review over and decided it is held to the same rule as the starting one:
 * its sign-out or revocation stops the effect.
 */
export function bindChatReviewDecider(
  store: UiStore,
  approvalId: string,
  sessionId: string,
  bind: (signal: AbortSignal) => ReviewDecider,
): void {
  for (const entry of continuations.get(store)?.values() ?? []) {
    if (entry.sessionId === sessionId || !hasSavedApproval(store, entry, approvalId)) continue;
    entry.deciders ??= new Map<string, ReviewDecider>();
    if (!entry.deciders.has(sessionId))
      entry.deciders.set(sessionId, bind(entry.controller.signal));
  }
}

/** A retained review belongs to a live app session and its exact saved approval. */
export function chatApprovalDecisionIsLive(
  store: UiStore,
  approvalId: string,
  currentSession: () => ReviewCaller | undefined,
  observe = false,
): boolean {
  for (const entry of continuations.get(store)?.values() ?? []) {
    if (hasSavedApproval(store, entry, approvalId))
      return admitReview(entry, approvalId, currentSession, observe);
  }
  return true;
}
function admitReview(
  entry: Continuation,
  approvalId: string,
  currentSession: () => ReviewCaller | undefined,
  observe: boolean,
): boolean {
  const live = validateEntry(entry);
  const caller = currentSession();
  if (!live || caller === undefined || !admitsChatReviewCaller(entry, caller)) return false;
  recordResumedReview(entry, caller);
  if (observe) {
    entry.observedApprovalIds ??= new Set<string>();
    entry.observedApprovalIds.add(approvalId);
  }
  return true;
}
function hasSavedApproval(store: UiStore, entry: Continuation, approvalId: string): boolean {
  const exchanges = store.findMessageById(entry.message.id)?.toolTranscript?.exchanges ?? [];
  return exchanges.some((exchange) => exchange.approval?.approvalId === approvalId);
}
export function validateChatApprovalContinuation(store: UiStore, message: ChatMessage): void {
  const entry =
    message.canonicalTurnRef === undefined
      ? undefined
      : continuations.get(store)?.get(message.canonicalTurnRef);
  if (entry !== undefined) validateEntry(entry);
}
