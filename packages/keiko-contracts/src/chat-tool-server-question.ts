import type { ChatToolExchange } from "./bff-wire.js";
import { canonicalise } from "./canonical-json.js";
import type {
  ChatToolWriteApprovalState,
  ChatToolWriteApprovalView,
} from "./chat-tool-authority.js";

const SERVER_QUESTION_AFTER: ReadonlySet<ChatToolWriteApprovalState> = new Set([
  "approved",
  "claimed",
]);

/**
 * ADR-0181 D2: an external MCP server may ask the person during a call the person already approved.
 * The card then moves once from that approved call to the server's pending question about the
 * very same action; approving the call never answers the server, and nothing else replaces a card.
 * The server's transcript and the Chat's live stream apply this one rule. It lives apart from
 * `chat-tool-authority` so the Chat's start-up bundle reads it without that module's validators
 * (the static-export first-load budget in `scripts/editor-bundle-size.mjs`).
 */
export function isServerQuestionAfterApprovedCall(
  previous: ChatToolWriteApprovalView,
  next: ChatToolWriteApprovalView,
): boolean {
  if (previous.kind !== "mcp-chat-write" || next.kind !== "mcp-chat-write") return false;
  return (
    previous.serverConfirmation === undefined &&
    next.serverConfirmation !== undefined &&
    // The transcript may still show the decision when the guard has already claimed it.
    SERVER_QUESTION_AFTER.has(previous.state) &&
    next.state === "pending" &&
    isFreshQuestionCard(previous, next) &&
    isSameCall(previous, next)
  );
}

type McpWriteApprovalView = Extract<ChatToolWriteApprovalView, { kind: "mcp-chat-write" }>;

/** The question is a card of its own: its own id, a digest that also covers its text, a later life. */
function isFreshQuestionCard(previous: McpWriteApprovalView, next: McpWriteApprovalView): boolean {
  return (
    next.approvalId !== previous.approvalId &&
    next.actionDigest !== previous.actionDigest &&
    next.requestedAt >= previous.requestedAt &&
    next.expiresAt > next.requestedAt
  );
}

/** Everything else the person approved is the same: the server asks about that very action. */
function isSameCall(previous: McpWriteApprovalView, next: McpWriteApprovalView): boolean {
  const {
    serverConfirmation: _question,
    approvalId: _nextId,
    actionDigest: _nextDigest,
    requestedAt: _nextAt,
    expiresAt: _nextUntil,
    state: _nextState,
    ...question
  } = next;
  const {
    approvalId: _id,
    actionDigest: _digest,
    requestedAt: _at,
    expiresAt: _until,
    state: _state,
    ...call
  } = previous;
  return canonicalise(question) === canonicalise(call);
}

/** Shared by the stream and buffered observation. Only a change to the call's
 * visible progress wakes the observer. Approval cards have their own identity. */
export function chatToolExchangeIdentity(exchange: Omit<ChatToolExchange, "approval">): string {
  const { call, result, mutationOutcome, batchProgress, humanInput } = exchange;
  const parts = ["exchange", call.id, result?.status ?? "started", mutationOutcome ?? ""];
  if (result?.reason !== undefined && result.reason !== null) parts.push(result.reason);
  if (batchProgress !== undefined) parts.push(JSON.stringify(batchProgress));
  if (humanInput !== undefined)
    parts.push("input", humanInput.requestId, humanInput.revision, humanInput.state);
  return parts.join(":");
}
