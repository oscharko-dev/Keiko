// Routes for the authenticated local app-session channel (ADR-0141 D3, D6).
//
// This is a new authenticated surface, distinct from the permanently content-free coding-runtime
// status/`EventSource` routes; it does not widen their SSE union. POST routes inherit the central
// loopback/Origin/CSRF/JSON enforcement in server.ts (defense in depth); the session cookie is the
// read authority the channel enforces on top. Every read fails closed to the byte-identical
// content-free projection — never a 401/403 that would reveal whether protected content exists.

import { resolveAppSessionReadAuthority } from "./appSessionReadAuthority.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { createHash } from "node:crypto";
import {
  codingAppSessionAcknowledgement,
  contentFreeCodingAppSessionAnswerResponse,
  contentFreeCodingAppSessionChannelSnapshot,
  contentFreeCodingAppSessionSentPictureResponse,
  contentFreeCodingAppSessionToolDetailResponse,
  type CodingAppSessionAnswerResponse,
  type CodingAppSessionChannelSnapshot,
  type CodingAppSessionSentPictureResponse,
  type CodingAppSessionToolDetailResponse,
} from "./channelContract.js";
import type { UiHandlerDeps } from "../deps.js";
import type {
  PairingWindow,
  CodingAppSessionAnswerRequest,
  CodingAppSessionChannel,
  CodingAppSessionPairDenialReason,
  CodingAppSessionSentPictureRequest,
  CodingAppSessionToolDetailRequest,
  CodingAppSessionPairResult,
} from "./sessionChannel.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import {
  correlationIdOrUnknown,
  UNKNOWN_CORRELATION_ID,
  resolveCorrelationId,
} from "../correlation.js";
import {
  CODING_SAFE_ACTIVITY_TEXT_PARTS,
  isCodingSafeActivityAttachmentIndex,
  isCodingSafeActivityIdentifier,
  type CodingSafeActivityTextPart,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "../process-log-sink.js";
import { STREAMING } from "../route-outcome.js";
import type { HandlerOutcome, RouteContext, RouteDefinition, RouteResult } from "../routes.js";
import { openSseResponse } from "../sse.js";
import {
  CODING_APP_SESSION_STREAM_DRAIN_TIMEOUT_MS,
  createSessionStreamWriter,
  writeContentFreeSessionStream,
  type SessionStreamFlowCounts,
} from "./sessionStreamWriter.js";
import {
  DENIAL_ALERT_THRESHOLD,
  LOCAL_SESSION_DENIAL_REASONS,
  resolveCodingAppSessionDenialWindows,
  type LocalSessionDenialReason,
  type LocalSessionDenialSummary,
  type PairingDenialSummary,
} from "./denialWindows.js";
import {
  APP_SESSION_ACTIVE_COOKIE_COUNT,
  APP_SESSION_COOKIE_MAX_AGE_SECONDS,
  clearSessionCookies,
  readNamedCookie,
  readSessionCookie,
  readSessionCookieObservation,
  requestIsSecure,
  serializeRenewalCookie,
  serializeSessionCookies,
  requestOrigin,
} from "./sessionCookie.js";
import { WINDOW_RENEWAL_COOKIE_MAX_AGE_SECONDS, windowRenewalCookieName } from "./windowGrants.js";

import { SESSION_EXPIRY_REFUSAL_REASONS } from "./sessionRegistry.js";
import {
  CODING_APP_SESSION_PAIRING_FAILURE_PATH,
  handleCodingAppSessionPairingFailure,
} from "./pairingFailureRoute.js";

const MAX_PAIRING_BODY_BYTES = 8 * 1_024;
export { CODING_APP_SESSION_STREAM_DRAIN_TIMEOUT_MS };

const CODING_APP_SESSION_CHANNEL_OPENED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.channel.opened",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.channelOpened",
  fields: { live: { type: "boolean", dataClass: "closed-enum", required: true } },
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-channel"],
  proofIds: ["coding-app-session.channel.opened.live"],
  releaseImpact: "patch",
});

// The end of one read of a retained answer (the feed's `fullAnswer`), body-free: the page that
// completed it, where it starts and how long it and the answer are, in UTF-16 code units, never its
// text. The pages before it write no line of their own. A refused or unknown read is recorded at
// its 1st, 2nd, 4th, 8th … occurrence with the count, so a client retrying a gone answer cannot flood
// the log; a served read writes one line per completed read of an answer.
const CODING_APP_SESSION_ANSWER_PAGE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.answer-page.read",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.handleCodingAppSessionAnswerPage",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["served", "unavailable"],
    },
    // Which model text the page is of: the answer or the model's reasoning.
    textPart: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["answer", "reasoning"],
    },
    offset: { type: "integer", dataClass: "count", required: true },
    pageChars: { type: "integer", dataClass: "count", required: true },
    answerChars: { type: "integer", dataClass: "count", required: false },
    complete: { type: "boolean", dataClass: "closed-enum", required: false },
    answerTruncated: { type: "boolean", dataClass: "closed-enum", required: false },
    messageIdSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    // Refused or unknown reads so far in this server process.
    occurrenceCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-channel"],
  proofIds: ["coding-app-session.answer-page.read.outcome"],
  releaseImpact: "patch",
});

// One read of a call's texts whose row the feed shed (#4586), body-free: which texts it carried and
// how many characters they hold, the call id only as a digest. A refused or unknown read is
// recorded at its 1st, 2nd, 4th, 8th … occurrence with the count, so a client retrying a gone call
// cannot flood the log.
const CODING_APP_SESSION_TOOL_DETAIL_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.tool-detail.read",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.handleCodingAppSessionToolDetail",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["served", "unavailable"],
    },
    hasCommand: { type: "boolean", dataClass: "closed-enum", required: false },
    hasOutput: { type: "boolean", dataClass: "closed-enum", required: false },
    hasErrorText: { type: "boolean", dataClass: "closed-enum", required: false },
    hasTaskPrompt: { type: "boolean", dataClass: "closed-enum", required: false },
    hasInput: { type: "boolean", dataClass: "closed-enum", required: false },
    detailChars: { type: "integer", dataClass: "count", required: true },
    callIdSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    // Refused or unknown reads so far in this server process.
    occurrenceCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-channel"],
  proofIds: ["coding-app-session.tool-detail.read.outcome"],
  releaseImpact: "patch",
});

// The live stream's flow counts (ADR-0141 D6), recorded on its closed line.
const SESSION_STREAM_FLOW_FIELDS = {
  drainWaitCount: { type: "integer", dataClass: "count", required: true },
  coalescedSnapshotCount: { type: "integer", dataClass: "count", required: true },
  carriedTextDeltaCount: { type: "integer", dataClass: "count", required: true },
  carryFallbackCount: { type: "integer", dataClass: "count", required: true },
} as const;

const CODING_APP_SESSION_CHANNEL_CLOSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.channel.closed",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.channelOpened.close",
  fields: SESSION_STREAM_FLOW_FIELDS,
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-channel"],
  proofIds: ["coding-app-session.channel.closed.duration"],
  releaseImpact: "patch",
});

const CODING_APP_SESSION_PAIRED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.paired",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.handleCodingAppSessionPair",
  fields: {
    expiredSessionCount: { type: "integer", dataClass: "count", required: false },
    evictedSessionClass: {
      type: "string",
      dataClass: "closed-enum",
      values: ["none", "inactive", "active"],
      required: false,
    },
    reconnect: {
      type: "string",
      dataClass: "closed-enum",
      values: ["no-credential", "live-credential", "ended-credential", "after-restart"],
      required: false,
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.paired.request"],
  releaseImpact: "patch",
});

const CODING_APP_SESSION_LOCAL_SESSION_CONFIRMED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.local-session.confirmed",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.handleCodingAppSessionLocalSession",
  fields: {
    cookieMaxAgeSeconds: { type: "integer", dataClass: "duration", required: true },
    projectionCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.local-session.confirmed.request"],
  releaseImpact: "patch",
});

// Shared field shapes of the two local-session refusal registrations: one count per closed refusal
// reason (so every refused repair is counted whichever caller sent it), the window state flag, and
// the two closed reason sets.
const DENIAL_REASON_COUNT = { type: "integer", dataClass: "count", required: true } as const;
const WINDOW_CLOSED_FLAG = { type: "boolean", dataClass: "closed-enum", required: true } as const;
const WINDOW_REASON_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: ["authority-unavailable"],
} as const;
const REFUSAL_REASON_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: LOCAL_SESSION_DENIAL_REASONS,
} as const;

const LOCAL_SESSION_DENIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.local-session.denied",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.localSessionDenied",
  fields: {
    count: DENIAL_REASON_COUNT,
    reason: WINDOW_REASON_FIELD,
    // `false`: the alert raised when the window crossed its threshold. `true`: the window's final
    // summary, written for every window that refused anything. Read the closed one for the totals.
    windowClosed: WINDOW_CLOSED_FLAG,
    approvalCount: DENIAL_REASON_COUNT,
    inactivityCount: DENIAL_REASON_COUNT,
    invalidClockCount: DENIAL_REASON_COUNT,
    lifetimeCount: DENIAL_REASON_COUNT,
    proofMalformedCount: DENIAL_REASON_COUNT,
    proofMissingCount: DENIAL_REASON_COUNT,
    secretMismatchCount: DENIAL_REASON_COUNT,
    sessionUnregisteredCount: DENIAL_REASON_COUNT,
    lifetimeInsufficientCount: DENIAL_REASON_COUNT,
    proofUnavailableCount: DENIAL_REASON_COUNT,
    channelUnavailableCount: DENIAL_REASON_COUNT,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.local-session.denied.request"],
  releaseImpact: "patch",
});

// One closed count per pairing denial reason (#4801): why a browser stayed unpaired (a link that
// arrived after its window, a replay, a foreign claim) without one line per caller-controlled request.
const PAIRING_DENIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.pairing.denied",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.writePairingDenial",
  fields: {
    count: DENIAL_REASON_COUNT,
    windowClosed: WINDOW_CLOSED_FLAG,
    malformedCount: DENIAL_REASON_COUNT,
    clockInvalidCount: DENIAL_REASON_COUNT,
    staleCount: DENIAL_REASON_COUNT,
    futureSkewCount: DENIAL_REASON_COUNT,
    replayedCount: DENIAL_REASON_COUNT,
    capacityCount: DENIAL_REASON_COUNT,
    claimMismatchCount: DENIAL_REASON_COUNT,
    authorityUnavailableCount: DENIAL_REASON_COUNT,
    unconfinedRunCount: DENIAL_REASON_COUNT,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.pairing.denied.window"],
  releaseImpact: "patch",
});

const LOCAL_SESSION_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.local-session.refused",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.localSessionRefused",
  fields: {
    reason: REFUSAL_REASON_FIELD,
    count: DENIAL_REASON_COUNT,
    presentedProofCount: DENIAL_REASON_COUNT,
    distinctProofCount: DENIAL_REASON_COUNT,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.local-session.refused.reason"],
  releaseImpact: "patch",
});

// Only a caller holding a registered session can reach these refusals, each at most once per
// session (expiry) or within its final second (`lifetime-insufficient`). Every other refused repair
// is caller-controlled and stays in the per-minute denial aggregate, never one line per request.
const RECORDED_REPAIR_REFUSALS: ReadonlySet<string> = new Set([
  ...SESSION_EXPIRY_REFUSAL_REASONS,
  "lifetime-insufficient",
]);

function localSessionRefused(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  reason: LocalSessionDenialReason,
): RouteResult {
  if (!RECORDED_REPAIR_REFUSALS.has(reason)) return localSessionDenied(ctx, deps, reason);
  const { presentedProofCount, distinctProofCount } = readSessionCookieObservation(ctx.req);
  appSessionActivity(deps).write(
    activityLogEvent(
      LOCAL_SESSION_REFUSED_OPERATION,
      { level: "info", correlationId: ctx.correlationId ?? resolveCorrelationId(ctx.req) },
      { reason, count: 1, presentedProofCount, distinctProofCount },
    ),
  );
  return localSessionDenied(ctx, deps, reason);
}

function writeLocalSessionDenial(
  deps: UiHandlerDeps,
  correlationId: string,
  summary: LocalSessionDenialSummary,
): void {
  const { histogram } = summary;
  // An alert above the threshold stays a warning; a quiet window's summary is information.
  const level = summary.windowClosed && summary.count < DENIAL_ALERT_THRESHOLD ? "info" : "warn";
  appSessionActivity(deps).write(
    activityLogEvent(
      LOCAL_SESSION_DENIED_OPERATION,
      { level, correlationId },
      {
        reason: "authority-unavailable",
        count: summary.count,
        windowClosed: summary.windowClosed,
        approvalCount: histogram.approval,
        inactivityCount: histogram.inactivity,
        invalidClockCount: histogram["invalid-clock"],
        lifetimeCount: histogram.lifetime,
        proofMalformedCount: histogram["proof-malformed"],
        proofMissingCount: histogram["proof-missing"],
        secretMismatchCount: histogram["secret-mismatch"],
        sessionUnregisteredCount: histogram["session-unregistered"],
        lifetimeInsufficientCount: histogram["lifetime-insufficient"],
        proofUnavailableCount: histogram["proof-unavailable"],
        channelUnavailableCount: histogram["channel-unavailable"],
      },
    ),
  );
}

// A denial summary is written from a window timer, from the next denial after the window and from
// graph disposal. None of those may let a failing sink escape as an uncaught exception, so a write
// that throws takes the existing structured diagnostic path under the denial's correlation (#4370).
// Both denial summaries (local session and pairing) pass through this one guard.
function writeDenialSummaryGuarded(
  deps: UiHandlerDeps,
  correlationId: string,
  operation: "coding-app-session.local-session.denied" | "coding-app-session.pairing.denied",
  write: () => void,
): void {
  try {
    write();
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation,
        source: "coding-app-session-routes",
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
  }
}

function writeLocalSessionDenialGuarded(
  deps: UiHandlerDeps,
  correlationId: string,
  summary: LocalSessionDenialSummary,
): void {
  writeDenialSummaryGuarded(deps, correlationId, "coding-app-session.local-session.denied", () => {
    writeLocalSessionDenial(deps, correlationId, summary);
  });
}

function writePairingDenial(
  deps: UiHandlerDeps,
  correlationId: string,
  summary: PairingDenialSummary,
): void {
  const { histogram } = summary;
  const level = summary.windowClosed && summary.count < DENIAL_ALERT_THRESHOLD ? "info" : "warn";
  appSessionActivity(deps).write(
    activityLogEvent(
      PAIRING_DENIED_OPERATION,
      { level, correlationId },
      {
        count: summary.count,
        windowClosed: summary.windowClosed,
        malformedCount: histogram.malformed,
        clockInvalidCount: histogram["clock-invalid"],
        staleCount: histogram.stale,
        futureSkewCount: histogram["future-skew"],
        replayedCount: histogram.replayed,
        capacityCount: histogram.capacity,
        claimMismatchCount: histogram["claim-mismatch"],
        authorityUnavailableCount: histogram["authority-unavailable"],
        unconfinedRunCount: histogram["unconfined-run"],
      },
    ),
  );
}

function writePairingDenialGuarded(
  deps: UiHandlerDeps,
  correlationId: string,
  summary: PairingDenialSummary,
): void {
  writeDenialSummaryGuarded(deps, correlationId, "coding-app-session.pairing.denied", () => {
    writePairingDenial(deps, correlationId, summary);
  });
}

function recordPairingDenied(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  reason: CodingAppSessionPairDenialReason,
): void {
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  const windows = resolveCodingAppSessionDenialWindows(deps);
  const now = Date.now();
  // KEIKO-0838: aggregate denials into one rate-limited, count-only diagnostic per window.
  windows.recordPairingDenial(now, (count) => {
    emitPairingDenialAggregate(deps, "coding-app-session.pair", count);
  });
  windows.recordPairingDenialReason(now, reason, (summary) => {
    writePairingDenialGuarded(deps, correlationId, summary);
  });
}

function localSessionDenied(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  reason: LocalSessionDenialReason,
): RouteResult {
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  resolveCodingAppSessionDenialWindows(deps).recordLocalSessionDenial(
    Date.now(),
    reason,
    (summary) => {
      writeLocalSessionDenialGuarded(deps, correlationId, summary);
    },
  );
  // An unpaired browser, a stale cookie and an absent channel are ordinary states of a page load:
  // the refusal is recorded above and the caller receives the content-free acknowledgement with no
  // cookie, as before #4321 (a 401 here fails every unpaired page load in the browser console).
  return ackResult();
}

const CODING_APP_SESSION_ROTATED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.rotated",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.handleCodingAppSessionRotate",
  fields: {
    cookieMaxAgeSeconds: { type: "integer", dataClass: "duration", required: true },
    activeOperationCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-rotation"],
  proofIds: ["coding-app-session.rotated.request"],
  releaseImpact: "patch",
});

const CODING_APP_SESSION_SIGNED_OUT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.signed-out",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.handleCodingAppSessionSignOut",
  fields: {},
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-sign-out"],
  proofIds: ["coding-app-session.signed-out.request"],
  releaseImpact: "patch",
});

// KEIKO-0838: rate-limited aggregate diagnostic for pairing/rotate denials so an operator can
// notice a systemic launcher-pairing failure without turning each attempt into a pairing-attempt
// oracle. The window is coarse (60 s) and the threshold is high enough to avoid emitting on
// isolated retries; only when denials cluster (>= DENIAL_ALERT_THRESHOLD in one window) do we
// emit ONE aggregate ServerDiagnosticRecord carrying just the occurrenceCount -- never per-
// attempt detail (no attestation content, no cookie tokens, no session ids, no timestamps). The
// window counters themselves are graph-scoped (denialWindows.ts, #2906 round 3) rather than module
// globals, so two independently composed `UiHandlerDeps` graphs never share or cross-pollute counts.
function emitPairingDenialAggregate(
  deps: UiHandlerDeps,
  operation: "coding-app-session.pair" | "coding-app-session.rotate",
  count: number,
): void {
  if (deps.diagnostics === undefined) return;
  emitServerDiagnostic(deps.diagnostics, {
    // No single request owns this aggregate (it summarizes many denied attempts across the
    // window), so there is no per-request correlation id to thread -- UNKNOWN_CORRELATION_ID is
    // the sanctioned shape-valid stand-in. An empty string is not a valid correlation id and is
    // rewritten to INVALID_CORRELATION_ID_MARKER by the sanitizer, which is indistinguishable from
    // a hostile producer value and breaks support-timeline joins for this diagnostic.
    correlationId: UNKNOWN_CORRELATION_ID,
    timestamp: new Date().toISOString(),
    operation,
    source: "coding-app-session-routes",
    errorClass: "PairingDenialsExceeded",
    message: DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    occurrenceCount: count,
  });
}

// F65: the pairing and channel lifecycle, body-free: which step happened and for which request, and
// for a live stream how long it stayed open. A denied pairing or rotation writes no line of its own;
// it stays in the rate-limited aggregate above (KEIKO-0838).
function appSessionActivity(deps: UiHandlerDeps): ServerLogSink {
  return deps.activityLog ?? processServerLogSink();
}

function channelOpened(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
  live: boolean,
): (flow: SessionStreamFlowCounts) => void {
  const openedAt = Date.now();
  const correlation = correlationId ?? UNKNOWN_CORRELATION_ID;
  activityLog.write(
    activityLogEvent(
      CODING_APP_SESSION_CHANNEL_OPENED_OPERATION,
      { level: "info", correlationId: correlation },
      { live },
    ),
  );
  return (flow): void => {
    activityLog.write(
      activityLogEvent(
        CODING_APP_SESSION_CHANNEL_CLOSED_OPERATION,
        {
          level: "info",
          correlationId: correlation,
          durationMs: Date.now() - openedAt,
        },
        {
          drainWaitCount: flow.drainWaitCount,
          coalescedSnapshotCount: flow.coalescedSnapshotCount,
          carriedTextDeltaCount: flow.carriedTextDeltaCount,
          carryFallbackCount: flow.carryFallbackCount,
        },
      ),
    );
  };
}

/** Read and JSON-parse a bounded request body, resolving `undefined` on any failure (fail closed). */
export function readPairingBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve): void => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: unknown): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    req.on("data", (chunk: Buffer): void => {
      total += chunk.length;
      if (total > MAX_PAIRING_BODY_BYTES) {
        finish(undefined);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", (): void => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.length === 0) {
        finish(undefined);
        return;
      }
      try {
        finish(JSON.parse(raw));
      } catch {
        finish(undefined);
      }
    });
    req.on("error", (): void => {
      finish(undefined);
    });
  });
}

function ackResult(headers?: RouteResult["headers"]): RouteResult {
  const body = codingAppSessionAcknowledgement();
  return headers ? { status: 200, body, headers } : { status: 200, body };
}

function issuedCookie(
  req: IncomingMessage,
  cookieToken: string,
  maxAgeSeconds = APP_SESSION_COOKIE_MAX_AGE_SECONDS,
): Readonly<Record<string, readonly string[]>> {
  return {
    "Set-Cookie": serializeSessionCookies(cookieToken, {
      secure: requestIsSecure(req),
      maxAgeSeconds,
    }),
  };
}

// The window's renewal key travels beside the attestation, never inside it: the launcher signs the
// attestation, the window adds its own key.
function splitPairingBody(
  body: unknown,
  ctx: RouteContext,
): { readonly attestation: unknown; readonly window?: PairingWindow } {
  if (typeof body !== "object" || body === null || !("windowKey" in body))
    return { attestation: body };
  const { windowKey, ...attestation } = body as Record<string, unknown>;
  const origin = requestOrigin(ctx.req);
  return origin === undefined
    ? { attestation }
    : { attestation, window: { key: windowKey, origin } };
}

/** POST /pair — issue a session when the pairing port approves the launcher attestation. */
export async function handleCodingAppSessionPair(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const channel = deps.codingAppSessionChannel;
  if (channel === undefined) return ackResult();
  const { attestation, window } = splitPairingBody(await readPairingBody(ctx.req), ctx);
  const result = channel.pair(
    attestation,
    readSessionCookie(ctx.req),
    window,
    heldRenewal(ctx.req),
  );
  if (!result.paired) {
    recordPairingDenied(ctx, deps, result.reason);
    return ackResult();
  }
  appSessionActivity(deps).write(
    activityLogEvent(
      CODING_APP_SESSION_PAIRED_OPERATION,
      { level: "info", correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID },
      { ...result.capacityDecision, reconnect: result.reconnect },
    ),
  );
  return ackResult(pairedCookies(ctx.req, result));
}

function heldRenewal(req: IncomingMessage): string | undefined {
  const origin = requestOrigin(req);
  return origin === undefined ? undefined : readNamedCookie(req, windowRenewalCookieName(origin));
}

function pairedCookies(
  req: IncomingMessage,
  result: Extract<CodingAppSessionPairResult, { readonly paired: true }>,
): Readonly<Record<string, readonly string[]>> {
  const { "Set-Cookie": session = [] } = issuedCookie(req, result.cookieToken);
  if (result.windowRenewal === undefined) return { "Set-Cookie": session };
  const renewal = serializeRenewalCookie(result.windowRenewal, {
    secure: requestIsSecure(req),
    maxAgeSeconds: WINDOW_RENEWAL_COOKIE_MAX_AGE_SECONDS,
  });
  return { "Set-Cookie": [...session, renewal] };
}

/**
 * POST /local-session — confirm an already authenticated browser session without minting authority.
 * Missing, forged, expired and revoked cookies remain content-free. Only launcher-attested /pair
 * issues a session; ordinary reloads refresh every scoped projection of the verified existing
 * bearer so newly protected routes work after an upgrade. Registry absolute expiry remains unchanged.
 */
export function handleCodingAppSessionLocalSession(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult {
  const { cookieToken, ...observation } = readSessionCookieObservation(ctx.req);
  const result = deps.codingAppSessionChannel?.ensureLocalSession(cookieToken, {
    ...observation,
    correlationId: ctx.correlationId ?? resolveCorrelationId(ctx.req),
    purpose: "repair",
  });
  if (result?.status !== "active" || cookieToken === undefined)
    return localSessionRefused(
      ctx,
      deps,
      result?.status === "unavailable"
        ? (result.reason ?? "proof-unavailable")
        : "channel-unavailable",
    );
  const maxAgeSeconds = Math.min(APP_SESSION_COOKIE_MAX_AGE_SECONDS, result.maxAgeSeconds);
  const headers = issuedCookie(ctx.req, cookieToken, maxAgeSeconds);
  appSessionActivity(deps).write(
    activityLogEvent(
      CODING_APP_SESSION_LOCAL_SESSION_CONFIRMED_OPERATION,
      { level: "info", correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID },
      { cookieMaxAgeSeconds: maxAgeSeconds, projectionCount: APP_SESSION_ACTIVE_COOKIE_COUNT },
    ),
  );
  return ackResult(headers);
}

function currentSnapshot(
  deps: UiHandlerDeps,
  req: IncomingMessage,
): CodingAppSessionChannelSnapshot {
  const channel = deps.codingAppSessionChannel;
  return channel === undefined
    ? contentFreeCodingAppSessionChannelSnapshot()
    : channel.snapshot(readSessionCookie(req), { correlationId: resolveCorrelationId(req) });
}

/** GET /channel — authenticated snapshot read; content-free for an unpaired caller (fail closed). */
export function handleCodingAppSessionChannelSnapshot(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult {
  return { status: 200, body: currentSnapshot(deps, ctx.req) };
}

const ANSWER_QUERY_KEYS: ReadonlySet<string> = new Set(["runId", "messageId", "part", "offset"]);
const ANSWER_OFFSET = /^(?:0|[1-9]\d{0,8})$/u;

function uniqueQueryValue(params: URLSearchParams, key: string): string | undefined {
  const [value, duplicate] = params.getAll(key);
  return duplicate === undefined ? value : undefined;
}

/** The answer a request names, or undefined for any other query shape. */
function answerRequest(url: URL): CodingAppSessionAnswerRequest | undefined {
  const params = url.searchParams;
  if ([...params.keys()].some((key) => !ANSWER_QUERY_KEYS.has(key))) return undefined;
  const runId = uniqueQueryValue(params, "runId");
  const messageId = params.get("messageId");
  const offset = params.get("offset");
  const part = params.get("part") ?? "answer";
  if (runId === undefined || messageId === null || offset === null) return undefined;
  if (!isCodingSafeActivityIdentifier(runId) || !isCodingSafeActivityIdentifier(messageId)) {
    return undefined;
  }
  if (!ANSWER_OFFSET.test(offset) || !isTextPart(part)) return undefined;
  return { runId, messageId, part, offset: Number(offset) };
}

// One read of a picture a person sent with a message, body-free: its size, the message only as a
// digest. A refused or unknown read is recorded at its 1st, 2nd, 4th, 8th … occurrence.
const CODING_APP_SESSION_SENT_PICTURE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.sent-picture.read",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.codingAppSessionRoutes.handleCodingAppSessionSentPicture",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["served", "unavailable"],
    },
    pictureBytes: { type: "integer", dataClass: "count", required: true },
    messageIdSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    // Refused or unknown reads so far in this server process.
    occurrenceCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-channel"],
  proofIds: ["coding-app-session.sent-picture.read.outcome"],
  releaseImpact: "patch",
});

function isTextPart(value: string): value is CodingSafeActivityTextPart {
  return (CODING_SAFE_ACTIVITY_TEXT_PARTS as readonly string[]).includes(value);
}

type RunContent = Pick<CodingAppSessionChannel, "answerPage" | "toolDetail" | "sentPicture">;

function readRunContent<Request extends { readonly runId: string }, Response>(
  deps: UiHandlerDeps,
  req: IncomingMessage,
  request: Request | undefined,
  unavailable: () => Response,
  select: (
    channel: RunContent,
  ) => (
    cookie: string | undefined,
    request: Request,
    observation: { correlationId: string },
  ) => Response,
  authority?: { readonly refreshInactivity: boolean },
): Response {
  if (request === undefined || resolveAppSessionReadAuthority(deps, req, authority) === undefined)
    return unavailable();
  const channel = deps.resolveCodingRun?.(request.runId)?.content;
  if (channel === undefined) return unavailable();
  return select(channel).call(channel, readSessionCookie(req), request, {
    correlationId: resolveCorrelationId(req),
  });
}

/**
 * GET /channel/answer — one page of a retained assistant answer for a paired session. Fail closed:
 * an unpaired caller, a malformed query and an answer there is none of read the same page-free
 * response, so the reply never reveals whether a session or an answer exists.
 */
export function handleCodingAppSessionAnswerPage(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult {
  const request = answerRequest(ctx.url);
  const response = readRunContent(
    deps,
    ctx.req,
    request,
    contentFreeCodingAppSessionAnswerResponse,
    (channel) => channel.answerPage,
  );
  writeAnswerPageLine(deps, response.page, request, ctx.correlationId);
  return { status: 200, body: response };
}

// Refused or unknown reads per server, so a flood writes a line only at each doubling.
const unavailableAnswerReads = new WeakMap<UiHandlerDeps, { count: number }>();

function writeAnswerPageLine(
  deps: UiHandlerDeps,
  page: CodingAppSessionAnswerResponse["page"],
  request: CodingAppSessionAnswerRequest | undefined,
  correlationId: string | undefined,
): void {
  if (page === null) {
    const counter = unavailableAnswerReads.get(deps) ?? { count: 0 };
    unavailableAnswerReads.set(deps, counter);
    counter.count += 1;
    if ((counter.count & (counter.count - 1)) !== 0) return;
    appSessionActivity(deps).write(
      activityLogEvent(
        CODING_APP_SESSION_ANSWER_PAGE_OPERATION,
        { correlationId: correlationIdOrUnknown(correlationId) },
        {
          outcome: "unavailable",
          offset: request?.offset ?? 0,
          pageChars: 0,
          occurrenceCount: counter.count,
        },
      ),
    );
    return;
  }
  const complete = page.offset + page.text.length >= page.length;
  if (!complete) return;
  appSessionActivity(deps).write(
    activityLogEvent(
      CODING_APP_SESSION_ANSWER_PAGE_OPERATION,
      { correlationId: correlationIdOrUnknown(page.runId) },
      {
        outcome: "served",
        textPart: page.part,
        offset: page.offset,
        pageChars: page.text.length,
        answerChars: page.length,
        complete,
        answerTruncated: page.truncated,
        messageIdSha256: createHash("sha256").update(page.messageId).digest("hex"),
      },
    ),
  );
}

const TOOL_DETAIL_QUERY_KEYS: ReadonlySet<string> = new Set(["runId", "callId"]);

/** The call a request names, or undefined for any other query shape. */
function toolDetailRequest(url: URL): CodingAppSessionToolDetailRequest | undefined {
  const params = url.searchParams;
  if ([...params.keys()].some((key) => !TOOL_DETAIL_QUERY_KEYS.has(key))) return undefined;
  const runId = uniqueQueryValue(params, "runId");
  const callId = uniqueQueryValue(params, "callId");
  if (runId === undefined || callId === undefined) return undefined;
  if (!isCodingSafeActivityIdentifier(runId) || !isCodingSafeActivityIdentifier(callId)) {
    return undefined;
  }
  return { runId, callId };
}

/**
 * GET /channel/tool-detail — the texts of one call whose row the feed shed, for a paired session.
 * Fail closed: an unpaired caller, a malformed query and a call there is no detail of read the same
 * detail-free response, so the reply never reveals whether a session or a call exists.
 */
export function handleCodingAppSessionToolDetail(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult {
  const response = readRunContent(
    deps,
    ctx.req,
    toolDetailRequest(ctx.url),
    contentFreeCodingAppSessionToolDetailResponse,
    (channel) => channel.toolDetail,
  );
  writeToolDetailLine(deps, response.detail, ctx.correlationId);
  return { status: 200, body: response };
}

const unavailableToolDetailReads = new WeakMap<UiHandlerDeps, { count: number }>();

// The served texts' size in UTF-16 code units, the unit the projection's retention bound counts.
function servedDetailChars(
  detail: NonNullable<CodingAppSessionToolDetailResponse["detail"]>,
): number {
  const { command, input, output, errorText, taskPrompt } = detail;
  return (
    (command?.text.length ?? 0) +
    (input?.text.length ?? 0) +
    (output === undefined ? 0 : output.head.length + output.tail.length) +
    (errorText?.text.length ?? 0) +
    (taskPrompt?.text.length ?? 0)
  );
}

function writeToolDetailLine(
  deps: UiHandlerDeps,
  detail: CodingAppSessionToolDetailResponse["detail"],
  correlationId: string | undefined,
): void {
  if (detail === null) {
    const counter = unavailableToolDetailReads.get(deps) ?? { count: 0 };
    unavailableToolDetailReads.set(deps, counter);
    counter.count += 1;
    if ((counter.count & (counter.count - 1)) !== 0) return;
    appSessionActivity(deps).write(
      activityLogEvent(
        CODING_APP_SESSION_TOOL_DETAIL_OPERATION,
        { correlationId: correlationIdOrUnknown(correlationId) },
        { outcome: "unavailable", detailChars: 0, occurrenceCount: counter.count },
      ),
    );
    return;
  }
  const { command, input, output, errorText, taskPrompt } = detail;
  appSessionActivity(deps).write(
    activityLogEvent(
      CODING_APP_SESSION_TOOL_DETAIL_OPERATION,
      { correlationId: correlationIdOrUnknown(detail.runId) },
      {
        outcome: "served",
        hasCommand: command !== undefined,
        hasOutput: output !== undefined,
        hasErrorText: errorText !== undefined,
        hasTaskPrompt: taskPrompt !== undefined,
        hasInput: input !== undefined,
        detailChars: servedDetailChars(detail),
        callIdSha256: createHash("sha256").update(detail.callId).digest("hex"),
      },
    ),
  );
}

const SENT_PICTURE_QUERY_KEYS: ReadonlySet<string> = new Set(["runId", "messageId", "index"]);

/** The picture a request names, or undefined for any other query shape. */
function sentPictureRequest(url: URL): CodingAppSessionSentPictureRequest | undefined {
  const params = url.searchParams;
  if ([...params.keys()].some((key) => !SENT_PICTURE_QUERY_KEYS.has(key))) return undefined;
  const runId = uniqueQueryValue(params, "runId");
  const messageId = uniqueQueryValue(params, "messageId");
  const digits = uniqueQueryValue(params, "index") ?? "";
  if (runId === undefined || messageId === undefined || !/^\d{1,2}$/u.test(digits)) {
    return undefined;
  }
  const index = Number(digits);
  const valid =
    isCodingSafeActivityIdentifier(runId) &&
    isCodingSafeActivityIdentifier(messageId) &&
    isCodingSafeActivityAttachmentIndex(index);
  return valid ? { runId, messageId, index } : undefined;
}

/**
 * GET /channel/sent-picture — a picture the person sent with a message, for a paired session. Fail
 * closed: an unpaired caller, a malformed query and a picture there is none of read the same
 * picture-free response, so the reply never reveals whether a session or a message exists.
 */
export function handleCodingAppSessionSentPicture(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult {
  const response = readRunContent(
    deps,
    ctx.req,
    sentPictureRequest(ctx.url),
    contentFreeCodingAppSessionSentPictureResponse,
    (channel) => channel.sentPicture,
    { refreshInactivity: false },
  );
  writeSentPictureLine(deps, response.picture, ctx.correlationId);
  return { status: 200, body: response };
}

const unavailableSentPictureReads = new WeakMap<UiHandlerDeps, { count: number }>();

function writeSentPictureLine(
  deps: UiHandlerDeps,
  picture: CodingAppSessionSentPictureResponse["picture"],
  correlationId: string | undefined,
): void {
  if (picture !== null) {
    appSessionActivity(deps).write(
      activityLogEvent(
        CODING_APP_SESSION_SENT_PICTURE_OPERATION,
        { correlationId: correlationIdOrUnknown(picture.runId) },
        {
          outcome: "served",
          pictureBytes: Buffer.byteLength(picture.base64, "base64"),
          messageIdSha256: createHash("sha256").update(picture.messageId).digest("hex"),
        },
      ),
    );
    return;
  }
  const counter = unavailableSentPictureReads.get(deps) ?? { count: 0 };
  unavailableSentPictureReads.set(deps, counter);
  counter.count += 1;
  if ((counter.count & (counter.count - 1)) !== 0) return;
  appSessionActivity(deps).write(
    activityLogEvent(
      CODING_APP_SESSION_SENT_PICTURE_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      { outcome: "unavailable", pictureBytes: 0, occurrenceCount: counter.count },
    ),
  );
}

/** GET /channel/stream — authenticated fetch-streamed read. Never the content-free EventSource union. */
export function handleCodingAppSessionChannelStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): HandlerOutcome {
  openCodingAppSessionStream(
    ctx.res,
    ctx.req,
    deps.codingAppSessionChannel,
    readSessionCookie(ctx.req),
    ctx.correlationId,
    deps.diagnostics,
    appSessionActivity(deps),
  );
  return STREAMING;
}

// End a stream and keep its flush bounded: a peer that never drains what is still buffered is
// destroyed after the same bound a live stream's frames get.
function endWithinDrainBound(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  const timer = setTimeout(() => {
    if (!res.destroyed && !res.writableFinished) res.destroy();
  }, CODING_APP_SESSION_STREAM_DRAIN_TIMEOUT_MS);
  timer.unref();
  const settled = (): void => {
    clearTimeout(timer);
  };
  res.once("finish", settled);
  res.once("close", settled);
  res.end();
}

function bindLiveStreamDrain(
  res: ServerResponse,
  req: IncomingMessage,
  stop: () => void,
  detach: () => void,
  heartbeat: ReturnType<typeof setInterval>,
): () => void {
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    if (drainTimer !== undefined) clearTimeout(drainTimer);
    detach();
  };
  const drain = (): void => {
    clearInterval(heartbeat);
    stop();
    if (!res.writableEnded && !res.destroyed) res.end();
    if (released || res.destroyed || res.writableFinished || drainTimer !== undefined) return;
    drainTimer = setTimeout(() => {
      if (!res.destroyed && !res.writableFinished) res.destroy();
    }, CODING_APP_SESSION_STREAM_DRAIN_TIMEOUT_MS);
    drainTimer.unref();
  };
  res.once("finish", (): void => {
    if (drainTimer !== undefined) clearTimeout(drainTimer);
  });
  res.once("close", release);
  req.once("aborted", (): void => {
    if (!res.destroyed) res.destroy();
  });
  return drain;
}

// No composed channel: the same content-free stream an unpaired reader gets (ADR-0141 D6).
function openContentFreeSessionStream(
  res: ServerResponse,
  activityLog: ServerLogSink,
  correlationId: string | undefined,
  diagnostics: ServerDiagnosticSink | undefined,
): void {
  channelOpened(activityLog, correlationId, false);
  writeContentFreeSessionStream(
    res,
    contentFreeCodingAppSessionChannelSnapshot(),
    correlationId,
    diagnostics,
  );
}

export function openCodingAppSessionStream(
  res: ServerResponse,
  req: IncomingMessage,
  channel: UiHandlerDeps["codingAppSessionChannel"],
  cookieToken: string | undefined,
  correlationId?: string,
  diagnostics?: ServerDiagnosticSink,
  activityLog: ServerLogSink = processServerLogSink(),
): void {
  openSseResponse(res, { correlationId, openFrame: false });
  if (channel === undefined) {
    openContentFreeSessionStream(res, activityLog, correlationId, diagnostics);
    return;
  }
  let closeStream = (): void => undefined;
  let reportStall = (): void => undefined;
  const writer = createSessionStreamWriter({
    res,
    correlationId,
    diagnostics,
    close: () => {
      closeStream();
    },
    onStalled: () => {
      reportStall();
    },
  });
  const subscription = channel.subscribe(cookieToken, writer.publish, {
    deferAdmissionReleaseOnBackpressure: true,
    observation: {
      correlationId: correlationId ?? resolveCorrelationId(req),
      purpose: "inspection",
    },
  });
  reportStall = subscription.reportBackpressure;
  if (writer.isClosing() || !writer.writeInitial(subscription.snapshot) || !subscription.live) {
    channelOpened(activityLog, correlationId, false);
    subscription.detach();
    endWithinDrainBound(res);
    return;
  }
  const closed = channelOpened(activityLog, correlationId, true);
  const detach = (): void => {
    subscription.detach();
    closed(writer.flowCounts());
  };
  const heartbeat = setInterval(writer.heartbeat, 15_000);
  heartbeat.unref();
  closeStream = bindLiveStreamDrain(res, req, subscription.stop, detach, heartbeat);
}

/** POST /rotate — rotate the presented session's secret; the prior cookie stops working. */
export function handleCodingAppSessionRotate(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const channel = deps.codingAppSessionChannel;
  if (channel === undefined) return ackResult();
  const result = channel.rotate(
    readSessionCookie(ctx.req),
    ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
  );
  if (!result.rotated) {
    if (result.status === "deferred") return { status: 200, body: { status: "deferred" } };
    // KEIKO-0838: same aggregate-diagnostic pattern as pair(), independent window/counter.
    resolveCodingAppSessionDenialWindows(deps).recordRotateDenial(Date.now(), (count) => {
      emitPairingDenialAggregate(deps, "coding-app-session.rotate", count);
    });
    return ackResult();
  }
  const maxAgeSeconds = Math.min(APP_SESSION_COOKIE_MAX_AGE_SECONDS, result.maxAgeSeconds);
  appSessionActivity(deps).write(
    activityLogEvent(
      CODING_APP_SESSION_ROTATED_OPERATION,
      { level: "info", correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID },
      { cookieMaxAgeSeconds: maxAgeSeconds, activeOperationCount: result.activeOperationCount },
    ),
  );
  return ackResult(issuedCookie(ctx.req, result.cookieToken, maxAgeSeconds));
}

/** POST /sign-out — revoke the presented session and clear the cookie. */
export function handleCodingAppSessionSignOut(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  // Only a sign-out that revoked a session is logged, as only a rotation that rotated one is: an
  // absent or unknown cookie, or a repeated sign-out from a stale tab, revoked nothing, and the
  // response is the same either way (PR #3452 review).
  if (
    deps.codingAppSessionChannel?.signOut(
      readSessionCookie(ctx.req),
      { correlationId: ctx.correlationId ?? resolveCorrelationId(ctx.req) },
      heldRenewal(ctx.req),
    ) === true
  ) {
    appSessionActivity(deps).write(
      activityLogEvent(
        CODING_APP_SESSION_SIGNED_OUT_OPERATION,
        { level: "info", correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID },
        {},
      ),
    );
  }
  return ackResult({ "Set-Cookie": clearSessionCookies(requestIsSecure(ctx.req)) });
}

export const CODING_APP_SESSION_ROUTE_GROUP: readonly RouteDefinition[] = [
  {
    authority: "public",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/pair",
    handler: handleCodingAppSessionPair,
  },
  {
    authority: "public",
    method: "POST",
    pattern: CODING_APP_SESSION_PAIRING_FAILURE_PATH,
    handler: handleCodingAppSessionPairingFailure,
  },
  {
    authority: "public",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/local-session",
    handler: handleCodingAppSessionLocalSession,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/app-session/channel",
    handler: handleCodingAppSessionChannelSnapshot,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/app-session/channel/stream",
    handler: handleCodingAppSessionChannelStream,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/app-session/channel/answer",
    handler: handleCodingAppSessionAnswerPage,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/app-session/channel/tool-detail",
    handler: handleCodingAppSessionToolDetail,
  },
  {
    authority: "human",
    method: "GET",
    pattern: "/api/coding-workbench/app-session/channel/sent-picture",
    handler: handleCodingAppSessionSentPicture,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/rotate",
    handler: handleCodingAppSessionRotate,
  },
  {
    authority: "public",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/sign-out",
    handler: handleCodingAppSessionSignOut,
  },
];
