import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  ChatToolWriteApprovalState,
  ChatToolWriteApprovalView,
} from "@oscharko-dev/keiko-contracts";
import { parseJiraDraft, parseJiraDraftReference } from "@oscharko-dev/keiko-connectors";
import { isJiraDraftRef } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { canonicalise } from "@oscharko-dev/keiko-security";

const APPROVAL_STATES: Readonly<
  Record<ChatToolWriteApprovalState, ReadonlySet<ChatToolWriteApprovalState>>
> = {
  pending: new Set(["pending", "approved", "claimed", "rejected", "expired", "revoked"]),
  approved: new Set(["approved", "claimed", "expired", "revoked"]),
  claimed: new Set(["claimed", "expired", "revoked"]),
  rejected: new Set(["rejected"]),
  expired: new Set(["expired"]),
  revoked: new Set(["revoked"]),
};

/** Immutable approval identity, excluding the lifecycle state and authorized decision evidence. */
function approvalIdentity(view: ChatToolWriteApprovalView): string {
  return canonicalise(
    Object.fromEntries(
      Object.entries(view).filter(
        ([key]) => key !== "state" && key !== "excludedItemRefs" && key !== "revokedBeforeClaim",
      ),
    ),
  );
}

function hasRevocationReceipt(view: ChatToolWriteApprovalView): boolean {
  return view.kind === "mcp-chat-write" && view.revokedBeforeClaim === true;
}

function admitsRevocationReceipt(
  previous: ChatToolWriteApprovalView,
  next: ChatToolWriteApprovalView,
): boolean {
  const before = hasRevocationReceipt(previous);
  const after = hasRevocationReceipt(next);
  return before === after || (after && previous.state === "pending" && next.state === "revoked");
}

function exclusionsOf(view: ChatToolWriteApprovalView): readonly string[] {
  return view.kind === "jira-chat-write" ? (view.excludedItemRefs ?? []) : [];
}

/** The deselection is a unique, non-empty subset of the refs of the draft that was reviewed. */
function validDeselection(excluded: readonly string[], call: ChatToolExchange["call"]): boolean {
  // A call that names a staged draft carries no items here: the registry compared the deselection
  // with the refs of the draft it digest-bound at the request, so only its form is checked.
  if (parseJiraDraftReference(call.arguments) !== undefined)
    return (
      excluded.length > 0 &&
      new Set(excluded).size === excluded.length &&
      excluded.every(isJiraDraftRef)
    );
  const draft = parseJiraDraft(call.arguments);
  if (draft === undefined || excluded.length === 0) return false;
  const refs = new Set(draft.items.map((item) => item.ref));
  return new Set(excluded).size === excluded.length && excluded.every((ref) => refs.has(ref));
}

/**
 * The one authorized change to a stored approval besides its state: the human's decision on a
 * pending `jira.draft` adds the deselection, once. It never appears at another transition and
 * never changes afterwards (#4178, ADR-0128 D4).
 */
function exclusionsAdmitted(
  previous: ChatToolWriteApprovalView,
  next: ChatToolWriteApprovalView,
  call: ChatToolExchange["call"],
): boolean {
  const before = exclusionsOf(previous);
  const after = exclusionsOf(next);
  if (canonicalise(before) === canonicalise(after)) return true;
  return (
    previous.state === "pending" &&
    next.state === "approved" &&
    next.operation === "jira.draft" &&
    before.length === 0 &&
    validDeselection(after, call)
  );
}

/** Decision evidence needs an observed transition from the original pending request. */
export function admitsFirstApproval(next: ChatToolWriteApprovalView): boolean {
  return exclusionsOf(next).length === 0 && !hasRevocationReceipt(next);
}

const SERVER_QUESTION_AFTER: ReadonlySet<ChatToolWriteApprovalState> = new Set([
  "approved",
  "claimed",
]);

/**
 * ADR-0181 D2: an external MCP server may ask the person during a call the person already approved.
 * The card then moves once from that approved call to the server's pending question about the
 * very same action; approving the call never answers the server, and nothing else replaces a card.
 */
function admitsServerQuestion(
  previous: ChatToolWriteApprovalView,
  next: ChatToolWriteApprovalView,
): boolean {
  if (previous.kind !== "mcp-chat-write" || next.kind !== "mcp-chat-write") return false;
  const { serverConfirmation, approvalId, requestedAt, expiresAt, state, ...question } = next;
  const { approvalId: _id, requestedAt: _at, expiresAt: _until, state: _state, ...call } = previous;
  return (
    previous.serverConfirmation === undefined &&
    serverConfirmation !== undefined &&
    approvalId !== previous.approvalId &&
    requestedAt >= previous.requestedAt &&
    expiresAt > requestedAt &&
    // The transcript may still show the decision when the guard has already claimed it.
    SERVER_QUESTION_AFTER.has(previous.state) &&
    state === "pending" &&
    canonicalise(question) === canonicalise(call)
  );
}

/** Same action, a permitted state move, and decision evidence consistent with that move. */
export function admitsApprovalTransition(
  previous: ChatToolWriteApprovalView,
  next: ChatToolWriteApprovalView,
  call: ChatToolExchange["call"],
): boolean {
  if (admitsServerQuestion(previous, next)) return true;
  return (
    approvalIdentity(previous) === approvalIdentity(next) &&
    APPROVAL_STATES[previous.state].has(next.state) &&
    exclusionsAdmitted(previous, next, call) &&
    admitsRevocationReceipt(previous, next)
  );
}
