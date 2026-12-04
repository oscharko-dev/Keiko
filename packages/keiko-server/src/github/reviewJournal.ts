import type {
  GitHubReviewJournal,
  GitHubReviewJournalRefusal,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { sameMutationIdentity } from "../store/chatToolMutationState.js";
import { UiStoreError } from "../store/errors.js";
import type {
  ChatToolMutationRecord,
  ChatToolMutationStore,
  McpChatToolMutationIntent,
} from "../store/chatToolMutationTypes.js";

type Identity = Omit<
  McpChatToolMutationIntent,
  | "invocationId"
  | "actionDigest"
  | "sourceKind"
  | "podId"
  | "bindingGeneration"
  | "credentialGeneration"
  | "serverName"
>;

function sameTurn(record: ChatToolMutationRecord, identity: Identity): boolean {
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
  historyFingerprint: string | undefined,
): GitHubReviewJournalRefusal | undefined {
  try {
    return dispatchGitHubEffect(store, intent, guard, historyFingerprint);
  } catch (error) {
    if (error instanceof UiStoreError && error.status === 409)
      return journalRefusal(store.checkRetryableEffect(intent)) ?? "identity-conflict";
    throw error;
  }
}

function dispatchGitHubEffect(
  store: ChatToolMutationStore,
  intent: McpChatToolMutationIntent,
  guard: () => boolean,
  historyFingerprint: string | undefined,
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
  const started = store.beginDispatch(
    invocationId,
    () => {
      const record = store.find(invocationId);
      if (record === undefined || !sameMutationIdentity(record, intent)) return false;
      approval.accepted = guard();
      return approval.accepted;
    },
    historyFingerprint,
  );
  if (started) return undefined;
  if (approval.accepted === false) return "confirmation-required";
  return journalRefusal(store.checkRetryableEffect(intent)) ?? "identity-conflict";
}

function effectIntent(
  identity: Identity,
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
  identity: Identity,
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
    reviewHistoryFingerprint: (key) => store.gitHubReviewHistoryFingerprint(key),
    check: (key, bodyDigest) => journalRefusal(store.checkRetryableEffect(intent(key, bodyDigest))),
    begin: (key, guard, bodyDigest, historyFingerprint) =>
      beginGitHubEffect(store, intent(key, bodyDigest), guard, historyFingerprint),
    settled: (key, result, bodyDigest): void => {
      settleGitHubEffect(store, exactEffectId(key, bodyDigest), result);
    },
  };
}

function settleGitHubEffect(
  store: ChatToolMutationStore,
  id: string,
  result: Parameters<GitHubReviewJournal["settled"]>[1],
): void {
  if (result.outcome === "observed") {
    store.acknowledgeManagedReadback(id);
    return;
  }
  if (store.find(id)?.outcome === "succeeded") return;
  if (result.outcome === "refused" && result.notDispatched === true) {
    store.settleManagedNonEffect(id, { kind: "not-dispatched" });
    return;
  }
  if (result.outcome === "refused" && result.providerRejection !== undefined) {
    store.settleManagedNonEffect(id, { kind: "rejected", status: result.providerRejection });
    return;
  }
  if (result.outcome === "published") store.acknowledgeMcp(id, true);
  store.settle(id, result.outcome === "published" ? "succeeded" : "unknown");
}
