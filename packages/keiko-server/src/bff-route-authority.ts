import type { IncomingMessage } from "node:http";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  notePersonAction,
  resolveAppSessionReadAuthority,
} from "./coding-app-session/appSessionReadAuthority.js";
import { isBffInternalDispatch } from "./bff-internal-dispatch.js";
import { isOperatorCapabilityRequest } from "./operator-capability.js";
import { resolveCorrelationId } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import { processServerLogSink } from "./process-log-sink.js";
import { bindRequestStreamAuthority } from "./sse-write.js";
import type { RouteAuthority } from "./routes.js";

const REFUSAL_REASONS = [
  "missing-human-authority",
  "authorization-header-on-human-route",
  "unclassified-route",
] as const;

type RefusalReason = (typeof REFUSAL_REASONS)[number];

const ROUTE_AUTHORITY_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "bff.route-authority.refused",
  category: "http",
  owner: "keiko-server",
  emitter: "bff-route-authority.checkBffRouteAuthority",
  fields: {
    routeTemplate: { type: "string", dataClass: "opaque-id", maxLength: 8192, required: true },
    reason: { type: "string", dataClass: "closed-enum", values: REFUSAL_REASONS, required: true },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["bff.route-authority.refused.line"],
  releaseImpact: "patch",
});

const INTERNAL_DISPATCH_METHODS = ["GET", "POST"] as const;

// An admitted call of the BFF's own Editor agent client: recorded apart from paired browser
// traffic, body-free, so a reader of the log can tell who exercised a human route.
const ROUTE_AUTHORITY_INTERNAL_DISPATCH = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "bff.route-authority.internal-dispatch",
  category: "security",
  owner: "keiko-server",
  emitter: "bff-route-authority.recordInternalDispatch",
  fields: {
    routeTemplate: { type: "string", dataClass: "opaque-id", maxLength: 8192, required: true },
    method: {
      type: "string",
      dataClass: "closed-enum",
      values: INTERNAL_DISPATCH_METHODS,
      required: true,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["bff.route-authority.internal-dispatch.line"],
  releaseImpact: "patch",
});

// An admitted `keiko task-workspace` call carrying the operator capability: recorded apart from
// paired browser traffic, body-free.
const ROUTE_AUTHORITY_OPERATOR_CAPABILITY = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "bff.route-authority.operator-capability",
  category: "security",
  owner: "keiko-server",
  emitter: "bff-route-authority.recordOperatorCapability",
  fields: {
    routeTemplate: { type: "string", dataClass: "opaque-id", maxLength: 8192, required: true },
    method: {
      type: "string",
      dataClass: "closed-enum",
      values: INTERNAL_DISPATCH_METHODS,
      required: true,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["bff.route-authority.operator-capability.line"],
  releaseImpact: "patch",
});

type InternalDispatchMethod = (typeof INTERNAL_DISPATCH_METHODS)[number];

function isInternalDispatchMethod(method: string): method is InternalDispatchMethod {
  return (INTERNAL_DISPATCH_METHODS as readonly string[]).includes(method);
}

interface RouteIdentity {
  readonly authority?: RouteAuthority | undefined;
  readonly pattern: string;
}

type AuthorityDeps = Pick<
  UiHandlerDeps,
  "codingAppSessionChannel" | "activityLog" | "diagnostics" | "operatorCapability"
>;

type Admission = RefusalReason | "admitted" | "internal-dispatch" | "operator-capability";

function admission(deps: AuthorityDeps, req: IncomingMessage, route: RouteIdentity): Admission {
  switch (route.authority) {
    // Bootstrap routes have their own proof protocol. Runtime handlers verify a run capability.
    case "public":
    case "runtime":
      return "admitted";
    case "human":
      if (req.headers.authorization !== undefined) return "authorization-header-on-human-route";
      if (isBffInternalDispatch(req, route.pattern)) return "internal-dispatch";
      if (isOperatorCapabilityRequest(req, route.pattern, deps.operatorCapability))
        return "operator-capability";
      return admitHumanSession(deps, req);
    default:
      return "unclassified-route";
  }
}

// A human request is admitted on its live browser session, and anything long-lived it opens stays
// bound to that exact session and proof generation (sse-write.ts): a sign-out, an expiry or a
// rotation of the admitted proof ends it, never only the admission moment.
function admitHumanSession(deps: AuthorityDeps, req: IncomingMessage): Admission {
  const session = resolveAppSessionReadAuthority(deps, req, { refreshInactivity: false });
  if (session === undefined) return "missing-human-authority";
  notePersonAction(deps, req, session.sessionId);
  const isSessionLive = deps.codingAppSessionChannel?.isSessionLive;
  if (isSessionLive !== undefined) {
    bindRequestStreamAuthority(
      req,
      () => isSessionLive(session.sessionId, session.rotationCount),
      session.sessionId,
      () =>
        deps.codingAppSessionChannel?.sessionRanOut?.(session.sessionId, session.rotationCount) ===
        true,
    );
  }
  return "admitted";
}

function writeAuthorityEvent(
  deps: AuthorityDeps,
  correlationId: string,
  event: ReturnType<typeof activityLogEvent>,
): void {
  const fallback = processServerLogSink();
  try {
    (deps.activityLog ?? fallback).write(event);
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: event.op,
        source: "bff-route-authority.activity-log",
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
    fallback.write(event);
  }
}

function recordInternalDispatch(
  deps: AuthorityDeps,
  req: IncomingMessage,
  route: RouteIdentity,
): void {
  const method = (req.method ?? "GET").toUpperCase();
  if (!isInternalDispatchMethod(method)) return;
  const correlationId = resolveCorrelationId(req);
  writeAuthorityEvent(
    deps,
    correlationId,
    activityLogEvent(
      ROUTE_AUTHORITY_INTERNAL_DISPATCH,
      { correlationId, level: "info" },
      { routeTemplate: route.pattern, method },
    ),
  );
}

function recordOperatorCapability(
  deps: AuthorityDeps,
  req: IncomingMessage,
  route: RouteIdentity,
): void {
  const method = (req.method ?? "GET").toUpperCase();
  if (!isInternalDispatchMethod(method)) return;
  const correlationId = resolveCorrelationId(req);
  writeAuthorityEvent(
    deps,
    correlationId,
    activityLogEvent(
      ROUTE_AUTHORITY_OPERATOR_CAPABILITY,
      { correlationId, level: "info" },
      { routeTemplate: route.pattern, method },
    ),
  );
}

/** Check a classified ingress before it dispatches to a browser handler. */
export function checkBffRouteAuthority(
  deps: AuthorityDeps,
  req: IncomingMessage,
  route: RouteIdentity,
): boolean {
  const reason = admission(deps, req, route);
  if (reason === "admitted") return true;
  if (reason === "internal-dispatch") {
    recordInternalDispatch(deps, req, route);
    return true;
  }
  if (reason === "operator-capability") {
    recordOperatorCapability(deps, req, route);
    return true;
  }
  const correlationId = resolveCorrelationId(req);
  writeAuthorityEvent(
    deps,
    correlationId,
    activityLogEvent(
      ROUTE_AUTHORITY_REFUSED,
      {
        correlationId,
        level: "warn",
        status: 401,
        errorKind: "authority-denied",
      },
      { routeTemplate: route.pattern, reason },
    ),
  );
  return false;
}
