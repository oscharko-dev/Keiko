import type {
  EditorAgentGovernedAuthorityReference,
  GitDeliveryApprovalRequirement,
} from "@oscharko-dev/keiko-contracts";
import {
  isChatGitIndexOperation,
  type ChatGitIndexApprovalPreview,
  type ChatToolWriteApprovalView,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { codingWorkbenchPolicyEffectFor } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { GitStageCommand, GitUnstageCommand } from "@oscharko-dev/keiko-tools";
import type {
  ChatToolWriteActionIdentity,
  ChatWriteApprovalEntry,
} from "../atlassian/chatWriteApprovalState.js";
import {
  chatWriteApprovalTiming,
  createChatWriteApprovalOwner,
  type ChatWriteFacts,
} from "../chat-tool-approvals.js";
import { connectedRepositoryChatAuthority } from "../connected-folder-chat-authority.js";
import type { UiHandlerDeps } from "../deps.js";
import { chatGitIndexApprovalDigest } from "./chatGitIndexApprovalDigest.js";
import {
  DEFAULT_GIT_DELIVERY_APPROVAL_STORE,
  GIT_DELIVERY_LOCAL_OPERATOR_ID,
  type GitDeliveryApprovalBinding,
} from "./approvalStore.js";

type Current = ReturnType<typeof connectedRepositoryChatAuthority.resolve>;
type Envelope = Extract<Current, { ok: true }>["envelope"];
type Identity = ChatToolWriteActionIdentity & {
  readonly gitIndex: ChatGitIndexApprovalPreview;
  readonly requiresConfirmation: boolean;
};

function policy(
  { approval, gitIndexEffectAmbiguous }: ChatWriteApprovalEntry,
  envelope: Envelope,
): "allowed" | "review-required" | "denied" {
  if (
    !isChatGitIndexOperation(approval.operation) ||
    !envelope.connectorScopes.includes("source-control.write")
  )
    return "denied";
  if (gitIndexEffectAmbiguous === true) return "review-required";
  const effect = codingWorkbenchPolicyEffectFor(
    envelope.effectiveMode,
    "workspace-contained",
    "medium",
  );
  return effect === "approval-required" ? "review-required" : effect;
}

function pending(
  facts: ChatWriteFacts<Envelope>,
  authority: EditorAgentGovernedAuthorityReference,
  action: Identity,
  now: number,
): ChatWriteApprovalEntry {
  const { subject } = facts.envelope;
  const { requiresConfirmation, ...preview } = action;
  return {
    subject,
    authority,
    approvalProofDigest: null,
    ...(requiresConfirmation ? { gitIndexEffectAmbiguous: true } : {}),
    approval: {
      kind: "mcp-chat-write",
      chatId: subject.chatId,
      configurationDigest: subject.configurationDigest,
      ...preview,
      ...chatWriteApprovalTiming(facts, now),
    },
  };
}

const owner = createChatWriteApprovalOwner<UiHandlerDeps, Envelope, Identity>({
  resolve: connectedRepositoryChatAuthority.resolve,
  readCurrent: () => false,
  matchesEntry: (entry) =>
    entry.subject.kind === "connected-repository" &&
    entry.approval.kind === "mcp-chat-write" &&
    entry.approval.gitIndex !== undefined,
  policy,
  pending,
});

export const isCurrentChatGitWriteApproval = owner.isCurrent;

export type WaitForChatGitApproval = (
  view: ChatToolWriteApprovalView,
  signal: AbortSignal,
) => Promise<void>;

interface GitIndexApprovalOptions {
  readonly deps: UiHandlerDeps;
  readonly envelope: Envelope;
  readonly authority: EditorAgentGovernedAuthorityReference;
  readonly projectId: string;
  readonly command: GitStageCommand | GitUnstageCommand;
  readonly preview: Omit<ChatGitIndexApprovalPreview, "effectDigest">;
  readonly argumentsDigest: string;
  readonly invocationId: string;
  readonly correlationId: string;
  readonly current: () => boolean;
  readonly signal: AbortSignal;
  readonly wait: WaitForChatGitApproval;
  readonly requiresConfirmation: boolean;
}

interface GitIndexApproval {
  readonly approval: GitDeliveryApprovalRequirement;
  readonly current: () => boolean;
}

function projectApprovedGitIndex(
  binding: GitDeliveryApprovalBinding,
  expiresAt: number,
): GitDeliveryApprovalRequirement | undefined {
  const nowMs = Date.now();
  if (expiresAt <= nowMs) return undefined;
  const store = DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
  const issued = store.issue({
    binding,
    approvedByUserId: GIT_DELIVERY_LOCAL_OPERATOR_ID,
    nowMs,
    ttlMs: expiresAt - nowMs,
  });
  return store.consume({ binding, approval: issued.approval, nowMs });
}

function claimApprovedGitIndex(
  options: GitIndexApprovalOptions,
  action: Identity,
  binding: GitDeliveryApprovalBinding,
  view: ChatToolWriteApprovalView,
): GitIndexApproval | undefined {
  const { deps, envelope, authority, correlationId, current } = options;
  const registry = deps.atlassianActionApprovalRegistry;
  const entry = registry?.getChatWriteApproval(view.approvalId, correlationId);
  if (registry === undefined || entry === undefined || !current()) return undefined;
  if (!owner.isCurrent(deps, entry, new Date().toISOString(), correlationId)) return undefined;
  const claim = registry.claimChatWriteApproval(
    view.approvalId,
    envelope.subject,
    authority,
    action,
    correlationId,
  );
  if (!claim.ok) return undefined;
  const approval = projectApprovedGitIndex(binding, entry.approval.expiresAt);
  if (approval === undefined) return undefined;
  return {
    approval,
    current: () =>
      current() &&
      registry.isChatWriteClaimCurrent(
        claim.claim,
        envelope.subject,
        authority,
        action,
        correlationId,
      ),
  };
}

export async function approveChatGitIndex(
  options: GitIndexApprovalOptions,
): Promise<GitIndexApproval | undefined> {
  const { deps, envelope, authority, projectId, command, preview, invocationId, correlationId } =
    options;
  if (!options.current()) return undefined;
  const binding: GitDeliveryApprovalBinding = {
    projectId,
    operation: "local-mutation",
    command,
    runId: envelope.runId,
    envelopeDigest: authority.envelopeDigest,
  };
  const gitIndex = { ...preview, effectDigest: sha256Hex(canonicalise(binding)) };
  const action: Identity = {
    invocationId,
    operation: preview.operation,
    actionDigest: chatGitIndexApprovalDigest(options.argumentsDigest, gitIndex),
    gitIndex,
    requiresConfirmation: options.requiresConfirmation,
  };
  const decision = owner.request(
    deps,
    envelope.subject.chatId,
    authority,
    action,
    new Date().toISOString(),
    correlationId,
  );
  if (decision.kind === "allowed")
    return { approval: { required: false }, current: options.current };
  if (decision.kind === "denied" || decision.kind === "claimed") return undefined;
  if (decision.kind === "review-required") await options.wait(decision.approval, options.signal);
  return claimApprovedGitIndex(options, action, binding, decision.approval);
}
