// Near-duplicate guard for context selection (#204, O-F3; replaces Maximal Marginal Relevance, #4228).
//
// The token-budgeted assembler fills greedily by rank, so when several paraphrases of one fact sit at
// the top they can ALL be packed into the budget — three paraphrases of one fact crowd out three
// complementary facts. The guard walks the ranked list in rank order and defers a candidate ONLY when
// its embedding is at or above the "says the same" cosine threshold to a candidate it already kept.
// Everything else keeps its rank order; deferred candidates go behind all others, in their original
// relative order. A related-but-different memory (below the threshold) is never pushed back, and a
// candidate without an embedding is never deferred and never defers anything.
//
// Why not MMR: rank fusion compresses the fused scores into a narrow band, so the cosine penalty of
// MMR dominated after the first pick and acted as a farthest-point selection (an unrelated filler took
// a slot, one of two needed facts fell to rank ~100), and its cost was cubic in the candidate count.
//
// Bounded work: the assembler takes at most `limit` memories, so the walk stops as soon as `limit`
// candidates are kept. Every comparison is against at most `limit` kept vectors, which makes the cost
// linear in the number of candidates for a fixed limit. The unchecked tail keeps its rank order and
// lies behind the kept window, ahead of the deferred ones: it is only read when budget skipping leaves
// slots open.
//
// Pure & deterministic: same ranked list + same vectors + same threshold + same limit => same order.
// The default threshold is DEFAULT_NEAR_DUPLICATE_COSINE (types.ts); the server passes the embedding
// model's calibrated "same" threshold when one is configured.

import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";

// Cosine in [0,1], clamped like the rest of the stack (negative => 0). Length-mismatch / zero vector
// => 0 (never "the same").
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  const c = dot / (Math.sqrt(na) * Math.sqrt(nb));
  if (c <= 0) return 0;
  return Math.min(c, 1);
}

export interface NearDuplicateItem {
  readonly memoryId: MemoryId;
}

export interface NearDuplicateGuardOptions {
  // Cosine at or above which two memories say the same.
  readonly threshold: number;
  // How many candidates the assembler can take; the walk stops once this many are kept.
  readonly limit: number;
}

export interface NearDuplicateGuardResult<T> {
  readonly ordered: readonly T[];
  // Candidates moved behind all others because they repeat an earlier kept candidate.
  readonly deferredCount: number;
}

function repeatsKept(
  vec: Float32Array,
  keptVectors: readonly Float32Array[],
  threshold: number,
): boolean {
  return keptVectors.some((kept) => cosineSimilarity(vec, kept) >= threshold);
}

// Returns a NEW array holding the same items. With no embeddings the input order is preserved exactly.
export function deferNearDuplicates<T extends NearDuplicateItem>(
  ranked: readonly T[],
  embeddingById: ReadonlyMap<MemoryId, Float32Array>,
  options: NearDuplicateGuardOptions,
): NearDuplicateGuardResult<T> {
  if (embeddingById.size === 0) return { ordered: [...ranked], deferredCount: 0 };
  const kept: T[] = [];
  const keptVectors: Float32Array[] = [];
  const deferred: T[] = [];
  let next = 0;
  while (next < ranked.length && kept.length < options.limit) {
    const candidate = ranked[next];
    next += 1;
    if (candidate === undefined) continue;
    const vec = embeddingById.get(candidate.memoryId);
    if (vec !== undefined && repeatsKept(vec, keptVectors, options.threshold)) {
      deferred.push(candidate);
      continue;
    }
    kept.push(candidate);
    if (vec !== undefined) keptVectors.push(vec);
  }
  return { ordered: [...kept, ...ranked.slice(next), ...deferred], deferredCount: deferred.length };
}
