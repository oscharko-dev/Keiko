import {
  chatWriteApprovalTiming,
  createChatWriteApprovalOwner,
  type ChatWriteFacts,
  type ChatToolWriteApprovalAdmission,
} from "../chat-tool-approvals.js";
import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import type { McpServerConfirmationPreview } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { codingWorkbenchPolicyEffectFor } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  type ChatToolWriteActionIdentity,
  type ChatWriteApprovalEntry,
} from "../atlassian/chatWriteApprovalState.js";
import {
  isCurrentMcpChatReadGrant,
  resolveCurrentMcpChatAuthority,
  type McpChatAuthorityDeps,
  type McpChatAuthorityEnvelope,
} from "./mcpChatAuthority.js";

type WriteFacts = ChatWriteFacts<McpChatAuthorityEnvelope>;
export type McpChatWriteApprovalAdmission = ChatToolWriteApprovalAdmission;

function pending(
  facts: WriteFacts,
  authority: EditorAgentGovernedAuthorityReference,
  action: ChatToolWriteActionIdentity,
  now: number,
): ChatWriteApprovalEntry {
  return {
    subject: facts.envelope.subject,
    authority,
    approvalProofDigest: null,
    approval: {
      kind: "mcp-chat-write",
      chatId: facts.envelope.subject.chatId,
      configurationDigest: facts.envelope.subject.configurationDigest,
      ...action,
      ...chatWriteApprovalTiming(facts, now),
    },
  };
}
function modePolicy(envelope: McpChatAuthorityEnvelope): "allowed" | "review-required" | "denied" {
  const effect = codingWorkbenchPolicyEffectFor(envelope.effectiveMode, "internet", "medium");
  if (effect === "allowed") return "allowed";
  return effect === "approval-required" ? "review-required" : "denied";
}
const owner = createChatWriteApprovalOwner<
  McpChatAuthorityDeps,
  McpChatAuthorityEnvelope,
  ChatToolWriteActionIdentity
>({
  resolve: resolveCurrentMcpChatAuthority,
  readCurrent: isCurrentMcpChatReadGrant,
  matchesEntry: (entry) =>
    entry.approval.kind === "mcp-chat-write" && entry.subject.kind === "configured-mcp",
  policy: (_entry, envelope) => modePolicy(envelope),
  pending: pending,
});
export const isCurrentMcpChatWriteApproval = owner.isCurrent;
export const requestMcpChatWriteApproval = owner.request;

/** A write the server itself asked the person to confirm (an MCP elicitation), with its question. */
export interface McpServerConfirmationAction extends ChatToolWriteActionIdentity {
  readonly serverConfirmation: McpServerConfirmationPreview;
}
/**
 * Only a person can answer a server that asks for a person: Keiko never answers yes for them, so
 * such a card is shown in every mode the write itself is allowed in, Full access included.
 */
const serverConfirmationOwner = createChatWriteApprovalOwner<
  McpChatAuthorityDeps,
  McpChatAuthorityEnvelope,
  McpServerConfirmationAction
>({
  resolve: resolveCurrentMcpChatAuthority,
  readCurrent: isCurrentMcpChatReadGrant,
  matchesEntry: (entry) =>
    entry.approval.kind === "mcp-chat-write" &&
    entry.subject.kind === "configured-mcp" &&
    entry.approval.serverConfirmation !== undefined,
  policy: (_entry, envelope) => (modePolicy(envelope) === "denied" ? "denied" : "review-required"),
  pending: pending,
});
export const requestMcpServerConfirmation = serverConfirmationOwner.request;
