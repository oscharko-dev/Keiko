import {
  chatWriteApprovalTiming,
  createChatWriteApprovalOwner,
  type ChatWriteFacts,
  type ChatToolWriteApprovalAdmission,
} from "../chat-tool-approvals.js";
import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import { JIRA_MANAGED_ACTION_TYPES } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { UiHandlerDeps } from "../deps.js";
import { decideAtlassianEnvelopeAction } from "./actionPolicy.js";
import {
  type ChatWriteApprovalEntry,
  type JiraChatWriteActionIdentity,
} from "./chatWriteApprovalState.js";
import {
  isCurrentJiraChatReadGrant,
  resolveCurrentJiraChatAuthority,
  type JiraChatAuthorityDeps,
  type JiraChatAuthorityEnvelope,
} from "./jiraChatAuthority.js";

type WriteDeps = JiraChatAuthorityDeps & Pick<UiHandlerDeps, "atlassianActionApprovalRegistry">;
type WriteFacts = ChatWriteFacts<JiraChatAuthorityEnvelope>;
export type JiraChatWriteApprovalAdmission = ChatToolWriteApprovalAdmission;

function pendingApproval(
  facts: WriteFacts,
  authority: EditorAgentGovernedAuthorityReference,
  action: JiraChatWriteActionIdentity,
  now: number,
  draftItemRefs?: readonly string[],
): ChatWriteApprovalEntry {
  const subject = facts.envelope.subject;
  const { reciprocalLink, createsAnyway, ...reviewed } = action;
  return {
    subject,
    authority,
    approvalProofDigest: null,
    ...(reciprocalLink === true ? { reciprocalLink } : {}),
    ...(createsAnyway === true ? { createsAnyway } : {}),
    ...(draftItemRefs === undefined ? {} : { draftItemRefs }),
    approval: {
      kind: "jira-chat-write",
      chatId: subject.chatId,
      podId: subject.podId,
      bindingGeneration: subject.bindingGeneration,
      authenticationGeneration: subject.authenticationGeneration,
      ...reviewed,
      ...chatWriteApprovalTiming(facts, now),
    },
  };
}

/**
 * A person confirms each of the two native destinations of a reciprocal link, any write that may
 * repeat an unconfirmed earlier one, and any issue created beside an equally titled one, even
 * where the mode would send it without asking.
 */
export function jiraChatWriteDisposition(
  operation: JiraChatWriteActionIdentity["operation"],
  envelope: JiraChatAuthorityEnvelope,
  marks: {
    readonly reciprocalLink: boolean;
    readonly sentBefore: boolean;
    readonly createsAnyway?: boolean;
  },
): "denied" | "allowed" | "review-required" {
  const policy = decideAtlassianEnvelopeAction(JIRA_MANAGED_ACTION_TYPES[operation], envelope);
  const confirm =
    marks.sentBefore ||
    marks.createsAnyway === true ||
    (marks.reciprocalLink && operation === "jira.upsert-remote-link");
  if (policy.kind === "allowed" && confirm) return "review-required";
  return policy.kind === "allowed" || policy.kind === "review-required" ? policy.kind : "denied";
}

const owner = createChatWriteApprovalOwner<
  WriteDeps,
  JiraChatAuthorityEnvelope,
  JiraChatWriteActionIdentity
>({
  resolve: resolveCurrentJiraChatAuthority,
  readCurrent: isCurrentJiraChatReadGrant,
  matchesEntry: (entry) => entry.approval.kind === "jira-chat-write",
  policy: (entry, envelope) => {
    if (entry.approval.kind !== "jira-chat-write") return "denied";
    return jiraChatWriteDisposition(entry.approval.operation, envelope, {
      reciprocalLink: entry.reciprocalLink === true,
      sentBefore: entry.approval.sentBefore === true,
      createsAnyway: entry.createsAnyway === true,
    });
  },
  pending: pendingApproval,
});
export const isCurrentJiraChatWriteApproval = owner.isCurrent;
export const requestJiraChatWriteApproval = owner.request;
