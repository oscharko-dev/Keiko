// Dense-leader floor of hybrid fusion (#4882): the dense lane's leaders never fall below their
// fused floor, a lift never takes the first position, and the fused order stays non-increasing.

import { describe, expect, it } from "vitest";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { checkProperty, type Random } from "../../../../tests/support/property-testing.js";
import {
  candidateKey,
  dedupeLexicalCandidates,
  fuseCandidates,
  keepDenseLeaders,
  keepLexicalCopy,
  type FusedCandidate,
  type LexicalCandidate,
} from "./scoped-vector-search.js";

const capsuleId = "cap-floor" as KnowledgeCapsuleId;

function candidate(
  chunkId: string,
  score: number,
  denseRank?: number,
  holdsRareExactTerm = false,
): FusedCandidate {
  return {
    chunkId,
    capsuleId,
    score,
    provenance: denseRank === undefined ? "lexical" : "both",
    ...(denseRank === undefined ? {} : { denseRank }),
    ...(holdsRareExactTerm ? { holdsRareExactTerm: true as const } : {}),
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
    fused.push(candidate(`c${String(i)}`, random.integer(1, 4) / 100, dense, random.chance(0.2)));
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

  // MultiHop identifier questions (#4882): the passage that holds the identifier must not be
  // passed by a dense leader that only resembles the question's template words.
  it("never lifts a dense leader past a passage that holds a rare exact term", () => {
    const top = candidate("lex-a", 0.04);
    const identifier = candidate("identifier", 0.03, undefined, true);
    const leader = candidate("dense-1", 0.01, 1);

    const order = keepDenseLeaders([top, identifier, candidate("lex-b", 0.02), leader]);

    expect(ids(order)).toEqual(["lex-a", "identifier", "dense-1", "lex-b"]);
    // Directly behind the identifier passage, the leader stays where it is.
    expect(keepDenseLeaders([top, identifier, leader])).toEqual([top, identifier, leader]);
  });

  it("stops a lift behind the last of several rare-exact passages", () => {
    const order = keepDenseLeaders([
      candidate("lex-a", 0.05),
      candidate("id-1", 0.04, undefined, true),
      candidate("lex-b", 0.03),
      candidate("id-2", 0.02, undefined, true),
      candidate("lex-c", 0.015),
      candidate("dense-1", 0.01, 1),
    ]);

    expect(ids(order)).toEqual(["lex-a", "id-1", "lex-b", "id-2", "dense-1", "lex-c"]);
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
        // Every leader reaches its floor, unless a rare-exact passage between floor and leader
        // stopped it.
        for (let rank = 1; rank <= 3; rank += 1) {
          const at = order.findIndex((entry) => entry.denseRank === rank);
          const floor = 2 * rank - 1;
          if (at <= floor) continue;
          const blocked = order.slice(floor, at).some((entry) => entry.holdsRareExactTerm === true);
          expect(blocked).toBe(true);
        }
        order.forEach((entry, index) => {
          const next = order[index + 1];
          if (next !== undefined) expect(entry.score).toBeGreaterThanOrEqual(next.score);
        });
        // A lifted leader never lands ahead of a rare-exact passage that was ahead of it.
        const before = new Map(sorted.map((entry, index) => [entry.chunkId, index]));
        order.forEach((entry, index) => {
          if (entry.denseLeaderLifted !== true) return;
          for (const later of order.slice(index + 1)) {
            if (later.holdsRareExactTerm !== true) continue;
            expect(before.get(later.chunkId) ?? 0).toBeGreaterThan(before.get(entry.chunkId) ?? 0);
          }
        });
      },
    });
  });
});

function lexical(chunkId: string, overrides: Partial<LexicalCandidate> = {}): LexicalCandidate {
  return {
    chunkId,
    capsuleId,
    bm25Score: -1,
    lexicalPriority: 0,
    coverage: 0.5,
    heldShare: 0.5,
    holdsQuestion: true,
    viaOrFallback: false,
    holdsRareExactTerm: false,
    ...overrides,
  };
}

// The identifier flag is a fact about the passage, so it must survive whichever copy of the
// passage wins a merge (#4882 review).
describe("rare-exact flag across copies of one passage (#4882)", () => {
  const rareCopy = lexical("p", { holdsRareExactTerm: true, coverage: 0.2 });
  const plainCopy = lexical("p", { coverage: 0.9 });
  const preferHigherCoverage = (a: LexicalCandidate, b: LexicalCandidate): number =>
    b.coverage - a.coverage;

  it("keeps the flag when the copy without it wins", () => {
    const kept = keepLexicalCopy(plainCopy, rareCopy, preferHigherCoverage);

    expect(kept.coverage).toBe(0.9);
    expect(kept.holdsRareExactTerm).toBe(true);
    expect(keepLexicalCopy(rareCopy, plainCopy, preferHigherCoverage).holdsRareExactTerm).toBe(
      true,
    );
  });

  it("keeps the copy that ranks best in the keyword lane, since either counts in full", () => {
    const strict = lexical("p", { coverage: 0.2, holdsRareExactTerm: true });
    const recovered = lexical("p", { coverage: 0.9, viaOrFallback: true });
    const plain = lexical("p", { coverage: 0.5 });
    for (const copies of [
      [strict, recovered, plain],
      [recovered, plain, strict],
      [plain, recovered, strict],
      [strict, plain, recovered],
    ]) {
      const [kept] = dedupeLexicalCandidates(copies, new Set([candidateKey(strict)]));
      expect(kept).toMatchObject({ coverage: 0.9, holdsRareExactTerm: true });
    }
  });

  it("keeps the first copy unchanged and never invents the flag", () => {
    expect(keepLexicalCopy(undefined, plainCopy, preferHigherCoverage)).toBe(plainCopy);
    const other = lexical("p", { coverage: 0.1 });
    expect(keepLexicalCopy(plainCopy, other, preferHigherCoverage)).toBe(plainCopy);
  });

  it("keeps the flag when a strict copy beats a rare-exact OR-fallback copy across legs", () => {
    const strict = lexical("p", { viaOrFallback: false });
    const fallback = lexical("p", { viaOrFallback: true, holdsRareExactTerm: true });

    const [kept] = dedupeLexicalCandidates([fallback, strict], new Set());

    expect(kept?.viaOrFallback).toBe(false);
    expect(kept?.holdsRareExactTerm).toBe(true);
  });
});

// FU-1219-53.1: the dense lane enters a passage first, and only the second part of the question knows
// that it holds a rare identifier.
describe("fuseCandidates", () => {
  const dense = ["a", "b", "c", "p"].map((id, index) => ({
    capsuleId,
    chunkId: id,
    laneId: "lane",
    score: 0.9 - index * 0.1,
    laneKey: "lane",
  }));

  it.each([
    ["plain copy first", [lexical("p"), lexical("p", { holdsRareExactTerm: true })]],
    ["flagged copy first", [lexical("p", { holdsRareExactTerm: true }), lexical("p")]],
  ])("keeps the rare-term flag of a passage the dense lane holds, %s", (_order, copies) => {
    const kept = dedupeLexicalCandidates(copies, new Set(dense.map(candidateKey)));
    const fused = fuseCandidates(dense, kept, 10);
    const passage = fused.find((candidate) => candidate.chunkId === "p");
    expect(passage).toMatchObject({ denseRank: 4, holdsRareExactTerm: true });
  });

  // FU-1219-57.1: "Where is E410 mentioned?" shares only its identifier with the passage it asks for.
  it("ranks the keyword-only passage of a rare identifier with the dense lane's best", () => {
    const named = lexical("named", { coverage: 0.4, holdsRareExactTerm: true });
    const order = fuseCandidates(dense, [named], 10).map((candidate) => candidate.chunkId);
    expect(order.slice(0, 2).sort()).toEqual(["a", "named"]);
  });

  it("counts a recovered copy in full too once the passage holds a rare identifier", () => {
    const recovered = lexical("p", { coverage: 0.4, viaOrFallback: true });
    const scoreOf = (copy: LexicalCandidate): number =>
      fuseCandidates(dense, [copy], 10).find((candidate) => candidate.chunkId === "p")?.score ?? 0;
    expect(scoreOf({ ...recovered, holdsRareExactTerm: true }) - scoreOf(recovered)).toBeCloseTo(
      1 / 61,
    );
  });

  it("still scales a passage without a rare identifier by the share of the question it holds", () => {
    const fused = fuseCandidates(dense, [lexical("shared-word", { coverage: 0.4 })], 10);
    expect(fused.at(-1)?.chunkId).toBe("shared-word");
  });
});

// Several parts of one question can find the same passage (#4842): the copy that adds most to it in
// fusion keeps the credit.
describe("dedupeLexicalCandidates", () => {
  const strict = lexical("p", { coverage: 0.2, viaOrFallback: false });
  const recovered = lexical("p", { coverage: 1, viaOrFallback: true });
  const keptOf = (
    copies: readonly LexicalCandidate[],
    denseHeld: boolean,
  ): LexicalCandidate | undefined =>
    dedupeLexicalCandidates(copies, new Set(denseHeld ? copies.map(candidateKey) : []))[0];

  it("keeps the recovered copy of a keyword-only passage when it covers far more", () => {
    expect(keptOf([strict, recovered], false)).toBe(recovered);
    expect(keptOf([recovered, strict], false)).toBe(recovered);
  });

  it("keeps the strict copy where the dense lane holds the passage too", () => {
    expect(keptOf([strict, recovered], true)).toBe(strict);
    expect(keptOf([recovered, strict], true)).toBe(strict);
  });

  it("keeps the copy that ranks first in the keyword lane when both weigh the same", () => {
    const half = lexical("p", { coverage: 0.5, viaOrFallback: false });
    expect(keptOf([recovered, half], false)).toBe(recovered);
    expect(keptOf([half, recovered], false)).toBe(recovered);
  });
});
