import { createHash } from "node:crypto";
import {
  isBrowserApprovalId,
  type BrowserApprovalManagementSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { UiHandlerDeps } from "../deps.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { RouteContext, RouteDefinition, RouteResult } from "../routes.js";
import { readPairingBody } from "./codingAppSessionRoutes.js";
import { classifyReconnect, type SessionReconnectKind } from "./sessionChannel.js";
import type { BrowserApprovalService } from "./browserApproval.js";
import {
  readNamedCookie,
  readSessionCookie,
  serializeRenewalCookie,
  requestIsSecure,
  requestOrigin,
  serializeSessionCookies,
} from "./sessionCookie.js";
import { WINDOW_RENEWAL_COOKIE_MAX_AGE_SECONDS } from "./windowGrants.js";

const APPROVAL_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.browser-approval.state",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.browserApprovalRoutes.recordApproval",
  fields: {
    sessionCount: { type: "integer", dataClass: "count", required: true },
    pendingRequestCount: { type: "integer", dataClass: "count", required: false },
    sessionApprovalCount: { type: "integer", dataClass: "count", required: false },
    rememberedApprovalCount: { type: "integer", dataClass: "count", required: false },
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["request", "approve", "challenge", "prove", "revoke", "inspect"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["pending", "challenge", "active", "accepted", "unavailable"],
    },
    // Only on `prove`: how the issued session relates to the credential the browser presented, so a
    // remembered browser renewing after a server restart reads `after-restart` (#4370).
    reconnect: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["no-credential", "live-credential", "ended-credential", "after-restart"],
    },
    // Only on `inspect`: whether the polling browser presented a session at all, so an
    // `unavailable` read from a browser that never connected is told apart from a refused session.
    reader: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["without-session", "with-session"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.browser-approval.state.line"],
  releaseImpact: "patch",
});

type ApprovalAction = "request" | "approve" | "challenge" | "prove" | "revoke" | "inspect";
type ApprovalOutcome = "pending" | "challenge" | "active" | "accepted" | "unavailable";
const UNAVAILABLE = { state: "unavailable" } as const;
const PRIVATE_HEADERS = { "Cache-Control": "no-store" } as const;

function recordApproval(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  action: ApprovalAction,
  outcome: ApprovalOutcome,
  snapshot?: BrowserApprovalManagementSnapshot,
  reconnect?: SessionReconnectKind,
  reader?: "without-session" | "with-session",
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      APPROVAL_OPERATION,
      { level: "info", correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        action,
        outcome,
        sessionCount: deps.codingAppSessionChannel?.sessionCount() ?? 0,
        ...(reconnect === undefined ? {} : { reconnect }),
        ...(reader === undefined ? {} : { reader }),
        ...(snapshot === undefined
          ? {}
          : {
              pendingRequestCount: snapshot.requests.length,
              sessionApprovalCount: snapshot.approvals.filter((approval) => !approval.remembered)
                .length,
              rememberedApprovalCount: snapshot.approvals.filter((approval) => approval.remembered)
                .length,
            }),
      },
    ),
  );
}

async function handleRequest(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  const origin = requestOrigin(ctx.req);
  const body = await readPairingBody(ctx.req);
  const result =
    origin === undefined
      ? UNAVAILABLE
      : (deps.codingAppSessionChannel?.browserApproval?.request(body, origin) ?? UNAVAILABLE);
  recordApproval(ctx, deps, "request", result.state);
  return { status: 200, body: result, headers: PRIVATE_HEADERS };
}

// `inspect` is a poll, not a transition: every open page reads it on a timer, so a line per read
// buries the real changes (lab O-9: `unavailable` and `accepted` alternated about every 30 s because
// a connected page and a browser without a session both polled). One line is written per distinct
// credential and each time what that credential sees changes; the memory is process-local and bounded.
const MAX_REMEMBERED_INSPECTORS = 32;
const lastInspection = new WeakMap<object, Map<string, string>>();

function inspectionChanged(deps: UiHandlerDeps, cookie: string | undefined, seen: string): boolean {
  const owner: object = deps.codingAppSessionChannel ?? deps;
  let remembered = lastInspection.get(owner);
  if (remembered === undefined) {
    remembered = new Map();
    lastInspection.set(owner, remembered);
  }
  const key =
    cookie === undefined ? "absent" : createHash("sha256").update(cookie).digest("base64url");
  if (remembered.get(key) === seen) return false;
  remembered.delete(key);
  remembered.set(key, seen);
  if (remembered.size > MAX_REMEMBERED_INSPECTORS) {
    const oldest = remembered.keys().next();
    if (oldest.done !== true) remembered.delete(oldest.value);
  }
  return true;
}

function inspectionSignature(
  deps: UiHandlerDeps,
  snapshot: BrowserApprovalManagementSnapshot | undefined,
): string {
  return JSON.stringify([
    snapshot === undefined,
    snapshot?.requests.length,
    snapshot?.approvals.map((approval) => approval.remembered),
    deps.codingAppSessionChannel?.sessionCount() ?? 0,
  ]);
}

function handleInspect(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const cookie = readSessionCookie(ctx.req);
  const snapshot = deps.codingAppSessionChannel?.browserApproval?.snapshot(cookie, {
    correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    purpose: "inspection",
  });
  if (inspectionChanged(deps, cookie, inspectionSignature(deps, snapshot)))
    recordApproval(
      ctx,
      deps,
      "inspect",
      snapshot === undefined ? "unavailable" : "accepted",
      snapshot,
      undefined,
      cookie === undefined ? "without-session" : "with-session",
    );
  return {
    status: 200,
    body: snapshot === undefined ? UNAVAILABLE : { state: "active", ...snapshot },
    headers: PRIVATE_HEADERS,
  };
}

async function handleApprove(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  const body = await readPairingBody(ctx.req);
  const accepted =
    requestOrigin(ctx.req) !== undefined &&
    deps.codingAppSessionChannel?.browserApproval?.approve(readSessionCookie(ctx.req), body, {
      correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    }) === true;
  recordApproval(ctx, deps, "approve", accepted ? "accepted" : "unavailable");
  return {
    status: 200,
    body: accepted ? { state: "accepted" } : UNAVAILABLE,
    headers: PRIVATE_HEADERS,
  };
}

async function handleChallenge(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  const origin = requestOrigin(ctx.req);
  const body = await readPairingBody(ctx.req);
  const result =
    origin === undefined
      ? UNAVAILABLE
      : (deps.codingAppSessionChannel?.browserApproval?.challenge(body, origin) ?? UNAVAILABLE);
  recordApproval(ctx, deps, "challenge", result.state);
  return { status: 200, body: result, headers: PRIVATE_HEADERS };
}

function proofOutcome(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  origin: string | undefined,
  body: unknown,
): {
  readonly result: ReturnType<BrowserApprovalService["prove"]> | typeof UNAVAILABLE;
  readonly reconnect: SessionReconnectKind | undefined;
} {
  const channel = deps.codingAppSessionChannel;
  // Classified before the proof mints a session: the mint itself counts as the process's first issuance.
  const standing = channel?.proofStanding?.(readSessionCookie(ctx.req));
  const result =
    origin === undefined
      ? UNAVAILABLE
      : (channel?.browserApproval?.prove(
          body,
          origin,
          ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
          {
            session: readSessionCookie(ctx.req),
            named: (name) => readNamedCookie(ctx.req, name),
          },
        ) ?? UNAVAILABLE);
  return {
    result,
    reconnect: standing === undefined ? undefined : classifyReconnect(standing),
  };
}

function provedCookies(
  secure: boolean,
  result: Extract<ReturnType<BrowserApprovalService["prove"]>, { readonly state: "active" }>,
): readonly string[] {
  const session = serializeSessionCookies(result.mint.cookieToken, {
    secure,
    maxAgeSeconds: result.maxAgeSeconds,
  });
  if (result.windowRenewal === undefined) return session;
  const renewal = serializeRenewalCookie(result.windowRenewal, {
    secure,
    maxAgeSeconds: WINDOW_RENEWAL_COOKIE_MAX_AGE_SECONDS,
  });
  return [...session, renewal];
}

async function handleProof(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  const body = await readPairingBody(ctx.req);
  const { result, reconnect } = proofOutcome(ctx, deps, requestOrigin(ctx.req), body);
  recordApproval(
    ctx,
    deps,
    "prove",
    result.state,
    undefined,
    result.state === "active" ? reconnect : undefined,
  );
  if (result.state !== "active")
    return { status: 200, body: UNAVAILABLE, headers: PRIVATE_HEADERS };
  return {
    status: 200,
    body: {
      state: "active",
      ...(result.approval === undefined ? {} : { approval: result.approval }),
    },
    headers: {
      ...PRIVATE_HEADERS,
      "Set-Cookie": provedCookies(requestIsSecure(ctx.req), result),
    },
  };
}

async function handleRevoke(ctx: RouteContext, deps: UiHandlerDeps): Promise<RouteResult> {
  const body = await readPairingBody(ctx.req);
  const accepted =
    requestOrigin(ctx.req) !== undefined &&
    isBrowserApprovalId(body) &&
    deps.codingAppSessionChannel?.browserApproval?.revoke(readSessionCookie(ctx.req), body, {
      correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    }) === true;
  recordApproval(ctx, deps, "revoke", accepted ? "accepted" : "unavailable");
  return {
    status: 200,
    body: accepted ? { state: "accepted" } : UNAVAILABLE,
    headers: PRIVATE_HEADERS,
  };
}

export const BROWSER_APPROVAL_ROUTES: readonly RouteDefinition[] = [
  {
    authority: "public",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/browser/request",
    handler: handleRequest,
  },
  {
    authority: "public",
    method: "GET",
    pattern: "/api/coding-workbench/app-session/browser",
    handler: handleInspect,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/browser/approve",
    handler: handleApprove,
  },
  {
    authority: "public",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/browser/challenge",
    handler: handleChallenge,
  },
  {
    authority: "public",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/browser/prove",
    handler: handleProof,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/coding-workbench/app-session/browser/revoke",
    handler: handleRevoke,
  },
];
