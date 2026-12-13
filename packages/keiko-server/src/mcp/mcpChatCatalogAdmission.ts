import { chatCapabilityMatches } from "../chat-tool-authority.js";
import {
  createChatToolAuthorityPort,
  renewRunningReadGrant,
  reserveChatToolInvocation,
} from "../chat-tool-approvals.js";
import type {
  ChatToolReadGrantView,
  ChatToolWriteApprovalView,
} from "@oscharko-dev/keiko-contracts";
import type { ToolAuthorityAvailability } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { CatalogToolBinderInput } from "../tool-catalog/catalogToolPorts.js";
import type {
  ChatWriteApprovalClaim,
  ChatToolWriteActionIdentity,
} from "../atlassian/chatWriteApprovalState.js";
import { sameWriteAction } from "../atlassian/chatWriteApprovalState.js";
import {
  resolveCurrentMcpChatAuthority,
  reserveCurrentMcpChatAuthority,
  requestMcpChatReadGrant,
  isCurrentMcpChatReadGrant,
  type McpChatAuthorityDeps,
} from "./mcpChatAuthority.js";
import {
  isCurrentMcpChatWriteApproval,
  requestMcpChatWriteApproval,
  requestMcpServerConfirmation,
} from "./mcpChatWriteApproval.js";
import { mcpServerConfirmationApprovalDigest } from "./mcpServerConfirmationDigest.js";
import type {
  ManagedMcpConfirmationAnswer,
  ManagedMcpConfirmationRequest,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type {
  McpChatCatalogAction,
  McpChatCatalogConsumer,
  McpChatCatalogContext,
  McpChatCatalogTool,
} from "./mcpChatCatalogConsumer.js";

export interface McpChatAdmissionOptions {
  readonly deps: McpChatAuthorityDeps;
  readonly context: () => McpChatCatalogContext;
  readonly tools: readonly McpChatCatalogTool[];
  readonly now: () => number;
  readonly requestReadConsent: (grant: ChatToolReadGrantView, signal: AbortSignal) => Promise<void>;
  readonly requestWriteConsent: (
    approval: ChatToolWriteApprovalView,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly reviewableWrite: (action: McpChatCatalogAction) => boolean;
  /**
   * The action's server retired (its tool list moved): a consent card still waiting ends, so a
   * write is never dispatched on a retired connection. Other servers' cards keep waiting.
   */
  readonly retired?: (serverName: string) => AbortSignal;
}
type Ports = Pick<CatalogToolBinderInput<McpChatCatalogConsumer>, "authorityPort" | "approvalPort">;
const DENIED = { ok: false, reason: "authority-invalid" } as const;
const REVIEW = { ok: false, reason: "approval-required" } as const;
const ALLOWED = { ok: true } as const;

export function mcpChatWriteAction(action: McpChatCatalogAction): ChatToolWriteActionIdentity {
  return {
    invocationId: action.actionId,
    operation: action.name,
    actionDigest: sha256Hex(
      canonicalise({
        operation: action.name,
        argumentsDigest: action.argumentsDigest,
      }),
    ),
  };
}
function currentFacts(
  options: McpChatAdmissionOptions,
): Extract<ReturnType<typeof resolveCurrentMcpChatAuthority>, { ok: true }> | undefined {
  const context = options.context();
  if (context.signal.aborted) return undefined;
  const current = resolveCurrentMcpChatAuthority(
    options.deps,
    context.chatId,
    context.authorityReference,
    new Date(options.now()).toISOString(),
    context.correlationId,
  );
  return current.ok &&
    current.envelope.expiresAt === context.authorityExpiresAt &&
    current.envelope.subject.configurationDigest === context.configurationDigest
    ? current
    : undefined;
}
function readPermission(options: McpChatAdmissionOptions): ToolAuthorityAvailability {
  const current = currentFacts(options);
  const registry = options.deps.atlassianActionApprovalRegistry;
  if (current === undefined || registry === undefined) return DENIED;
  const context = options.context();
  const entry = registry.findChatReadGrantForRequest(
    current.envelope.subject,
    context.authorityReference,
    context.correlationId,
  );
  if (entry === undefined || entry.grant.state === "pending") return REVIEW;
  return entry.grant.state === "granted" &&
    isCurrentMcpChatReadGrant(
      options.deps,
      entry,
      new Date(options.now()).toISOString(),
      context.correlationId,
    )
    ? ALLOWED
    : DENIED;
}
function writePermission(
  options: McpChatAdmissionOptions,
  action: McpChatCatalogAction,
  claim?: ChatWriteApprovalClaim,
): ToolAuthorityAvailability {
  const current = currentFacts(options);
  const registry = options.deps.atlassianActionApprovalRegistry;
  if (current === undefined || registry === undefined) return DENIED;
  if (current.envelope.effectiveMode === "autonomous-delivery") return ALLOWED;
  const context = options.context();
  const identity = mcpChatWriteAction(action);
  const entry = registry.findChatWriteApproval(
    current.envelope.subject,
    context.authorityReference,
    identity.invocationId,
    context.correlationId,
  );
  if (entry === undefined) return REVIEW;
  if (
    !sameWriteAction(entry.approval, identity) ||
    !isCurrentMcpChatWriteApproval(
      options.deps,
      entry,
      new Date(options.now()).toISOString(),
      context.correlationId,
    )
  )
    return DENIED;
  return grantedWritePermission(
    options,
    current.envelope.subject,
    identity,
    entry.approval.state,
    claim,
  );
}
function grantedWritePermission(
  options: McpChatAdmissionOptions,
  subject: Extract<
    ReturnType<typeof resolveCurrentMcpChatAuthority>,
    { ok: true }
  >["envelope"]["subject"],
  identity: ChatToolWriteActionIdentity,
  state: ChatToolWriteApprovalView["state"],
  claim: ChatWriteApprovalClaim | undefined,
): ToolAuthorityAvailability {
  if (state === "pending") return REVIEW;
  if (state === "approved") return ALLOWED;
  const context = options.context();
  return claim !== undefined &&
    options.deps.atlassianActionApprovalRegistry?.isChatWriteClaimCurrent(
      claim,
      subject,
      context.authorityReference,
      identity,
      context.correlationId,
    ) === true
    ? ALLOWED
    : DENIED;
}
function validAction(
  options: McpChatAdmissionOptions,
  capability: string | undefined,
  action: McpChatCatalogAction,
): boolean {
  const context = options.context();
  return (
    chatCapabilityMatches(context, capability) &&
    options.tools.some(
      (tool) =>
        tool.name === action.name &&
        tool.serverName === action.serverName &&
        tool.toolName === action.toolName &&
        tool.risk === action.risk,
    )
  );
}
function preview(
  options: McpChatAdmissionOptions,
  capability: string | undefined,
  action: McpChatCatalogAction,
  claim?: ChatWriteApprovalClaim,
): ToolAuthorityAvailability {
  if (!validAction(options, capability, action)) return DENIED;
  const read = readPermission(options);
  return read.ok && action.risk === "write" ? writePermission(options, action, claim) : read;
}
function reviewable(options: McpChatAdmissionOptions, action: McpChatCatalogAction): boolean {
  return action.risk === "read" || options.reviewableWrite(action);
}
/** A consent card waits for the turn and for its own server: a retired server's card ends. */
function consentSignal(
  options: McpChatAdmissionOptions,
  action: McpChatCatalogAction,
  context: McpChatCatalogContext,
): AbortSignal {
  const retired = options.retired?.(action.serverName);
  return retired === undefined ? context.signal : AbortSignal.any([context.signal, retired]);
}
async function requestConsent(
  options: McpChatAdmissionOptions,
  action: McpChatCatalogAction,
  context: McpChatCatalogContext,
): Promise<McpChatCatalogAction | undefined> {
  const permission = preview(options, context.authority, action);
  if (permission.ok) return action;
  const signal = consentSignal(options, action, context);
  if (permission.reason !== "approval-required" || !reviewable(options, action)) return undefined;
  const read = requestMcpChatReadGrant(
    options.deps,
    context.chatId,
    context.authorityReference,
    new Date(options.now()).toISOString(),
    context.correlationId,
  );
  if (read.kind === "denied") return undefined;
  if (read.kind === "review-required") await options.requestReadConsent(read.grant, signal);
  if (!readPermission(options).ok) return undefined;
  if (action.risk === "write") {
    const write = requestMcpChatWriteApproval(
      options.deps,
      context.chatId,
      context.authorityReference,
      mcpChatWriteAction(action),
      new Date(options.now()).toISOString(),
      context.correlationId,
    );
    if (write.kind === "review-required") await options.requestWriteConsent(write.approval, signal);
  }
  return preview(options, context.authority, action).ok ? action : undefined;
}
function claimWrite(
  options: McpChatAdmissionOptions,
  action: McpChatCatalogAction,
): { readonly ok: true; readonly claim?: ChatWriteApprovalClaim } | { readonly ok: false } {
  const current = currentFacts(options);
  const registry = options.deps.atlassianActionApprovalRegistry;
  if (current === undefined || registry === undefined) return { ok: false };
  if (current.envelope.effectiveMode === "autonomous-delivery") return { ok: true };
  const context = options.context();
  const identity = mcpChatWriteAction(action);
  const entry = registry.findChatWriteApproval(
    current.envelope.subject,
    context.authorityReference,
    identity.invocationId,
    context.correlationId,
  );
  if (entry === undefined || !writePermission(options, action).ok) return { ok: false };
  return registry.claimChatWriteApproval(
    entry.approval.approvalId,
    current.envelope.subject,
    context.authorityReference,
    identity,
    context.correlationId,
  );
}
/** Only the running invocation's guard renews, and only after the full current-state check passed. */
function keepReadGrantCurrent(options: McpChatAdmissionOptions): void {
  const current = currentFacts(options);
  if (current !== undefined)
    renewRunningReadGrant(
      options.deps.atlassianActionApprovalRegistry,
      current.envelope,
      options.context().authorityReference,
      options.now(),
      options.context().correlationId,
    );
}
/** How the person's decision on a server's question ends the server's confirmation request. */
function confirmationAnswer(
  options: McpChatAdmissionOptions,
  approval: ChatToolWriteApprovalView,
  identity: ChatToolWriteActionIdentity,
): ManagedMcpConfirmationAnswer {
  const context = options.context();
  const registry = options.deps.atlassianActionApprovalRegistry;
  const current = currentFacts(options);
  const retained = registry?.getChatWriteApproval(approval.approvalId, context.correlationId);
  if (retained?.approval.state === "rejected") return "decline";
  if (registry === undefined || current === undefined || retained?.approval.state !== "approved")
    return "cancel";
  const claimed = registry.claimChatWriteApproval(
    approval.approvalId,
    current.envelope.subject,
    context.authorityReference,
    identity,
    context.correlationId,
  );
  return claimed.ok ? "accept" : "cancel";
}
/**
 * The server asks the person before it writes. Its question is shown on a write card and only the
 * person's decision answers it; nothing here answers yes on its own.
 */
async function confirmWithPerson(
  options: McpChatAdmissionOptions,
  action: McpChatCatalogAction,
  request: ManagedMcpConfirmationRequest,
): Promise<ManagedMcpConfirmationAnswer> {
  const context = options.context();
  // The card's digest binds the question the person reads, not only the call it is about.
  const identity = {
    ...mcpChatWriteAction(action),
    actionDigest: mcpServerConfirmationApprovalDigest(
      action.name,
      action.argumentsDigest,
      request.message,
    ),
    serverConfirmation: { message: request.message },
  };
  const requested = requestMcpServerConfirmation(
    options.deps,
    context.chatId,
    context.authorityReference,
    identity,
    new Date(options.now()).toISOString(),
    context.correlationId,
  );
  // No card could be shown (no room, or the authority no longer allows one): nobody declined.
  if (requested.kind !== "review-required") return "cancel";
  await options.requestWriteConsent(requested.approval, request.signal);
  return request.signal.aborted
    ? "cancel"
    : confirmationAnswer(options, requested.approval, identity);
}
function guard(
  options: McpChatAdmissionOptions,
  capability: string | undefined,
  action: McpChatCatalogAction,
): McpChatCatalogConsumer["guard"] {
  let claim: ChatWriteApprovalClaim | undefined;
  const check = (): boolean => {
    const ok = preview(options, capability, action, claim).ok;
    if (ok) keepReadGrantCurrent(options);
    return ok;
  };
  return action.risk === "read"
    ? { check }
    : {
        check,
        write: {
          action,
          beforeMutation: (): boolean => {
            if (!check()) return false;
            const result = claimWrite(options, action);
            if (!result.ok) return false;
            claim = result.claim;
            return check();
          },
          // The server's question is the person's to answer in every mode. Approving the call on
          // Keiko's card does not answer it: that card never showed what the server says it is
          // about to write. The client asks once per call.
          // A call whose authority changed shows no card, and nobody declined: the answer is cancel.
          confirmServerRequest: async (request): Promise<ManagedMcpConfirmationAnswer> =>
            check() ? confirmWithPerson(options, action, request) : "cancel",
        },
      };
}
/** The existing binder owns schema checks, approval routing, budgets and exactly-once settlement. */
export function createMcpChatCatalogAdmission(options: McpChatAdmissionOptions): Ports {
  return {
    authorityPort: createChatToolAuthorityPort<McpChatCatalogConsumer, McpChatAdmissionOptions>(
      options,
      {
        preview,
        reviewable: reviewable,
        reserve: (current) => reserveChatToolInvocation(current, reserveCurrentMcpChatAuthority),
        guard: guard,
      },
    ),
    approvalPort: {
      available: () => true,
      request: (action, context) => requestConsent(options, action, context),
    },
  };
}
