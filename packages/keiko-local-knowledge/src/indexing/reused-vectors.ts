// The passages of a document that need no request to the search model, because the run already made a
// vector of the same text when it moved the pod onto that model. Both ways to embed a document, whole
// and in bounded windows, split them off here before they ask the model. What a call answered therefore
// stays what the model answered, which the outage breaker and the request counts rely on.

import type { RawTableRow } from "./document-version.js";
import type { ChunkToEmbed } from "./types.js";

/** The stored vector of a passage's text as its raw row; undefined when the model must be asked. */
export type StoredVectorReader = (chunk: ChunkToEmbed) => RawTableRow | undefined;

export interface ReusedVectors {
  readonly reused: readonly RawTableRow[];
  /** The passages the search model has to be asked for. */
  readonly missing: readonly ChunkToEmbed[];
}

export function splitOffStoredVectors(
  chunks: readonly ChunkToEmbed[],
  storedVector: StoredVectorReader | undefined,
): ReusedVectors {
  if (storedVector === undefined) return { reused: [], missing: chunks };
  const reused: RawTableRow[] = [];
  const missing: ChunkToEmbed[] = [];
  for (const chunk of chunks) {
    const row = storedVector(chunk);
    if (row === undefined) missing.push(chunk);
    else reused.push(row);
  }
  return { reused, missing };
}
