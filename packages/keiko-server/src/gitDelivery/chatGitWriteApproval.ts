import type {
  EditorAgentGovernedAuthorityReference,
  GitDeliveryApprovalRequirement,
} from "@oscharko-dev/keiko-contracts";
import {
  isChatGitWriteOperation,
  type ChatGitWriteApprovalPreview,
  type ChatGitWriteOperation,
  type ChatToolWriteApprovalView,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import {
  codingWorkbenchPolicyEffectFor,
  type CodingWorkbenchApprovalRisk,
  type CodingWorkbenchMode,
  type CodingWorkbenchPolicyEffect,
  type CodingWorkbenchPolicyResourceScope,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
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
import { chatGitWriteApprovalDigest } from "./chatGitWriteApprovalDigest.js";
import {
  DEFAULT_GIT_DELIVERY_APPROVAL_STORE,
  GIT_DELIVERY_LOCAL_OPERATOR_ID,
  type GitDeliveryApprovalBinding,
} from "./approvalStore.js";

type Current = ReturnType<typeof connectedRepositoryChatAuthority.resolve>;
export type ChatGitWriteEnvelope = Extract<Current, { ok: true }>["envelope"];
type Identity = ChatToolWriteActionIdentity & { readonly gitWrite: ChatGitWriteApprovalPreview };

/**
 * Where each Chat Git write sits in the product-wide mode matrix (ADR-0138 D2). Index, branch and
 * initialization changes stay inside the workspace; fetch and pull reach the network, and pull
 * also rewrites the checkout; commit and push are delivery, which stays approval-gated in every
 * mode outside an accepted Code task.
 */
const MODE_SCOPE: Readonly<
  Record<
    ChatGitWriteOperation,
    readonly [CodingWorkbenchPolicyResourceScope, CodingWorkbenchApprovalRisk]
  >
> = {
  "git.stage": ["workspace-contained", "medium"],
  "git.unstage": ["workspace-contained", "medium"],
  "git.branch-create": ["workspace-contained", "medium"],
  "git.branch-switch": ["workspace-contained", "medium"],
  "git.init": ["workspace-contained", "medium"],
  "git.fetch": ["internet", "medium"],
  "git.pull": ["internet", "medium"],
  "git.commit": ["delivery", "high"],
  "git.push": ["delivery", "high"],
};

export function chatGitWriteEffect(
  mode: CodingWorkbenchMode,
  operation: ChatGitWriteOperation,
): CodingWorkbenchPolicyEffect {
  const [scope, risk] = MODE_SCOPE[operation];
  return codingWorkbenchPolicyEffectFor(mode, scope, risk);
}

function policy(
  { approval }: ChatWriteApprovalEntry,
  envelope: ChatGitWriteEnvelope,
): "allowed" | "review-required" | "denied" {
  if (
    !isChatGitWriteOperation(approval.operation) ||
    !envelope.connectorScopes.includes("source-control.write")
  )
    return "denied";
  const effect = chatGitWriteEffect(envelope.effectiveMode, approval.operation);
  return effect === "approval-required" ? "review-required" : effect;
}

function pending(
  facts: ChatWriteFacts<ChatGitWriteEnvelope>,
  authority: EditorAgentGovernedAuthorityReference,
  action: Identity,
  now: number,
): ChatWriteApprovalEntry {
  const { subject } = facts.envelope;
  return {
    subject,
    authority,
    approvalProofDigest: null,
    approval: {
      kind: "mcp-chat-write",
      chatId: subject.chatId,
      configurationDigest: subject.configurationDigest,
      ...action,
      ...chatWriteApprovalTiming(facts, now),
    },
  };
}

const owner = createChatWriteApprovalOwner<UiHandlerDeps, ChatGitWriteEnvelope, Identity>({
  resolve: connectedRepositoryChatAuthority.resolve,
  readCurrent: () => false,
  matchesEntry: (entry) =>
    entry.subject.kind === "connected-repository" &&
    entry.approval.kind === "mcp-chat-write" &&
    entry.approval.gitWrite !== undefined,
  policy,
  pending,
});

export const isCurrentChatGitWriteApproval = owner.isCurrent;

export type WaitForChatGitApproval = (
  view: ChatToolWriteApprovalView,
  signal: AbortSignal,
) => Promise<void>;

export interface GitWriteApprovalOptions {
  readonly deps: UiHandlerDeps;
  readonly envelope: ChatGitWriteEnvelope;
  readonly authority: EditorAgentGovernedAuthorityReference;
  /** One binding for each governed Git Delivery step the write runs; none for initialization. */
  readonly bindings: readonly GitDeliveryApprovalBinding[];
  readonly preview: Omit<ChatGitWriteApprovalPreview, "effectDigest">;
  readonly argumentsDigest: string;
  readonly invocationId: string;
  readonly correlationId: string;
  readonly current: () => boolean;
  readonly signal: AbortSignal;
  readonly wait: WaitForChatGitApproval;
}

export interface GitWriteApproval {
  /** In binding order: the redeemed claim of each step, or none when the mode allows the write. */
  readonly approvals: readonly GitDeliveryApprovalRequirement[];
  readonly current: () => boolean;
}

function projectApproved(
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

function claimApproved(
  options: GitWriteApprovalOptions,
  action: Identity,
  view: ChatToolWriteApprovalView,
): GitWriteApproval | undefined {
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
  const approvals: GitDeliveryApprovalRequirement[] = [];
  for (const binding of options.bindings) {
    const approval = projectApproved(binding, entry.approval.expiresAt);
    if (approval === undefined) return undefined;
    approvals.push(approval);
  }
  return {
    approvals,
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

/**
 * Decides one repository-bound Chat Git write under the Chat's current mode: allowed at once,
 * after the person's decision, or refused. The effect digest binds every governed step the write
 * runs, so an approval covers exactly the reviewed effect and nothing else.
 */
export async function approveChatGitWrite(
  options: GitWriteApprovalOptions,
): Promise<GitWriteApproval | undefined> {
  const { deps, envelope, authority, preview, invocationId, correlationId } = options;
  if (!options.current()) return undefined;
  const effect = { bindings: options.bindings, preview };
  const gitWrite = { ...preview, effectDigest: sha256Hex(canonicalise(effect)) };
  const action: Identity = {
    invocationId,
    operation: preview.operation,
    actionDigest: chatGitWriteApprovalDigest(options.argumentsDigest, gitWrite),
    gitWrite,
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
    return {
      approvals: options.bindings.map(() => ({ required: false })),
      current: options.current,
    };
  if (decision.kind === "denied" || decision.kind === "claimed") return undefined;
  if (decision.kind === "review-required") await options.wait(decision.approval, options.signal);
  return claimApproved(options, action, decision.approval);
}
