import type {
  ChatToolAuthoritySubject,
  ChatToolWriteApprovalView,
  EditorAgentGovernedAuthorityReference,
} from "@oscharko-dev/keiko-contracts";
import { validateChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import type {
  JiraApprovalChoices,
  JiraApprovalNamedId,
  JiraApprovalProject,
  JiraApprovalTransition,
  JiraAttachmentPreview,
  JiraMutationOperation,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { correlationIdOrUnknown } from "../correlation.js";
import { recordChatAuthorityResult } from "../editor/chatAuthorityActivity.js";
import { sameReadGrantAuthority, sameReadGrantSubject } from "./chatReadGrantState.js";

export interface ChatToolWriteActionIdentity {
  readonly invocationId: string;
  readonly operation: string;
  readonly actionDigest: string;
}
export interface JiraChatWriteActionIdentity extends ChatToolWriteActionIdentity {
  readonly reciprocalLink?: true;
  /** The write creates an issue beside an equally titled one (`distinctFrom`); a person decides. */
  readonly createsAnyway?: true;
  readonly operation: JiraMutationOperation;
  /** The reviewed file of a `jira.attach` approval; never part of the action's identity (#4176). */
  readonly attachment?: JiraAttachmentPreview;
  /** The projects the action targets, read when the approval was requested; never identity (F09). */
  readonly projects?: readonly JiraApprovalProject[];
  /** The status change a `jira.transition` covers, by name; read when requested, never identity. */
  readonly transition?: JiraApprovalTransition;
  /** The names of the fields the call carries, read when requested; never identity. */
  readonly fields?: readonly JiraApprovalNamedId[];
  readonly choices?: JiraApprovalChoices;
  /** An earlier write of this kind is unconfirmed; the card says so and a person decides (#4905). */
  readonly sentBefore?: true;
}
export interface ChatWriteApprovalEntry {
  readonly approval: ChatToolWriteApprovalView;
  readonly subject: ChatToolAuthoritySubject;
  readonly authority: EditorAgentGovernedAuthorityReference;
  readonly approvalProofDigest: string | null;
  /** Private marker binding the Jira leg of a cross-Pod link to mandatory confirmation. */
  readonly reciprocalLink?: true;
  /** Private marker: the write creates beside an equally titled issue and needs a person. */
  readonly createsAnyway?: true;
  /** Private marker for a GitHub proposal whose effect the request did not fully specify. */
  readonly githubEffectAmbiguous?: true;
  /**
   * Item refs of the reviewed backlog draft. Server-side only: it is never projected to the
   * client and lets the registry validate a human deselection before any state changes (#4178).
   */
  readonly draftItemRefs?: readonly string[];
}
export interface ChatWriteApprovalClaim {
  readonly approvalId: string;
  readonly claimId: string;
}
export interface RetainedChatWriteApproval {
  readonly kind: "chat-write";
  readonly entry: ChatWriteApprovalEntry;
  readonly correlationId: string;
  readonly claimId?: string;
}
export type ChatWriteApprovalResult =
  | { readonly ok: true; readonly approval: ChatToolWriteApprovalView }
  | { readonly ok: false; readonly reason: "invalid" };

export function sameWriteAction(
  approval: ChatToolWriteApprovalView,
  action: ChatToolWriteActionIdentity,
): boolean {
  return (
    approval.invocationId === action.invocationId &&
    approval.operation === action.operation &&
    approval.actionDigest === action.actionDigest
  );
}

function matchesApprovalSubject(entry: ChatWriteApprovalEntry): boolean {
  const { approval, subject } = entry;
  if (
    subject.kind === "github-pod" ||
    subject.kind === "configured-mcp" ||
    subject.kind === "connected-repository"
  )
    return (
      approval.kind === "mcp-chat-write" &&
      matchesMcpApprovalProvider(approval, subject.kind) &&
      sameReadGrantSubject(entry, subject) &&
      approval.chatId === subject.chatId &&
      approval.configurationDigest === subject.configurationDigest
    );
  return subject.kind === undefined && matchesJiraApprovalSubject(entry);
}

function matchesMcpApprovalProvider(
  approval: Extract<ChatToolWriteApprovalView, { readonly kind: "mcp-chat-write" }>,
  subject: "configured-mcp" | "connected-repository" | "github-pod",
): boolean {
  const github = approval.githubReview !== undefined || approval.githubMutation !== undefined;
  return (
    github === (subject === "github-pod") &&
    (approval.gitWrite !== undefined) === (subject === "connected-repository")
  );
}
function matchesJiraApprovalSubject(entry: ChatWriteApprovalEntry): boolean {
  const { approval, subject } = entry;
  return (
    approval.kind === "jira-chat-write" &&
    sameReadGrantSubject(entry, subject) &&
    approval.chatId === subject.chatId &&
    approval.podId === subject.podId &&
    approval.bindingGeneration === subject.bindingGeneration &&
    approval.authenticationGeneration === subject.authenticationGeneration
  );
}

export function validWriteApprovalRequest(
  entry: ChatWriteApprovalEntry,
  now: number,
  ttl: number,
): boolean {
  const approval = entry.approval;
  return (
    validateChatToolWriteApprovalView(approval).ok &&
    approval.state === "pending" &&
    entry.approvalProofDigest === null &&
    sameReadGrantAuthority(entry, entry.authority) &&
    matchesApprovalSubject(entry) &&
    approval.requestedAt <= now &&
    approval.expiresAt > now &&
    approval.expiresAt - approval.requestedAt <= ttl
  );
}

export function snapshotWriteApproval(
  entry: ChatWriteApprovalEntry,
  correlationId?: string,
  claimId?: string,
): RetainedChatWriteApproval {
  return Object.freeze({
    kind: "chat-write",
    correlationId: correlationIdOrUnknown(correlationId),
    ...(claimId === undefined ? {} : { claimId }),
    entry: Object.freeze({
      approval: Object.freeze({ ...entry.approval }),
      subject: Object.freeze({ ...entry.subject }),
      authority: Object.freeze({
        runId: entry.authority.runId,
        envelopeDigest: entry.authority.envelopeDigest,
      }),
      approvalProofDigest: entry.approvalProofDigest,
      ...(entry.reciprocalLink === true ? { reciprocalLink: true as const } : {}),
      ...(entry.githubEffectAmbiguous === true ? { githubEffectAmbiguous: true as const } : {}),
      ...(entry.draftItemRefs === undefined
        ? {}
        : { draftItemRefs: Object.freeze([...entry.draftItemRefs]) }),
    }),
  });
}

/**
 * The deselection is empty, or a unique subset of the refs of the draft that was reviewed. Only a
 * backlog draft that recorded its refs can be partially approved; anything else fails closed.
 */
export function admitsWriteDeselection(
  entry: ChatWriteApprovalEntry,
  excludedItemRefs: readonly string[],
): boolean {
  if (excludedItemRefs.length === 0) return true;
  const { approval, draftItemRefs } = entry;
  if (
    approval.kind !== "jira-chat-write" ||
    approval.operation !== "jira.draft" ||
    draftItemRefs === undefined
  )
    return false;
  const refs = new Set(draftItemRefs);
  return (
    new Set(excludedItemRefs).size === excludedItemRefs.length &&
    excludedItemRefs.every((ref) => refs.has(ref))
  );
}

const DENIAL = {
  pending: "review-required",
  rejected: "policy-denied",
  expired: "expired",
  revoked: "revoked",
} as const;
export function recordWriteApproval(record: RetainedChatWriteApproval, affectedCount = 1): void {
  const { entry } = record;
  const { approval } = entry;
  recordChatAuthorityResult(
    "write-approval",
    approval.state === "approved" || approval.state === "claimed"
      ? { ok: true }
      : { ok: false, reason: DENIAL[approval.state] },
    {
      subject: entry.subject,
      authorityDigest: entry.authority.envelopeDigest,
      approvalId: approval.approvalId,
      approvalState: approval.state,
      actionDigest: approval.actionDigest,
      consentProofDigest: entry.approvalProofDigest ?? undefined,
      affectedCount,
    },
    record.correlationId,
  );
}

export function invalidWriteApproval(correlationId?: string): {
  readonly ok: false;
  readonly reason: "invalid";
} {
  return recordChatAuthorityResult(
    "write-approval",
    { ok: false, reason: "invalid" },
    {},
    correlationId,
  );
}

export function projectChatWriteApproval(entry: ChatWriteApprovalEntry): ChatToolWriteApprovalView {
  return { ...entry.approval };
}
