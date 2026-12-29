import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  isCanonicalKnowledgeToolRef,
  knowledgeStaleSourceReason,
  type KnowledgeStaleSourceReason,
} from "@oscharko-dev/keiko-contracts/runtime/knowledge-turn-coverage";
import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";

const SOURCE_TOOLS: ReadonlySet<string> = new Set(["knowledge_documents", "knowledge_review"]);
const SOURCE_REFUSAL_MESSAGES = {
  "cursor-stale": "chat.knowledge.failure.cursorStale",
  "document-or-cursor-stale": "chat.knowledge.failure.documentOrCursorStale",
  "document-stale-or-out-of-scope": "chat.knowledge.failure.documentStaleOrOutOfScope",
  "source-changed": "chat.knowledge.failure.sourceChanged",
} as const satisfies Readonly<Record<KnowledgeStaleSourceReason, WidgetMessageKey>>;

interface KnowledgeToolFailureView {
  readonly reason: WidgetMessageKey;
  readonly recovery: WidgetMessageKey;
}

function verifiedReason({ result, call }: ChatToolExchange): string | undefined {
  if (
    !SOURCE_TOOLS.has(call.name) ||
    !isCanonicalKnowledgeToolRef(call.name, result?.toolRef) ||
    result?.status !== "failed" ||
    result.reason !== "provider-reported-error"
  )
    return undefined;
  const data = result.data;
  if (data?.outcome !== "failed") return undefined;
  return typeof data.reason === "string" ? data.reason : undefined;
}

export function isDocumentSearch({ call }: ChatToolExchange): boolean {
  return call.name === "knowledge_documents" && call.arguments.view === "retrieve";
}

/** A canonical refusal earns code-owned guidance, never arbitrary provider nextStep prose. */
export function knowledgeToolFailureView(
  exchange: ChatToolExchange,
): KnowledgeToolFailureView | undefined {
  const cause = verifiedReason(exchange);
  if (cause === undefined) return undefined;
  const search = searchFailure(exchange, cause);
  if (search !== undefined) return search;
  const reason = knowledgeStaleSourceReason(cause);
  return reason === undefined
    ? undefined
    : { reason: SOURCE_REFUSAL_MESSAGES[reason], recovery: "chat.knowledge.failure.restartSource" };
}

/** Only Keiko's own search receipts can turn a refusal into a routine stop. */
export function knowledgeSearchStop(exchange: ChatToolExchange): WidgetMessageKey | undefined {
  if (!isDocumentSearch(exchange)) return undefined;
  switch (verifiedReason(exchange)) {
    case "no-new-evidence":
      return "chat.knowledge.search.nothingNew";
    case "retrieval-budget-spent":
      return "chat.knowledge.search.spent";
    default:
      return undefined;
  }
}

function searchFailure(
  exchange: ChatToolExchange,
  reason: string,
): KnowledgeToolFailureView | undefined {
  const { call } = exchange;
  const keyword = call.name === "knowledge_documents" && call.arguments.view === "search";
  if (!isDocumentSearch(exchange) && !(keyword && reason === "query-required")) return undefined;
  if (reason === "query-required")
    return {
      reason: "chat.knowledge.search.queryRequired",
      recovery: "chat.knowledge.failure.retryRetrieval",
    };
  if (reason === "pods-need-reindex")
    return {
      reason: "chat.knowledge.search.reindex",
      recovery: "chat.knowledge.failure.restartSource",
    };
  if (reason !== "retrieval-unavailable") return undefined;
  return {
    reason: "chat.knowledge.failure.retrievalUnavailable",
    recovery: "chat.knowledge.failure.retryRetrieval",
  };
}
