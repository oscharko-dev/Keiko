import type {
  ChatToolWriteApprovalView,
  EditorAgentGovernedAuthorityReference,
} from "@oscharko-dev/keiko-contracts";
import type {
  GitHubMutationConfirmation,
  GitHubReviewConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { codingWorkbenchPolicyEffectFor } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type {
  ChatToolWriteActionIdentity,
  ChatWriteApprovalEntry,
} from "../atlassian/chatWriteApprovalState.js";
import {
  chatWriteApprovalTiming,
  createChatWriteApprovalOwner,
  type ChatWriteFacts,
} from "../chat-tool-approvals.js";
import type { UiHandlerDeps } from "../deps.js";
import { createGitHubChatAuthority } from "./chatAuthority.js";

type Current = ReturnType<ReturnType<typeof createGitHubChatAuthority>["resolve"]>;
type Envelope = Extract<Current, { ok: true }>["envelope"];

export type GitHubReviewWriteIdentity = ChatToolWriteActionIdentity &
  (
    | {
        readonly githubReview: GitHubReviewConfirmation;
        readonly githubMutation?: never;
        readonly githubEffectAmbiguous?: never;
      }
    | {
        readonly githubMutation: GitHubMutationConfirmation;
        readonly githubReview?: never;
        readonly githubEffectAmbiguous?: true;
      }
  );

function pending(
  facts: ChatWriteFacts<Envelope>,
  authority: EditorAgentGovernedAuthorityReference,
  action: GitHubReviewWriteIdentity,
  now: number,
): ChatWriteApprovalEntry {
  const { subject } = facts.envelope;
  const { githubEffectAmbiguous, ...preview } = action;
  return {
    subject,
    authority,
    approvalProofDigest: null,
    ...(githubEffectAmbiguous === true ? { githubEffectAmbiguous } : {}),
    approval: {
      kind: "mcp-chat-write",
      chatId: subject.chatId,
      configurationDigest: subject.configurationDigest,
      ...preview,
      ...chatWriteApprovalTiming(facts, now),
    },
  };
}

const owner = createChatWriteApprovalOwner<UiHandlerDeps, Envelope, GitHubReviewWriteIdentity>({
  resolve: (deps, chatId, reference, now, correlation) =>
    createGitHubChatAuthority(deps.diagnostics, correlation).resolve(
      deps,
      chatId,
      reference,
      now,
      correlation,
    ),
  readCurrent: () => false,
  matchesEntry: ({ subject, approval }) =>
    subject.kind === "github-pod" &&
    approval.kind === "mcp-chat-write" &&
    (approval.githubReview !== undefined || approval.githubMutation !== undefined),
  policy: (entry, envelope) => {
    if (
      !envelope.connectorScopes.includes("source-control.write") ||
      !envelope.actionClasses.includes("connector-access")
    )
      return "denied";
    const operation = entry.approval.operation;
    if (
      operation === "github.submit-review" ||
      operation === "github.merge-pull-request" ||
      // Publishing a release is public and outward-facing: it asks in every mode, like a merge.
      operation === "github.publish-release" ||
      entry.githubEffectAmbiguous === true
    )
      return "review-required";
    const risk = operation === "github.delete-branch" ? "high" : "medium";
    const effect = codingWorkbenchPolicyEffectFor(envelope.effectiveMode, "internet", risk);
    return effect === "approval-required" ? "review-required" : effect;
  },
  pending,
});

export const isCurrentGitHubReviewApproval = owner.isCurrent;
export const requestGitHubReviewApproval = owner.request;

export type GitHubWaitForConsent = (
  approval: ChatToolWriteApprovalView,
  signal: AbortSignal,
) => Promise<void>;
