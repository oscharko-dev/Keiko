// Read-authority guard for content-bearing Code routes (ADR-0141 D2, #2478 W1.5).
//
// A route handler that serves (or mutates) content calls this before ANY runId or runtime
// resolution. No authority means the caller must return its constant content-free projection —
// for reads — or the existence-concealing not-found result — for question mutations — without
// touching run-derived state, so an unpaired probe can never distinguish "not paired" from "does
// not exist" (ADR-0141 D6). The W1.6–W1.9 content surfaces (transcript, plan, tool activity,
// diffs) join by calling this same guard; no re-plumbing is required.

import { CODING_APP_SESSION_PERSON_ACTION_HEADER } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import type { IncomingMessage } from "node:http";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { processServerLogSink } from "../process-log-sink.js";
import { UNKNOWN_CORRELATION_ID, resolveCorrelationId } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { readSessionCookieObservation } from "./sessionCookie.js";
import type { AppSession, SessionAdmissionAuthority } from "./sessionRegistry.js";

/** Only a request sent during real input restarts an open window's quiet time (ADR-0141 D5). */
export function notePersonAction(
  deps: Pick<UiHandlerDeps, "codingAppSessionChannel">,
  req: IncomingMessage,
  sessionId: string,
): void {
  if (req.headers[CODING_APP_SESSION_PERSON_ACTION_HEADER] === "1")
    deps.codingAppSessionChannel?.browserApproval?.noteUse(sessionId);
}

/**
 * Resolve the request's app-session read authority, or `undefined` for every request that does not
 * present a valid session cookie. Fail-closed by construction: an absent channel (no composition)
 * grants nothing, exactly like an absent pairing port grants no session (ADR-0141 D2).
 */
export function resolveAppSessionReadAuthority(
  deps: Pick<UiHandlerDeps, "codingAppSessionChannel">,
  req: IncomingMessage,
  options?: { readonly refreshInactivity: boolean },
): AppSession | undefined {
  // No composed channel grants nothing, so nothing about the request is read or observed.
  const channel = deps.codingAppSessionChannel;
  if (channel === undefined) return undefined;
  const { cookieToken, ...observation } = readSessionCookieObservation(req);
  return channel.verifySession(
    cookieToken,
    { ...observation, correlationId: resolveCorrelationId(req) },
    options,
  );
}

const SESSION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.operation.state",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "coding-app-session.appSessionReadAuthority.logOperationState",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["acquired", "released"],
    },
    surface: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "grounded-chat",
        "desktop-chat",
        "streaming-chat",
        "git-description",
        "coding-run",
        "coding-run-admission",
        "unspecified",
      ],
    },
    releaseReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["settled", "aborted"],
    },
    concurrentOperations: { type: "integer", dataClass: "count", required: false },
    authorityState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["active", "unavailable", "unobserved"],
    },
    durationMs: { type: "integer", dataClass: "duration", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.operation.state.line"],
  releaseImpact: "patch",
});
interface OperationContext {
  readonly correlationId?: string | undefined;
  readonly surface?:
    | "grounded-chat"
    | "desktop-chat"
    | "streaming-chat"
    | "git-description"
    | "coding-run"
    | "coding-run-admission";
}
type OperationDeps = Pick<UiHandlerDeps, "codingAppSessionChannel" | "activityLog">;
function operationAuthorityState(
  observed: boolean,
  concurrentOperations: number | undefined,
): "active" | "unavailable" | "unobserved" {
  if (!observed) return "unobserved";
  return concurrentOperations === undefined ? "unavailable" : "active";
}
function logOperationState(
  deps: OperationDeps,
  token: string | undefined,
  context: OperationContext,
  phase: "acquired" | "released",
  durationMs: number,
  releaseReason?: "settled" | "aborted",
): void {
  const inspect = deps.codingAppSessionChannel?.inspectOperationCount;
  const concurrentOperations = inspect?.(token, {
    correlationId: context.correlationId ?? UNKNOWN_CORRELATION_ID,
    purpose: "operation",
  });
  const authorityState = operationAuthorityState(inspect !== undefined, concurrentOperations);
  const event = activityLogEvent(
    SESSION_OPERATION,
    { correlationId: context.correlationId ?? UNKNOWN_CORRELATION_ID, level: "info" },
    {
      phase,
      surface: context.surface ?? "unspecified",
      authorityState,
      durationMs,
      ...(concurrentOperations === undefined ? {} : { concurrentOperations }),
      ...(releaseReason === undefined ? {} : { releaseReason }),
      completeness: "complete",
      loss: "none",
    },
  );
  const fallbackSink = processServerLogSink();
  try {
    (deps.activityLog ?? fallbackSink).write(event);
  } catch {
    // The process logger safely delivers the same body-free state if an injected port fails.
    fallbackSink.write(event);
  }
}
/** Keep a valid existing session active only for this explicit request, including cancellation. */
export function beginAppSessionOperation(
  deps: OperationDeps,
  req: IncomingMessage | undefined,
  signal: AbortSignal,
  context: OperationContext = {},
): () => void {
  return tryBeginAppSessionOperation(deps, req, signal, context) ?? ((): void => undefined);
}

function tryBeginAppSessionOperation(
  deps: OperationDeps,
  req: IncomingMessage | undefined,
  signal: AbortSignal,
  context: OperationContext,
): (() => void) | undefined {
  if (req === undefined || deps.codingAppSessionChannel === undefined) return undefined;
  const { cookieToken: token, ...observation } = readSessionCookieObservation(req);
  const release = deps.codingAppSessionChannel.beginOperation(token, {
    ...observation,
    correlationId: context.correlationId ?? resolveCorrelationId(req),
    purpose: "operation",
    holdOnly: context.surface === "coding-run",
  });
  if (release === undefined) return undefined;
  const startedAt = performance.now();
  let released = false;
  const settle = (): void => {
    if (released) return;
    released = true;
    signal.removeEventListener("abort", settle);
    try {
      release();
    } finally {
      logOperationState(
        deps,
        token,
        context,
        "released",
        Math.max(0, Math.round(performance.now() - startedAt)),
        signal.aborted ? "aborted" : "settled",
      );
    }
  };
  let logged = false;
  try {
    logOperationState(deps, token, context, "acquired", 0);
    logged = true;
  } finally {
    if (!logged) release();
  }
  if (signal.aborted) settle();
  else signal.addEventListener("abort", settle, { once: true });
  return settle;
}

/** Protect the authenticated request during admission. The run takes over before this lease ends. */
export function beginAppSessionAdmission(
  deps: OperationDeps,
  req: IncomingMessage,
  abandoned: AbortSignal,
  correlationId: string | undefined,
): { readonly authority: SessionAdmissionAuthority; readonly release: () => void } | undefined {
  const { cookieToken, ...observation } = readSessionCookieObservation(req);
  const authority = deps.codingAppSessionChannel?.observeAdmissionAuthority?.(cookieToken, {
    ...observation,
    correlationId: correlationId ?? resolveCorrelationId(req),
    purpose: "operation",
  });
  if (authority === undefined || !authority.isCurrent() || abandoned.aborted) return undefined;
  const release = tryBeginAppSessionOperation(
    deps,
    req,
    AbortSignal.any([abandoned, authority.signal]),
    { correlationId, surface: "coding-run-admission" },
  );
  return release === undefined ? undefined : { authority, release };
}
