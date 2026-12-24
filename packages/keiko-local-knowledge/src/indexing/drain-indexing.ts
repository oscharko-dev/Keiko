// Reads one indexing run to its end for a pod refresh: the terminal result and the documents that
// failed on the way. The status alone cannot say the latter: a run in which only a minority of the
// documents failed is still "succeeded" (orchestrator.ts `resolveJobStatus`).

import type { IndexingEvent, IndexingResult } from "./types.js";

export interface DrainedIndexing {
  readonly result: IndexingResult | undefined;
  // Relative paths of documents that hit a `document-failed` event in this run.
  readonly failedRelativePaths: ReadonlySet<string>;
}

export async function drainIndexingRun(
  events: AsyncIterable<IndexingEvent>,
  onEvent?: (event: IndexingEvent) => void,
): Promise<DrainedIndexing> {
  let result: IndexingResult | undefined;
  const failedRelativePaths = new Set<string>();
  for await (const event of events) {
    onEvent?.(event);
    if (event.kind === "document-failed" && event.relativePath !== undefined) {
      failedRelativePaths.add(event.relativePath);
    }
    if (
      event.kind === "job-completed" ||
      event.kind === "job-failed" ||
      event.kind === "job-cancelled"
    ) {
      result = event.result;
    }
  }
  return { result, failedRelativePaths };
}
