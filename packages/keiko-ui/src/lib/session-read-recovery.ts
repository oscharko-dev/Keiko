// One shared recovery of a lost app session for every read of this window (ADR-0141 D5). See
// `session-read-gate.ts` for why it exists.
//
//   - The first refused read starts the repair; every other refused or new read waits for it. The
//     server acknowledges a repair whether or not a session is left (ADR-0141 D5), so unless the
//     repair confirmed the session, that first read, sent once more, shows whether it is live. A
//     refusal comes at once: a first read still unanswered after a moment is slow, not refused, and
//     never holds the others. A first read that failed on its own (its caller left) proved nothing,
//     so the next waiting read takes its place.
//   - Live: each refused read is sent once more, each waiting read for the first time.
//   - Not live: the refusal answers further reads without a request. The next attempt is due
//     after a growing pause, when the person acts in the window ("Try again") or returns to it (they
//     may have signed in from another tab), or at once when this window receives a session.

import { CLIENT_WITHHELD_READS_MAX } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  appSessionBootSettled,
  appSessionAnnouncedAt,
  appSessionChangedAt,
  waitForSharedSessionWork,
} from "./app-session-state";
import { CORRELATION_HEADER, newClientCorrelationId } from "./bff-correlation";
import {
  reportClientDiagnostic,
  type ClientDiagnosticSessionRepairReport,
} from "./client-diagnostics";
import {
  notifyCodingAppSessionActive,
  repairLocalCodingAppSessionWithEvidence,
} from "./coding-app-session-client";
import { bffRequestErrorKind } from "./http";
import type { SendRead } from "./session-read-gate";
import type { ApiError } from "./api-shared-primitives";

export const SESSION_RETRY_INITIAL_MS = 5_000;
export const SESSION_RETRY_MAX_MS = 60_000;
/** The ingress refuses a missing session before any route runs. */
export const SESSION_PROBE_MAX_MS = 2_000;

/** The server's own refusal, kept to answer the reads it stands for. */
interface Refusal {
  readonly body: string;
  readonly correlationId: string;
}

interface EndedSession {
  readonly refusal: Refusal;
  readonly repairCorrelationId: string;
  readonly refusedAt: number;
  readonly retryDelayMs: number;
  retryAt: number;
}

export interface RefusedRead {
  readonly response: Response;
  readonly send: SendRead;
  readonly signal: AbortSignal | undefined;
  readonly sentAt: number;
}

/** What one attempt found; the read that started it receives its own second answer. */
interface Settlement {
  readonly live: boolean;
  readonly answer?: Promise<Response>;
}

/** The attempt under way, with the refusal that a read taking it over would start from. */
interface Attempt {
  readonly refusal: Refusal;
  readonly settled: Promise<Settlement>;
}

let ended: EndedSession | undefined;
let settling: Attempt | undefined;
/** Reads held back or answered from the refusal since the session was lost. */
let withheldReads = 0;

/** The last refusal a caller was answered with, until the readers are told of a session. */
let unanswered: Refusal | undefined;

/** When the person came back during the attempt under way; its end takes the return up. */
let returnedAt: number | undefined;

function dueNow(): void {
  if (ended !== undefined) ended.retryAt = 0;
}

/**
 * The person came back to the window, perhaps from signing in in another tab. Nothing may be about
 * to read, so a window that still shows a refusal asks for its session itself and tells its readers.
 */
async function resumeOnReturn(startedAt: number): Promise<void> {
  if (unanswered === undefined) return;
  const repair = await repairLocalCodingAppSessionWithEvidence();
  // An overlapping return that shared this repair may have told the readers already.
  if (unanswered === undefined || !repair.repaired || repair.confirmed !== true) return;
  const session = ended;
  ended = undefined;
  const refusal = session?.refusal ?? unanswered;
  report(refusal.correlationId, "reads-resumed", repair.correlationId);
  // A restore that renewed an approval announced the session itself.
  tellReadersUnlessTold(session?.refusedAt ?? startedAt);
}

/**
 * An attempt under way may end refused, and need not tell the reads refused before it, so a return
 * during it waits for its end instead of being dropped.
 */
function returned(startedAt: number): void {
  if (settling === undefined) void resumeOnReturn(startedAt);
  else returnedAt ??= startedAt;
}

/** Another attempt may have begun since; the return then waits for that one. */
function takeUpReturn(): void {
  const startedAt = returnedAt;
  returnedAt = undefined;
  if (startedAt !== undefined) returned(startedAt);
}

function tellReaders(): void {
  unanswered = undefined;
  notifyCodingAppSessionActive();
}

// A sign-in in this window announces itself; telling the readers again would read everything twice.
function tellReadersUnlessTold(refusedAt: number): void {
  if (appSessionAnnouncedAt() > refusedAt) unanswered = undefined;
  else tellReaders();
}

if (typeof window !== "undefined") {
  window.addEventListener("focus", dueNow);
  window.addEventListener("focus", () => {
    returned(performance.now());
  });
  // Captured, so the attempt is due before the pressed control ("Try again") reads.
  window.addEventListener("click", dueNow, { capture: true });
}

function report(
  correlationId: string,
  outcome: ClientDiagnosticSessionRepairReport["outcome"],
  repairCorrelationId: string,
  errorKind?: ActivityLogErrorKind,
): void {
  const withheld = Math.min(withheldReads, CLIENT_WITHHELD_READS_MAX);
  // A window without a session cannot deliver its report, so the count goes on until it has one.
  if (outcome !== "repair-failed") withheldReads = 0;
  // i18n-exempt: body-free diagnostic message for the activity log, never rendered
  reportClientDiagnostic(`[keiko] lost session recovery: ${outcome}`, {
    correlationId,
    sessionRepairReport: {
      outcome,
      repairCorrelationId,
      withheldReads: withheld,
      ...(errorKind === undefined ? {} : { errorKind }),
    },
  });
}

// Only the ingress refusal of a missing session; any other 401 belongs to its caller.
async function sessionRefusal(response: Response): Promise<Refusal | undefined> {
  if (response.status !== 401) return undefined;
  const body = await response.clone().text();
  if (!body.includes('"BROWSER_SESSION_REQUIRED"')) return undefined;
  return {
    body,
    correlationId: response.headers.get(CORRELATION_HEADER) ?? newClientCorrelationId(),
  };
}

/** Every answer of this module passes here, so no refusal reaches a caller without being noted. */
async function answered(answer: Promise<Response>): Promise<Response> {
  const response = await answer;
  unanswered = (await sessionRefusal(response)) ?? unanswered;
  return response;
}

function refusedAgain(refusal: Refusal): Response {
  return new Response(refusal.body, {
    status: 401,
    headers: { "Content-Type": "application/json", [CORRELATION_HEADER]: refusal.correlationId },
  });
}

function endSession(
  refusal: Refusal,
  repairCorrelationId: string,
  errorKind: ActivityLogErrorKind | undefined,
  refusedAt: number,
): Settlement {
  const retryDelayMs =
    ended === undefined
      ? SESSION_RETRY_INITIAL_MS
      : Math.min(SESSION_RETRY_MAX_MS, ended.retryDelayMs * 2);
  unanswered = refusal;
  ended = {
    refusal,
    repairCorrelationId,
    refusedAt,
    retryDelayMs,
    retryAt: performance.now() + retryDelayMs,
  };
  report(refusal.correlationId, "repair-failed", repairCorrelationId, errorKind);
  return { live: false };
}

/** The session is live again. One line per attempt, on the first refused read's timeline. */
function recovered(
  refusal: Refusal,
  repairCorrelationId: string,
  answer: Promise<Response>,
  // Readers are told only of a session the server named. One route answering proves no more than
  // that route, and telling them would restart the reads that are still refused.
  named: boolean,
): Settlement {
  const lost = ended;
  ended = undefined;
  if (lost !== undefined) {
    report(refusal.correlationId, "reads-resumed", repairCorrelationId);
    if (named) tellReadersUnlessTold(lost.refusedAt);
  } else reportReplay(refusal, repairCorrelationId, answer);
  return { live: true, answer };
}

function reportReplay(
  refusal: Refusal,
  repairCorrelationId: string,
  answer: Promise<Response>,
): void {
  void answer.then(
    ({ status }) => {
      if (status === 401)
        report(refusal.correlationId, "replay-failed", repairCorrelationId, "authority-denied");
      else report(refusal.correlationId, "replayed", repairCorrelationId);
    },
    (error: unknown) => {
      report(
        refusal.correlationId,
        "replay-failed",
        repairCorrelationId,
        bffRequestErrorKind(error),
      );
    },
  );
}

/** Whether the server refused the first read again; one that is only slow was not refused. */
async function refusedStill(answer: Promise<Response>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, SESSION_PROBE_MAX_MS);
  });
  try {
    return (await Promise.race([answer.then(sessionRefusal), slow])) !== undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function settleSession(refusal: Refusal, sendFirst: SendFirst): Promise<Settlement> {
  const startedAt = performance.now();
  await appSessionBootSettled();
  const repair = await repairLocalCodingAppSessionWithEvidence();
  // A session that arrived meanwhile (the launcher link, a renewed approval) outlasts a refusal
  // given before it.
  const unlessReceived = (errorKind: ActivityLogErrorKind | undefined): Settlement =>
    appSessionChangedAt() > startedAt
      ? recovered(refusal, repair.correlationId, sendFirst(), true)
      : endSession(refusal, repair.correlationId, errorKind, startedAt);
  if (!repair.repaired) return unlessReceived(repair.errorKind);
  const answer = sendFirst();
  // A confirmed session that one route still refuses is that route's own answer, so a confirmed
  // repair releases every waiting read at once.
  if (repair.confirmed === true) return recovered(refusal, repair.correlationId, answer, true);
  let refused: boolean;
  try {
    refused = await refusedStill(answer);
  } catch (error) {
    // The read failed on its own (its caller left, the server went away); its caller hears why, and
    // the session stays as unproven as it was.
    report(
      refusal.correlationId,
      "replay-failed",
      repair.correlationId,
      bffRequestErrorKind(error),
    );
    throw error;
  }
  return refused
    ? unlessReceived("authority-denied")
    : recovered(refusal, repair.correlationId, answer, false);
}

type SendFirst = () => Promise<Response>;

/** Starts the shared attempt; the read that starts it is its probe and gets the probe's answer. */
async function startAttempt(refusal: Refusal, read: WaitingRead): Promise<Response> {
  const probe = (): Promise<Response> => {
    const answer = read.probe();
    // Its own caller hears a failure, unless it left first.
    void answer.then(undefined, () => undefined);
    return answer;
  };
  const settled = settleSession(refusal, probe).finally((): void => {
    settling = undefined;
    // After the waiting reads had their turn: one of them may start the next attempt at once.
    setTimeout(takeUpReturn);
  });
  settling = { refusal, settled };
  // A caller that left ends only its own wait.
  const { answer } = await waitForSharedSessionWork(settled, read.signal);
  return answer ?? read.refused(refusal);
}

/** A read without its final answer yet. */
interface WaitingRead {
  readonly send: SendFirst;
  /** The plain request, for the read that proves the session: it must not wait for its own proof. */
  readonly probe: SendFirst;
  readonly signal: AbortSignal | undefined;
  /** What it answers when no session is left. */
  readonly refused: (refusal: Refusal) => Response;
}

/**
 * Waits for the attempt another read started. When that read failed on its own, the attempt proved
 * nothing and this read starts the next one, which the remaining waiting reads join.
 */
async function joinAttempt(attempt: Attempt, read: WaitingRead): Promise<Response> {
  const verdict = attempt.settled.then(
    ({ live }): "live" | "refused" => (live ? "live" : "refused"),
    () => "unproven" as const,
  );
  const outcome = await waitForSharedSessionWork(verdict, read.signal);
  if (outcome === "live") return read.send();
  if (outcome === "refused") return read.refused(ended?.refusal ?? attempt.refusal);
  return settling === undefined ? startAttempt(attempt.refusal, read) : joinAttempt(settling, read);
}

/** The refusal that still stands, or undefined when a repair is due or a session arrived. */
function standingRefusal(): Refusal | undefined {
  if (ended === undefined || settling !== undefined) return undefined;
  if (appSessionChangedAt() > ended.refusedAt) return undefined;
  return performance.now() < ended.retryAt ? ended.refusal : undefined;
}

export function sessionRefused(): boolean {
  return standingRefusal() !== undefined;
}

export function readsHeld(): boolean {
  return settling !== undefined || ended !== undefined;
}

/** A read issued while the session is being repaired, or after the repair failed. */
export function heldRead(send: SendRead, signal: AbortSignal | undefined): Promise<Response> {
  return answered(answerHeldRead(send, signal));
}

async function answerHeldRead(send: SendRead, signal: AbortSignal | undefined): Promise<Response> {
  const standing = standingRefusal();
  withheldReads += 1;
  if (standing !== undefined) return refusedAgain(standing);
  const read: WaitingRead = {
    // Sent for the first time, so a refusal of its own is repaired like any other read's.
    send: () => sendFirstTime(send, signal),
    probe: () => send(),
    signal,
    refused: refusedAgain,
  };
  if (settling !== undefined) return joinAttempt(settling, read);
  const session = ended;
  if (session === undefined) return read.send();
  if (appSessionChangedAt() > session.refusedAt) {
    ended = undefined;
    report(session.refusal.correlationId, "reads-resumed", session.repairCorrelationId);
    tellReadersUnlessTold(session.refusedAt);
    return read.send();
  }
  return startAttempt(session.refusal, read);
}

async function sendFirstTime(send: SendRead, signal: AbortSignal | undefined): Promise<Response> {
  const sentAt = performance.now();
  const response = await send();
  return response.status === 401 ? refusedRead({ response, send, signal, sentAt }) : response;
}

/** A read the server refused with a 401: repaired once for all, then sent once more. */
export function refusedRead(read: RefusedRead): Promise<Response> {
  return answered(answerRefusedRead(read));
}

async function answerRefusedRead(read: RefusedRead): Promise<Response> {
  const refusal = await sessionRefusal(read.response);
  if (refusal === undefined) return read.response;
  const sendAgain = (): Promise<Response> =>
    read.send(read.response.headers.get(CORRELATION_HEADER) ?? undefined);
  // The session arrived while this read was under way: only the read is out of date.
  if (appSessionChangedAt() > read.sentAt) return sendAgain();
  if (sessionRefused()) return read.response;
  const waiting: WaitingRead = {
    send: sendAgain,
    probe: sendAgain,
    signal: read.signal,
    refused: () => read.response,
  };
  return settling === undefined ? startAttempt(refusal, waiting) : joinAttempt(settling, waiting);
}

// The denied request, the repair and the replay are three requests; this report links them on the
// denied request's timeline (the replay reuses its id), names the outcome, and classifies the step
// that failed (#3557 review).
function reportSessionRepair(
  outcome: ClientDiagnosticSessionRepairReport["outcome"],
  deniedCorrelationId: string,
  repairCorrelationId: string,
  errorKind?: ActivityLogErrorKind,
): void {
  // i18n-exempt: body-free diagnostic message for the activity log, never rendered
  reportClientDiagnostic(`[keiko] stale session repair: ${outcome}`, {
    correlationId: deniedCorrelationId,
    sessionRepairReport: {
      outcome,
      repairCorrelationId,
      ...(errorKind === undefined ? {} : { errorKind }),
    },
  });
}

/**
 * One denied request, repaired on its own: a 403 `DENIED` belongs to one root, and a write refused
 * for its session is never sent twice. `replay` repeats a safe read under the denied request's id.
 */
export async function repairRefusedRequest<T>(
  denied: ApiError,
  signal: AbortSignal | undefined,
  replay: ((correlationId: string) => Promise<T>) | undefined,
): Promise<T> {
  const repair = await repairLocalCodingAppSessionWithEvidence(signal);
  signal?.throwIfAborted();
  const deniedId = denied.correlationId ?? newClientCorrelationId();
  if (!repair.repaired) {
    reportSessionRepair("repair-failed", deniedId, repair.correlationId, repair.errorKind);
    throw denied;
  }
  if (replay === undefined) {
    // The write stays refused as it was: the original denial is the failure.
    reportSessionRepair("replay-skipped", deniedId, repair.correlationId, "authority-denied");
    throw denied;
  }
  try {
    const value = await replay(deniedId);
    reportSessionRepair("replayed", deniedId, repair.correlationId);
    return value;
  } catch (replayError) {
    const errorKind = bffRequestErrorKind(replayError);
    reportSessionRepair("replay-failed", deniedId, repair.correlationId, errorKind);
    throw replayError;
  }
}
