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

function actionDigest(key: string, bodyDigest?: string): string {
  return bodyDigest === undefined ? key : sha256Hex(canonicalise([key, bodyDigest]));
}

function beginGitHubEffect(
  store: ChatToolMutationStore,
  intent: McpChatToolMutationIntent,
  guard: () => boolean,
): GitHubReviewJournalRefusal | undefined {
  try {
    return dispatchGitHubEffect(store, intent, guard);
  } catch (error) {
    if (error instanceof UiStoreError && error.status === 409) return "identity-conflict";
    throw error;
  }
}

function dispatchGitHubEffect(
  store: ChatToolMutationStore,
  intent: McpChatToolMutationIntent,
  guard: () => boolean,
): GitHubReviewJournalRefusal | undefined {
  const refusal = store.checkRetryableEffect(intent);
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
  return store.checkRetryableEffect(intent) ?? "identity-conflict";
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

/** Review signatures survive turn changes. A reply is limited to one effect per target and turn. */
export function gitHubReviewJournal(
  store: ChatToolMutationStore,
  identity: Identity,
): GitHubReviewJournal {
  const recordId = (key: string): string =>
    identity.operation === "github.reply-to-review-comment"
      ? sha256Hex(canonicalise([key, identity.chatId, identity.turnRef]))
      : key;
  const intent = (key: string, bodyDigest?: string): McpChatToolMutationIntent =>
    effectIntent(identity, recordId(key), actionDigest(key, bodyDigest));
  return {
    state: (key): ReturnType<GitHubReviewJournal["state"]> => {
      const record = store.find(recordId(key));
      if (record === undefined || record.phase === "prepared") return "fresh";
      if (record.outcome === "rejected" || record.outcome === "not-dispatched")
        return sameTurn(record, identity) ? record.outcome : "fresh";
      return "attempted";
    },
    owns: (key): boolean => {
      const record = store.find(recordId(key));
      return record?.chatId === identity.chatId && record.actorId === identity.actorId;
    },
    matches: (key, bodyDigest): boolean =>
      store.find(recordId(key))?.actionDigest === actionDigest(key, bodyDigest),
    check: (key, bodyDigest) => store.checkRetryableEffect(intent(key, bodyDigest)),
    begin: (key, guard, bodyDigest) => beginGitHubEffect(store, intent(key, bodyDigest), guard),
    settled: (key, result): void => {
      const id = recordId(key);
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
    },
  };
}
