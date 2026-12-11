import type { IncomingMessage } from "node:http";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { isBffInternalDispatch } from "./bff-internal-dispatch.js";
import { resolveCorrelationId } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "./diagnostics-log.js";
import { processServerLogSink } from "./process-log-sink.js";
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

interface RouteIdentity {
  readonly authority?: RouteAuthority | undefined;
  readonly pattern: string;
}

type AuthorityDeps = Pick<UiHandlerDeps, "codingAppSessionChannel" | "activityLog" | "diagnostics">;

function refusalReason(
  deps: AuthorityDeps,
  req: IncomingMessage,
  route: RouteIdentity,
): RefusalReason | undefined {
  switch (route.authority) {
    // Bootstrap routes have their own proof protocol. Runtime handlers verify a run capability.
    case "public":
    case "runtime":
      return undefined;
    case "human":
      if (req.headers.authorization !== undefined) return "authorization-header-on-human-route";
      if (isBffInternalDispatch(req, route.pattern)) return undefined;
      return resolveAppSessionReadAuthority(deps, req, { refreshInactivity: false }) === undefined
        ? "missing-human-authority"
        : undefined;
    default:
      return "unclassified-route";
  }
}

/** Check a classified ingress before it dispatches to a browser handler. */
export function checkBffRouteAuthority(
  deps: AuthorityDeps,
  req: IncomingMessage,
  route: RouteIdentity,
): boolean {
  const reason = refusalReason(deps, req, route);
  if (reason === undefined) return true;
  const correlationId = resolveCorrelationId(req);
  const event = activityLogEvent(
    ROUTE_AUTHORITY_REFUSED,
    {
      correlationId,
      level: "warn",
      status: 401,
      errorKind: "authority-denied",
    },
    { routeTemplate: route.pattern, reason },
  );
  const fallback = processServerLogSink();
  try {
    (deps.activityLog ?? fallback).write(event);
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: ROUTE_AUTHORITY_REFUSED.op,
        source: "bff-route-authority.activity-log",
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
    fallback.write(event);
  }
  return false;
}
