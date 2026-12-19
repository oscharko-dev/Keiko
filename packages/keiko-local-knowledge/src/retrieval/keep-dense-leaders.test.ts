// Dense-leader floor of hybrid fusion (#4882): the dense lane's leaders never fall below their
// fused floor, a lift never takes the first position, and the fused order stays non-increasing.

import { describe, expect, it } from "vitest";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { checkProperty, type Random } from "../../../../tests/support/property-testing.js";
import { keepDenseLeaders, type FusedCandidate } from "./scoped-vector-search.js";

const capsuleId = "cap-floor" as KnowledgeCapsuleId;

function candidate(chunkId: string, score: number, denseRank?: number): FusedCandidate {
  return {
    chunkId,
    capsuleId,
    score,
    provenance: denseRank === undefined ? "lexical" : "both",
    ...(denseRank === undefined ? {} : { denseRank }),
  };
}

function ids(order: readonly FusedCandidate[]): readonly string[] {
  return order.map((entry) => entry.chunkId);
}

function generateFused(random: Random): FusedCandidate[] {
  const length = random.integer(0, 14);
  const ranks = new Set<number>();
  const fused: FusedCandidate[] = [];
  for (let i = 0; i < length; i += 1) {
    const rank = random.integer(1, 8);
    const dense = random.chance(0.5) && !ranks.has(rank) ? rank : undefined;
    if (dense !== undefined) ranks.add(dense);
    // Few distinct scores, so ties are common.
    fused.push(candidate(`c${String(i)}`, random.integer(1, 4) / 100, dense));
  }
  return fused.sort((a, b) => b.score - a.score);
}

describe("keepDenseLeaders (#4882)", () => {
  it("lifts a buried dense leader to its floor without passing the first position", () => {
    const sorted = [
      candidate("lex-a", 0.03),
      candidate("lex-b", 0.03),
      candidate("lex-c", 0.03),
      candidate("lex-d", 0.02),
      candidate("lex-e", 0.02),
      candidate("dense-1", 0.01, 1),
    ];

    const order = keepDenseLeaders(sorted);

    expect(ids(order)).toEqual(["lex-a", "dense-1", "lex-b", "lex-c", "lex-d", "lex-e"]);
    // Tied with the candidates around it, the lift never outscores the first position.
    expect(order[1]?.score).toBe(0.03);
    expect(order[1]?.denseLeaderLifted).toBe(true);
  });

  it("leaves an order alone when every leader is at or above its floor", () => {
    const sorted = [
      candidate("dense-2", 0.04, 2),
      candidate("dense-1", 0.03, 1),
      candidate("lex-a", 0.02),
      candidate("dense-3", 0.01, 3),
    ];

    expect(keepDenseLeaders(sorted)).toEqual(sorted);
    expect(keepDenseLeaders([candidate("lex-a", 0.02), candidate("lex-b", 0.01)])).toEqual([
      candidate("lex-a", 0.02),
      candidate("lex-b", 0.01),
    ]);
  });

  it("keeps the first position, every floor and a non-increasing order for any fused list", async () => {
    await checkProperty({
      name: "dense-leader floor",
      generate: generateFused,
      property: (sorted) => {
        const order = keepDenseLeaders(sorted);
        expect(order).toHaveLength(sorted.length);
        if (sorted.length > 0) expect(order[0]?.chunkId).toBe(sorted[0]?.chunkId);
        for (let rank = 1; rank <= 3; rank += 1) {
          const at = order.findIndex((entry) => entry.denseRank === rank);
          if (at !== -1) expect(at).toBeLessThanOrEqual(Math.max(2 * rank - 1, 0));
        }
        order.forEach((entry, index) => {
          const next = order[index + 1];
          if (next !== undefined) expect(entry.score).toBeGreaterThanOrEqual(next.score);
        });
      },
    });
  });
});
