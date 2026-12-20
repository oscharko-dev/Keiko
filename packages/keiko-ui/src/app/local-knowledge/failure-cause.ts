// Why a pod's documents failed, from the run's closed error code (never its message). One rule for
// the row's meta line and the pod page's hint, so neither calls a model failure an unreadable file.

/**
 * The codes the indexer reports when the search (embedding) model did not take a document: it was
 * not reachable, or its adapter refused or failed. Either way the file itself is not at fault.
 */
const SEARCH_MODEL_FAILURE: ReadonlySet<string> = new Set([
  "EMBEDDING_GATEWAY_UNAVAILABLE",
  "EMBEDDING_ADAPTER_FAILED",
]);

export type FailureCause = "search-model" | "document";

export function failureCause(code: string | undefined): FailureCause {
  return code !== undefined && SEARCH_MODEL_FAILURE.has(code) ? "search-model" : "document";
}
