import type {
  GitHubReviewJournal,
  GitHubReviewJournalRefusal,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { journalConflict, sameMutationIdentity } from "./chatToolMutationState.js";
import { MutationJournalError } from "./errors.js";
import type {
  ChatToolMutationRecord,
  ChatToolMutationStore,
  McpChatToolMutationIntent,
} from "./chatToolMutationTypes.js";

export type GitHubJournalIdentity = Omit<
  McpChatToolMutationIntent,
  | "invocationId"
  | "actionDigest"
  | "sourceKind"
  | "podId"
  | "bindingGeneration"
  | "credentialGeneration"
  | "serverName"
>;

function sameTurn(record: ChatToolMutationRecord, identity: GitHubJournalIdentity): boolean {
  return record.chatId === identity.chatId && record.turnRef === identity.turnRef;
}

function exactEffectId(key: string, bodyDigest?: string): string {
  return bodyDigest === undefined ? key : sha256Hex(canonicalise([key, bodyDigest]));
}

function journalRefusal(
  refusal: ReturnType<ChatToolMutationStore["checkRetryableEffect"]>,
): GitHubReviewJournalRefusal | undefined {
  if (refusal === "turn-effect-conflict") return "reply-already-attempted";
  if (refusal === "turn-effect-rejected") return "review-rejected";
  if (refusal === "turn-effect-not-dispatched") return "confirmation-required";
  return refusal;
}

function beginGitHubEffect(
  store: ChatToolMutationStore,
  intent: McpChatToolMutationIntent,
  guard: () => boolean,
  isConflict: (error: unknown) => boolean,
): GitHubReviewJournalRefusal | undefined {
  try {
    return dispatchGitHubEffect(store, intent, guard);
  } catch (error) {
    if (isConflict(error))
      return journalRefusal(store.checkRetryableEffect(intent)) ?? "identity-conflict";
    throw error;
  }
}

function dispatchGitHubEffect(
  store: ChatToolMutationStore,
  intent: McpChatToolMutationIntent,
  guard: () => boolean,
): GitHubReviewJournalRefusal | undefined {
  const refusal = journalRefusal(store.checkRetryableEffect(intent));
  if (refusal !== undefined) return refusal;
  const { invocationId } = intent;
  const existing = store.find(invocationId);
  if (existing === undefined || !sameTurn(existing, intent)) {
    const prepared = store.prepareRetryableEffect(intent);
    if (prepared.kind === "blocked")
      return prepared.reason === "capacity" ? "turn-capacity" : "turn-blocked";
    if (prepared.kind !== "prepared") return "identity-conflict";
  }
  const approval: { accepted?: boolean } = {};
  const started = store.beginDispatch(invocationId, () => {
    const record = store.find(invocationId);
    if (record === undefined || !sameMutationIdentity(record, intent)) return false;
    approval.accepted = guard();
    return approval.accepted;
  });
  if (started) return undefined;
  if (approval.accepted === false) return "confirmation-required";
  return journalRefusal(store.checkRetryableEffect(intent)) ?? "identity-conflict";
}

// The shared journal's source kind selects managed-protocol acknowledgement and recovery.
// Chat and Workbench reach the built-in GitHub server through that protocol. Its closed
// server and operation names plus the admitted configuration digest identify the GitHub effect.
function effectIntent(
  identity: GitHubJournalIdentity,
  invocationId: string,
  digest: string,
): McpChatToolMutationIntent {
  return {
    ...identity,
    invocationId,
    actionDigest: digest,
    sourceKind: "configured-mcp",
    podId: null,
    bindingGeneration: null,
    credentialGeneration: null,
    serverName: "keiko-github",
  };
}

/** Durable exact effects are independent of turn identity. Replies also reserve their target per turn. */
export function gitHubReviewJournal(
  store: ChatToolMutationStore,
  identity: GitHubJournalIdentity,
  isConflict = (error: unknown): boolean =>
    error instanceof MutationJournalError && error.status === 409,
  conflictError: () => Error = journalConflict,
): GitHubReviewJournal {
  const intent = (key: string, bodyDigest?: string): McpChatToolMutationIntent =>
    effectIntent(identity, exactEffectId(key, bodyDigest), key);
  return {
    state: (key, bodyDigest): ReturnType<GitHubReviewJournal["state"]> => {
      const record = store.find(exactEffectId(key, bodyDigest));
      if (record === undefined || record.phase === "prepared") return "fresh";
      if (record.outcome === "rejected" || record.outcome === "not-dispatched")
        return sameTurn(record, identity) ? record.outcome : "fresh";
      return "attempted";
    },
    owns: (key): boolean => {
      const record = store.find(key);
      return record?.chatId === identity.chatId && record.actorId === identity.actorId;
    },
    receipt: (key, bodyDigest) => store.gitHubNativeEffectId(exactEffectId(key, bodyDigest)),
    acknowledgeReceipt: (key, id, bodyDigest): void => {
      store.acknowledgeMcp(exactEffectId(key, bodyDigest), true, id);
    },
    check: (key, bodyDigest) => journalRefusal(store.checkRetryableEffect(intent(key, bodyDigest))),
    begin: (key, guard, bodyDigest) =>
      beginGitHubEffect(store, intent(key, bodyDigest), guard, isConflict),
    settled: (key, result, bodyDigest): void => {
      settleGitHubEffect(store, exactEffectId(key, bodyDigest), result, conflictError);
    },
  };
}

function settleGitHubEffect(
  store: ChatToolMutationStore,
  id: string,
  result: Parameters<GitHubReviewJournal["settled"]>[1],
  conflictError: () => Error,
): void {
  if (result.outcome === "refused") {
    settleGitHubRefusal(store, id, result);
    return;
  }
  const receipt = store.gitHubNativeEffectId(id);
  if (result.outcome === "observed") {
    if (receipt !== result.reviewId) throw conflictError();
    store.acknowledgeManagedReadback(id);
    return;
  }
  if (receipt === undefined) store.acknowledgeMcp(id, true, result.reviewId);
  else if (receipt !== result.reviewId) throw conflictError();
  store.settle(id, "succeeded");
}

function settleGitHubRefusal(
  store: ChatToolMutationStore,
  id: string,
  result: Extract<Parameters<GitHubReviewJournal["settled"]>[1], { outcome: "refused" }>,
): void {
  const prior = store.find(id);
  if (prior?.outcome === "succeeded") return;
  if (result.notDispatched === true) {
    store.settleManagedNonEffect(id, { kind: "not-dispatched" });
    return;
  }
  if (result.providerRejection !== undefined) {
    store.settleManagedNonEffect(id, { kind: "rejected", status: result.providerRejection });
    return;
  }
  const acknowledged =
    prior?.sourceKind === "configured-mcp" && prior.protocolOutcome === "success";
  store.settle(id, acknowledged ? "succeeded-unconfirmed" : "unknown");
}
