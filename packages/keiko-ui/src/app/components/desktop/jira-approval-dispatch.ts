import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import type { ChatToolExchange, ChatTurnState } from "@oscharko-dev/keiko-contracts/bff-wire";

/**
 * Whether a write approval's card may say that nothing was changed in Jira (#4355 AC5). Only closed
 * evidence that no write was dispatched counts: the producer's own not-dispatched refusal, a turn
 * that ended while the stored approval still waited and nothing ran, or a declined approval. The clock never decides it: a
 * stored `approved` or `claimed` approval may belong to a write that ran, whatever `expiresAt` says.
 */
export type JiraApprovalDispatch = "not-dispatched" | "unknown";

function outcomeOf(result: ChatToolExchange["result"]): unknown {
  const data: unknown = result?.data;
  return typeof data === "object" && data !== null && "outcome" in data ? data.outcome : undefined;
}
/**
 * The one stored state no write can have followed. The registry rejects only a pending approval
 * (actionApprovals.ts, `rejectChatWriteApproval`: a state other than "pending" is refused) and a
 * dispatch needs a claim, which only an "approved" entry gets (`claimChatWriteApproval`). Revocation
 * also hits a claimed write in flight (`revokeWriteApproval` takes pending, approved and claimed),
 * and eviction after `expiresAt` stamps "expired" on an entry in any state (`evictExpired`), so a
 * stored revoked or expired approval without a result proves nothing about the write.
 */
const NEVER_DISPATCHED: ReadonlySet<string> = new Set(["rejected"]);

function gitHubReviewRevokedBeforeClaim(approval: ChatToolWriteApprovalView | undefined): boolean {
  return (
    approval?.kind === "mcp-chat-write" &&
    (approval.githubReview !== undefined || approval.githubMutation !== undefined) &&
    approval.state === "revoked" &&
    approval.revokedBeforeClaim === true
  );
}

function refusedGitHubConfirmation(result: ChatToolExchange["result"]): boolean {
  const data = result?.data;
  // These refusals come from the confirmation guard before it can hand off to GitHub.
  return (
    outcomeOf(result) === "refused" &&
    data !== null &&
    typeof data === "object" &&
    "reason" in data &&
    (data.reason === "approval-expired" || data.reason === "confirmation-declined")
  );
}

/** Historic approval states alone cannot establish that GitHub received no write. */
export function gitHubReviewNotPublished(
  exchange: ChatToolExchange,
  turnState: ChatTurnState | undefined,
): boolean {
  const { approval, result, mutationOutcome } = exchange;
  if (approval?.kind !== "mcp-chat-write" || approval.githubReview === undefined) return false;
  return mutationOutcome === undefined
    ? jiraApprovalDispatch({ approval, turnState, result }) === "not-dispatched"
    : mutationOutcome === "not-dispatched";
}

function githubConfirmationNeverSent(
  approval: ChatToolWriteApprovalView,
  result: ChatToolExchange["result"],
): boolean {
  return (
    gitHubReviewRevokedBeforeClaim(approval) ||
    (approval.kind === "mcp-chat-write" &&
      (approval.githubReview !== undefined || approval.githubMutation !== undefined) &&
      refusedGitHubConfirmation(result))
  );
}

export function jiraApprovalDispatch(input: {
  readonly approval: ChatToolWriteApprovalView;
  readonly result: ChatToolExchange["result"];
  readonly turnState: ChatTurnState | undefined;
}): JiraApprovalDispatch {
  const { approval, result, turnState } = input;
  if (githubConfirmationNeverSent(approval, result)) return "not-dispatched";
  if (result !== undefined)
    return outcomeOf(result) === "not-dispatched" ? "not-dispatched" : "unknown";
  if (approval.state === "pending")
    return turnState !== undefined && turnState !== "pending" ? "not-dispatched" : "unknown";
  return NEVER_DISPATCHED.has(approval.state) ? "not-dispatched" : "unknown";
}
