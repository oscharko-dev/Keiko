// Why a pod's documents failed, from the run's closed error code (never its message). One rule for
// the row's meta line and the pod page's hint, so neither calls a model outage an unreadable file.

/** The codes the indexer reports when the search (embedding) model could not be reached. */
const SEARCH_MODEL_UNREACHABLE: ReadonlySet<string> = new Set([
  "EMBEDDING_GATEWAY_UNAVAILABLE",
  "EMBEDDING_ADAPTER_FAILED",
]);

export type FailureCause = "search-model" | "document";

export function failureCause(code: string | undefined): FailureCause {
  return code !== undefined && SEARCH_MODEL_UNREACHABLE.has(code) ? "search-model" : "document";
}
