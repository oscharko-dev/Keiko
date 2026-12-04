import type { GitHubReviewJournal } from "@oscharko-dev/keiko-connectors/github-provider";
import type {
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

/** Use the durable connector journal for an exact managed MCP effect, across Chat turns. */
export function gitHubReviewJournal(
  store: ChatToolMutationStore,
  identity: Identity,
): GitHubReviewJournal {
  return {
    attempted: (key): boolean => {
      const record = store.find(key);
      return record !== undefined && record.phase !== "prepared";
    },
    begin: (key, guard): boolean => {
      const existing = store.find(key);
      if (existing === undefined) {
        const prepared = store.prepare({
          ...identity,
          sourceKind: "configured-mcp",
          invocationId: key,
          actionDigest: key,
          podId: null,
          bindingGeneration: null,
          credentialGeneration: null,
          serverName: "keiko-github",
        });
        if (prepared.kind !== "prepared") return false;
      } else if (
        existing.sourceKind !== "configured-mcp" ||
        existing.serverName !== "keiko-github" ||
        existing.actionDigest !== key ||
        existing.phase !== "prepared" ||
        existing.turnRef !== identity.turnRef ||
        existing.actorId !== identity.actorId ||
        existing.authorityDigest !== identity.authorityDigest
      ) {
        return false;
      }
      return store.beginDispatch(key, guard);
    },
    settled: (key, result): void => {
      if (result.outcome === "published") store.acknowledgeMcp(key, true);
      store.settle(key, result.outcome === "published" ? "succeeded" : "unknown");
    },
  };
}
