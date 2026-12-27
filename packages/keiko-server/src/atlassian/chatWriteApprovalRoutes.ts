import type {
  ChatToolWriteApprovalDecision,
  ChatToolWriteApprovalView,
} from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "../deps.js";
import { bindChatReviewDecider } from "../chat-approval-continuation-state.js";
import { beginAppSessionOperation } from "../coding-app-session/appSessionReadAuthority.js";
import {
  getChatConsent,
  decideChatConsent,
  chatConsentFailure,
  type ChatConsentRouteOwner,
} from "./chatConsentRouteOwner.js";
import { validateChatToolWriteApprovalDecision } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { HumanRouteTableEntry, RouteContext, RouteResult } from "../routes.js";
import { isCurrentMcpChatWriteApproval } from "../mcp/mcpChatWriteApproval.js";
import { isCurrentJiraChatWriteApproval } from "./jiraChatWriteApproval.js";
import { isCurrentGitHubReviewApproval } from "../github/reviewApproval.js";
import { isCurrentChatGitWriteApproval } from "../gitDelivery/chatGitWriteApproval.js";
import {
  projectChatWriteApproval,
  recordWriteApproval,
  type ChatWriteApprovalEntry,
} from "./chatWriteApprovalState.js";
import { recordChatAuthorityResult } from "../editor/chatAuthorityActivity.js";

const OWNER: ChatConsentRouteOwner<ChatWriteApprovalEntry, ChatToolWriteApprovalDecision> = {
  phase: "write-approval",
  project: (entry, correlationId) => {
    recordWriteApproval({ kind: "chat-write", entry, correlationId }, 0);
    return projectChatWriteApproval(entry);
  },
  retained: (registry, id, correlation) => registry.getChatWriteApproval(id, correlation),
  isCurrent: (deps, entry, nowIso, correlationId): boolean => {
    if (entry.subject.kind === "github-pod")
      return isCurrentGitHubReviewApproval(deps, entry, nowIso, correlationId);
    if (entry.subject.kind === "connected-repository")
      return isCurrentChatGitWriteApproval(deps, entry, nowIso, correlationId);
    if (entry.subject.kind === "configured-mcp")
      return isCurrentMcpChatWriteApproval(deps, entry, nowIso, correlationId);
    return isCurrentJiraChatWriteApproval(deps, entry, nowIso, correlationId);
  },
  matchesDecision: (entry, value) => entry.approval.actionDigest === value.actionDigest,
  validate: validateChatToolWriteApprovalDecision,
};
export const handleGetChatWriteApproval = getChatConsent(OWNER);

/** Human-only decision: approval authorizes one exact effect; it does not dispatch that effect. */
export const handleDecideChatWriteApproval = decideChatConsent(
  OWNER,
  (parsed, ctx, deps): RouteResult => {
    const { entry, registry, nowIso, sessionId } = parsed;
    const excludedItemRefs = parsed.value.excludedItemRefs ?? [];
    const proof = sha256Hex(
      canonicalise({
        kind:
          entry.approval.kind === "mcp-chat-write"
            ? "mcp-chat-write-approval"
            : "jira-chat-write-approval",
        approvalId: entry.approval.approvalId,
        action: entry.approval,
        subject: entry.subject,
        authority: entry.authority,
        // The human's deselection is part of what was approved (#4178).
        ...(excludedItemRefs.length === 0 ? {} : { excludedItemRefs }),
        acceptedAt: nowIso,
      }),
    );
    const maker = bindDecisionMaker(ctx, deps, entry, sessionId);
    const result =
      parsed.value.decision === "approve"
        ? registry.acceptChatWriteApproval(
            entry.approval.approvalId,
            entry.subject,
            entry.authority,
            entry.approval,
            proof,
            ctx.correlationId,
            excludedItemRefs,
          )
        : registry.rejectChatWriteApproval(
            entry.approval.approvalId,
            entry.subject,
            entry.authority,
            entry.approval,
            ctx.correlationId,
          );
    if (!result.ok) return chatConsentFailure(ctx, OWNER.phase, 409);
    if (maker !== undefined) recordDecisionMaker(ctx, result.approval, maker);
    return { status: 200, body: { approval: result.approval } };
  },
);

/**
 * Binds the session about to decide, before the decision is stored, so a failure in between fails
 * closed. A repeated answer is replayed by the registry; only the one that is stored has a maker.
 * A decision the registry refuses leaves its session bound: the turn then also ends with it.
 */
function bindDecisionMaker(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  entry: ChatWriteApprovalEntry,
  sessionId: string | undefined,
): string | undefined {
  if (entry.approval.state !== "pending" || sessionId === undefined) return undefined;
  bindChatReviewDecider(deps.store, entry.approval.approvalId, sessionId, (signal) => ({
    live: (): boolean => deps.codingAppSessionChannel?.isSessionLive?.(sessionId) === true,
    release: beginAppSessionOperation(deps, ctx.req, signal, {
      correlationId: ctx.correlationId,
      surface: "streaming-chat",
    }),
  }));
  return sessionId;
}

function recordDecisionMaker(
  ctx: RouteContext,
  approval: ChatToolWriteApprovalView,
  sessionId: string,
): void {
  recordChatAuthorityResult(
    "write-approval",
    approval.state === "rejected" ? { ok: false, reason: "policy-denied" } : { ok: true },
    {
      approvalId: approval.approvalId,
      approvalState: approval.state,
      sessionDigest: sha256Hex(sessionId),
    },
    ctx.correlationId,
  );
}

// The cookie projection in `sessionCookie.ts` is exactly the prefix of these two routes.
export const CHAT_WRITE_APPROVAL_ROUTE_GROUP: readonly HumanRouteTableEntry[] = [
  {
    method: "GET",
    pattern: "/api/atlassian-connectors/chat-write-approval/:approvalId",
    handler: handleGetChatWriteApproval,
  },
  {
    method: "POST",
    pattern: "/api/atlassian-connectors/chat-write-approval/:approvalId",
    handler: handleDecideChatWriteApproval,
  },
];
