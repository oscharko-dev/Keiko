// ADR-0141 (#4673): the bounded evidence path for a browser whose first pairing failed. Such a
// browser has no session, so the protected client-diagnostic ingest refuses it; this public route
// accepts exactly one closed failure kind under the pairing request's own correlation id and records
// one body-free line. It grants nothing, reads nothing else and is capped per minute.
import {
  activityLogEvent,
  ACTIVITY_LOG_ERROR_KINDS,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { readJsonRequestBodyOutcome } from "../bounded-request-body.js";
import { processServerLogSink } from "../process-log-sink.js";
import { errorBody } from "../route-error.js";
import type { RouteContext, RouteResult } from "../routes.js";

export const CODING_APP_SESSION_PAIRING_FAILURE_PATH =
  "/api/coding-workbench/app-session/pairing-failure";
/** At most this many failure lines per window; the rest are refused and never logged. */
export const PAIRING_FAILURE_REPORTS_PER_WINDOW = 8;
export const PAIRING_FAILURE_WINDOW_MS = 60_000;
const MAX_PAIRING_FAILURE_BODY_BYTES = 256;

const PAIRING_FAILURE_REPORTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.pairing.failure-reported",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.pairingFailureRoute.handleCodingAppSessionPairingFailure",
  fields: {
    reportedErrorKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ACTIVITY_LOG_ERROR_KINDS,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.pairing.failure-reported.kind"],
  releaseImpact: "patch",
});

interface ReportWindow {
  startedAt: number;
  count: number;
}

const windows = new WeakMap<UiHandlerDeps, ReportWindow>();

function admitReport(deps: UiHandlerDeps, now: number): boolean {
  const current = windows.get(deps);
  if (current === undefined || now - current.startedAt >= PAIRING_FAILURE_WINDOW_MS) {
    windows.set(deps, { startedAt: now, count: 1 });
    return true;
  }
  if (current.count >= PAIRING_FAILURE_REPORTS_PER_WINDOW) return false;
  current.count += 1;
  return true;
}

function isErrorKind(value: unknown): value is ActivityLogErrorKind {
  return (ACTIVITY_LOG_ERROR_KINDS as readonly unknown[]).includes(value);
}

/** POST /pairing-failure: one closed failure kind of a failed first pairing, nothing else. */
export async function handleCodingAppSessionPairingFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  // A body above the cap keeps the bounded parser's 413; a malformed or wider body is one plain 400.
  // Nothing of either is echoed or logged.
  // The tagged outcome keeps a parsed `status` field from impersonating the parser's refusal.
  const outcome = await readJsonRequestBodyOutcome(ctx.req, MAX_PAIRING_FAILURE_BODY_BYTES);
  if (outcome.kind === "rejected" && outcome.response.status === 413) {
    return {
      status: 413,
      body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
    };
  }
  const fields = outcome.kind === "parsed" ? Object.entries(outcome.value) : [];
  const errorKind: unknown =
    fields.length === 1 && fields[0]?.[0] === "errorKind" ? fields[0][1] : undefined;
  if (!isErrorKind(errorKind)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "Exactly one known errorKind is required."),
    };
  }
  if (!admitReport(deps, Date.now())) {
    return { status: 429, body: errorBody("RATE_LIMITED", "Too many pairing failure reports.") };
  }
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      PAIRING_FAILURE_REPORTED_OPERATION,
      { level: "warn", correlationId: correlationIdOrUnknown(ctx.correlationId), errorKind },
      { reportedErrorKind: errorKind },
    ),
  );
  return { status: 204, body: null };
}
