import type { GitHubReviewJournal } from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { sameMutationIdentity } from "../store/chatToolMutationState.js";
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

function retryable(record: ChatToolMutationRecord): boolean {
  return record.outcome === "rejected" || record.outcome === "not-dispatched";
}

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
): boolean {
  const { invocationId } = intent;
  const existing = store.find(invocationId);
  if (existing === undefined || !sameTurn(existing, intent)) {
    if (existing !== undefined && existing.phase !== "prepared" && !retryable(existing))
      return false;
    if (store.prepareRetryableEffect(intent).kind !== "prepared") return false;
  } else if (existing.phase !== "prepared" || !sameMutationIdentity(existing, intent)) {
    return false;
  }
  return store.beginDispatch(invocationId, () => {
    const record = store.find(invocationId);
    return record !== undefined && sameMutationIdentity(record, intent) && guard();
  });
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
    begin: (key, guard, bodyDigest): boolean => {
      const intent: McpChatToolMutationIntent = {
        ...identity,
        invocationId: recordId(key),
        actionDigest: actionDigest(key, bodyDigest),
        sourceKind: "configured-mcp",
        podId: null,
        bindingGeneration: null,
        credentialGeneration: null,
        serverName: "keiko-github",
      };
      return beginGitHubEffect(store, intent, guard);
    },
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
