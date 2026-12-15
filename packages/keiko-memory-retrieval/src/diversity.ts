// Maximal Marginal Relevance (MMR) re-ordering for context selection (#204, O-F3).
//
// The token-budgeted assembler fills greedily by rank, so when several near-duplicate memories sit at
// the top they can ALL be packed into the budget — three paraphrases of one fact crowd out three
// complementary facts. MMR (Carbonell & Goldstein 1998) re-orders the ranked list to balance
// relevance against novelty relative to what is already chosen:
//
//   next = argmax_d [ lambda * score(d) - (1 - lambda) * max_{s in selected} cosine(d, s) ]
//
// Pure & deterministic: same ranked list + same vectors + same lambda => same order. Ties break on
// the ORIGINAL rank index, so the output is stable and, with lambda = 1 (or no vectors), byte-equal
// to the input order. A candidate with no embedding incurs zero diversity penalty (treated as
// maximally novel) — the worst case is "behaves like today", never a regression.

import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";

export const DEFAULT_MMR_LAMBDA = 0.7;

// The seat rule (#4698 two-memories lab): diversity may reorder memories only within a relevance
// band. A candidate is eligible for the next place only when its score is within this band of the
// most relevant remaining candidate, so a clearly more relevant memory keeps its seat ahead of a
// less relevant but more novel one, even when it resembles a memory already chosen ("I chose
// CockroachDB for project Atlas" next to "I chose ArangoDB for project Borealis"). The band is this
// share of the list's own score spread, not an absolute width: rank fusion compresses the top of
// the list (1/(60+rank)), so an absolute width would hold all of it and change nothing.
export const MMR_RELEVANCE_BAND = 0.1;
// A true duplicate of a chosen memory holds no seat: its relevance is already in the context, so it
// neither raises the band nor keeps a place ahead of a novel memory. Similarity alone never makes a
// duplicate (#4698 lab: "starts at 02:20" and "starts at 02:50" lie at cosine 0.994): a candidate
// this close to a chosen memory is a duplicate only when the caller's same-fact rule, the one the
// save path merges by, says both state one fact. Without that rule nothing is a duplicate.
export const MMR_DUPLICATE_COSINE = 0.95;

// Cosine in [0,1], clamped like the rest of the stack (negative => 0). Length-mismatch / zero vector
// => 0 (no penalty).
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

export interface MmrItem {
  readonly memoryId: MemoryId;
  readonly score: number;
}

/** Whether two memories state one fact: the save path's rule, supplied by the caller. */
export type MmrSameFact = (a: MemoryId, b: MemoryId) => boolean;

interface MmrState {
  readonly remaining: MmrItem[];
  readonly maxSimilarity: number[];
  readonly duplicate: boolean[];
}

// Index in `remaining` of the highest MMR value. Strict `>` so ties keep the earlier (higher-ranked)
// candidate, since `remaining` preserves the input order — that makes the result deterministic.
function bestMmrIndex(
  state: MmrState,
  seat: { readonly lambda: number; readonly band: number },
): number {
  const { remaining, maxSimilarity } = state;
  const { lambda } = seat;
  const floor = seatFloor(state) - seat.band;
  let bestPos = 0;
  let bestValue = -Infinity;
  for (let i = 0; i < remaining.length; i += 1) {
    const cand = remaining[i];
    if (cand === undefined || cand.score < floor) continue;
    const value = lambda * cand.score - (1 - lambda) * (maxSimilarity[i] ?? 0);
    if (value > bestValue) {
      bestValue = value;
      bestPos = i;
    }
  }
  return bestPos;
}

// The band's width: its share of the spread between the most and the least relevant input score.
// Only finite scores count; a list with no spread reorders exact ties only.
function relevanceBand(ranked: readonly MmrItem[]): number {
  const scores = ranked.map((item) => item.score).filter((score) => Number.isFinite(score));
  if (scores.length === 0) return 0;
  return MMR_RELEVANCE_BAND * (Math.max(...scores) - Math.min(...scores));
}

// The score of the most relevant remaining candidate that is not a true duplicate of a chosen one;
// the band below it is eligible for the next place. When only duplicates remain, all compete.
function seatFloor(state: MmrState): number {
  let top = -Infinity;
  for (let i = 0; i < state.remaining.length; i += 1) {
    const cand = state.remaining[i];
    if (cand === undefined || state.duplicate[i] === true) continue;
    if (cand.score > top) top = cand.score;
  }
  return top;
}

// Each candidate's highest cosine to the selected vectors is kept and raised by the one vector just
// selected, instead of being recomputed against every selected vector on every pick: the same maxima,
// so the same order, with one cosine per remaining candidate and pick (#4228). Recomputing made a
// window of a few hundred admitted memories cost millions of cosines per question.
function raiseBySelected(
  state: MmrState,
  embeddingById: ReadonlyMap<MemoryId, Float32Array>,
  chosen: { readonly memoryId: MemoryId; readonly vector: Float32Array },
  sameFact: MmrSameFact | undefined,
): void {
  const { remaining, maxSimilarity, duplicate } = state;
  for (let i = 0; i < remaining.length; i += 1) {
    const cand = remaining[i];
    const vec = cand === undefined ? undefined : embeddingById.get(cand.memoryId);
    if (cand === undefined || vec === undefined) continue;
    const sim = cosineSimilarity(vec, chosen.vector);
    if (sim > (maxSimilarity[i] ?? 0)) maxSimilarity[i] = sim;
    if (sim >= MMR_DUPLICATE_COSINE && sameFact?.(cand.memoryId, chosen.memoryId) === true) {
      duplicate[i] = true;
    }
  }
}

// Re-orders `ranked` by MMR. Returns a NEW array of the same items. When `embeddingById` is empty or
// lambda >= 1, the input order is preserved exactly (the diversity term is inert).
export function reorderByMmr<T extends MmrItem>(
  ranked: readonly T[],
  embeddingById: ReadonlyMap<MemoryId, Float32Array>,
  lambda: number = DEFAULT_MMR_LAMBDA,
  sameFact?: MmrSameFact,
): readonly T[] {
  if (ranked.length <= 2 || embeddingById.size === 0 || lambda >= 1) {
    return [...ranked];
  }
  const remaining = [...ranked];
  const state: MmrState = {
    remaining,
    maxSimilarity: remaining.map(() => 0),
    duplicate: remaining.map(() => false),
  };
  const selected: T[] = [];
  const seat = { lambda, band: relevanceBand(ranked) };
  while (remaining.length > 0) {
    const pos = bestMmrIndex(state, seat);
    const chosen = remaining.splice(pos, 1)[0];
    state.maxSimilarity.splice(pos, 1);
    state.duplicate.splice(pos, 1);
    if (chosen === undefined) break;
    selected.push(chosen);
    const vector = embeddingById.get(chosen.memoryId);
    if (vector !== undefined) {
      raiseBySelected(state, embeddingById, { memoryId: chosen.memoryId, vector }, sameFact);
    }
  }
  return selected;
}
