// Reads one indexing run to its end for a pod refresh and publishes the refresh's outcome: pruned
// documents, titles, the fingerprint baseline. The run holds its pod (`active-runs.ts`) until its
// reader asks for more after the terminal event, so `publish` is called with that event: afterwards
// the next writer has the pod, and a document removed then is removed underneath it. Only a run that
// was stopped while it waited for the pod, or that ended on an internal error, has no hold at that
// point: it is cancelled or failed, and such a refresh removes nothing.
//
// The outcome names the terminal result and the documents that failed on the way. The status alone
// cannot say the latter: a run in which only a minority of the documents failed is still "succeeded"
// (orchestrator.ts `resolveJobStatus`).

import type { IndexingEvent, IndexingResult } from "./types.js";

export interface DrainedIndexing {
  readonly result: IndexingResult | undefined;
  // Relative paths of documents that hit a `document-failed` event in this run.
  readonly failedRelativePaths: ReadonlySet<string>;
}

/** `publish` must be synchronous: the pod is only held until it returns. */
export async function drainIndexingRun<T>(
  events: AsyncIterable<IndexingEvent>,
  onEvent: ((event: IndexingEvent) => void) | undefined,
  publish: (drained: DrainedIndexing) => T,
): Promise<T> {
  let published: { readonly value: T } | undefined;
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
      published = { value: publish({ result: event.result, failedRelativePaths }) };
    }
  }
  return (published ?? { value: publish({ result: undefined, failedRelativePaths }) }).value;
}
