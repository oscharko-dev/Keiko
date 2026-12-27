import { isSafeAtlassianIdentifier } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { UiHandlerDeps } from "../deps.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { readJsonObject } from "../files.js";
import { errorBody } from "../route-error.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { recordChatAuthorityResult } from "../editor/chatAuthorityActivity.js";
import type { AtlassianActionApprovalRegistry } from "./actionApprovals.js";
import { chatApprovalDecisionIsLive } from "../chat-approval-continuation-state.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";

type ConsentPhase = "read-grant" | "write-approval";
export interface ChatConsentRouteOwner<Entry, Decision> {
  readonly phase: ConsentPhase;
  readonly project: (entry: Entry, correlationId: string) => unknown;
  readonly retained: (
    registry: AtlassianActionApprovalRegistry,
    id: string,
    correlationId: string,
  ) => Entry | undefined;
  readonly isCurrent: (
    deps: UiHandlerDeps,
    entry: Entry,
    nowIso: string,
    correlationId: string,
  ) => boolean;
  readonly matchesDecision: (entry: Entry, value: Decision) => boolean;
  readonly validate: (
    value: unknown,
  ) => { readonly ok: true; readonly value: Decision } | { readonly ok: false };
}
interface CurrentConsent<Entry> {
  readonly entry: Entry;
  readonly registry: AtlassianActionApprovalRegistry;
  /** The caller admitted to a retained review, where the check had one to admit. */
  readonly sessionId?: string | undefined;
}
const FAILURES = {
  "read-grant": {
    code: "CHAT_READ_CONSENT_UNAVAILABLE",
    message: "The Chat read consent is not available for this request.",
  },
  "write-approval": {
    code: "CHAT_WRITE_APPROVAL_UNAVAILABLE",
    message: "The Chat write approval is not available for this request.",
  },
} as const;

export function chatConsentFailure(
  ctx: RouteContext,
  phase: ConsentPhase,
  status: 400 | 404 | 409 | 413,
): RouteResult {
  recordChatAuthorityResult(
    phase,
    { ok: false, reason: "invalid" },
    phase === "read-grant"
      ? { grantId: ctx.params.approvalId }
      : { approvalId: ctx.params.approvalId },
    ctx.correlationId,
  );
  let code: string = FAILURES[phase].code;
  if (status === 400) code = "VALIDATION_FAILED";
  else if (status === 413) code = "PAYLOAD_TOO_LARGE";
  return { status, body: errorBody(code, FAILURES[phase].message, ctx.correlationId) };
}

export function currentChatConsent<Entry, Decision>(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  owner: ChatConsentRouteOwner<Entry, Decision>,
  nowIso: string,
  observe = false,
): CurrentConsent<Entry> | undefined {
  const id = ctx.params.approvalId;
  const registry = deps.atlassianActionApprovalRegistry;
  if (registry === undefined || !isSafeAtlassianIdentifier(id)) return undefined;
  const correlation = correlationIdOrUnknown(ctx.correlationId);
  const entry = owner.retained(registry, id, correlation);
  if (entry === undefined || !owner.isCurrent(deps, entry, nowIso, correlation)) return undefined;
  // Resolve the retained worker's session last, after current-state observation and body reads.
  let sessionId: string | undefined;
  if (
    owner.phase === "write-approval" &&
    !chatApprovalDecisionIsLive(
      deps.store,
      id,
      () => {
        const caller = resolveAppSessionReadAuthority(deps, ctx.req);
        sessionId = caller?.sessionId;
        return caller;
      },
      observe,
    )
  )
    return undefined;
  return { entry, registry, sessionId };
}

export function getChatConsent<Entry, Decision>(
  owner: ChatConsentRouteOwner<Entry, Decision>,
): (ctx: RouteContext, deps: UiHandlerDeps) => RouteResult {
  return (ctx, deps): RouteResult => {
    const current = currentChatConsent(ctx, deps, owner, new Date().toISOString(), true);
    if (current === undefined) return chatConsentFailure(ctx, owner.phase, 404);
    return {
      status: 200,
      body: { approval: owner.project(current.entry, correlationIdOrUnknown(ctx.correlationId)) },
    };
  };
}

/** The common body boundary always resolves custody/authority after awaiting all input bytes. */
export async function readCurrentChatDecision<Entry, Decision>(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  owner: ChatConsentRouteOwner<Entry, Decision>,
): Promise<
  | {
      readonly ok: true;
      readonly entry: Entry;
      readonly registry: AtlassianActionApprovalRegistry;
      readonly value: Decision;
      readonly nowIso: string;
      /** The app session that decides, so the decision is recorded with its maker. */
      readonly sessionId: string | undefined;
    }
  | { readonly ok: false; readonly response: RouteResult }
> {
  const body = await readJsonObject(ctx.req, 4096);
  if (body.status === 413)
    return { ok: false, response: chatConsentFailure(ctx, owner.phase, 413) };
  const parsed = owner.validate(body);
  if (!parsed.ok) return { ok: false, response: chatConsentFailure(ctx, owner.phase, 400) };
  const nowIso = new Date().toISOString();
  const current = currentChatConsent(ctx, deps, owner, nowIso);
  if (current === undefined)
    return { ok: false, response: chatConsentFailure(ctx, owner.phase, 404) };
  // A retained review names the very caller that was admitted; no second resolution can differ.
  const sessionId = current.sessionId ?? resolveAppSessionReadAuthority(deps, ctx.req)?.sessionId;
  return { ok: true, ...current, value: parsed.value, nowIso, sessionId };
}

/** Both decision endpoints share parsing, custody and current-authority revalidation. */
export function decideChatConsent<Entry, Decision>(
  owner: ChatConsentRouteOwner<Entry, Decision>,
  decide: (
    current: CurrentConsent<Entry> & {
      readonly value: Decision;
      readonly nowIso: string;
      readonly sessionId: string | undefined;
    },
    ctx: RouteContext,
    deps: UiHandlerDeps,
  ) => RouteResult,
): (ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult> {
  return async (ctx, deps): Promise<RouteResult> => {
    const parsed = await readCurrentChatDecision(ctx, deps, owner);
    if (!parsed.ok) return parsed.response;
    return owner.matchesDecision(parsed.entry, parsed.value)
      ? decide(parsed, ctx, deps)
      : chatConsentFailure(ctx, owner.phase, 409);
  };
}
