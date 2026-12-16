import { describe, expect, it } from "vitest";

import { reorderByMmr, DEFAULT_MMR_LAMBDA, type MmrItem } from "./diversity.js";
import { memoryId } from "./_support.js";

// The save path's same-fact rule, as the caller supplies it: here every pair states one fact.
const ALWAYS_SAME = (): boolean => true;

function item(id: string, score: number): MmrItem {
  return { memoryId: memoryId(id), score };
}

// Three "duplicate" vectors (cosine ~1 to each other) and one orthogonal "novel" vector.
const DUP = Float32Array.from([1, 0, 0]);
const DUP2 = Float32Array.from([0.99, 0.01, 0]);
const DUP3 = Float32Array.from([0.98, 0.02, 0]);
const NOVEL = Float32Array.from([0, 1, 0]);

describe("reorderByMmr (#204, O-F3)", () => {
  it("is a no-op (byte-identical order) when no embeddings are supplied", () => {
    const ranked = [item("a", 0.9), item("b", 0.8), item("c", 0.7)];
    expect(reorderByMmr(ranked, new Map())).toEqual(ranked);
  });

  it("is a no-op when lambda >= 1 (pure relevance)", () => {
    const ranked = [item("a", 0.9), item("b", 0.8), item("c", 0.7)];
    const vecs = new Map([
      [memoryId("a"), DUP],
      [memoryId("b"), DUP2],
      [memoryId("c"), NOVEL],
    ]);
    expect(reorderByMmr(ranked, vecs, 1)).toEqual(ranked);
  });

  it("promotes a novel memory ahead of a near-duplicate of the top result", () => {
    // Rank order: dup1 (0.9) > dup2 (0.85) > novel (0.6). dup2 is near-identical to dup1; the lower-
    // ranked-but-novel item should be pulled up ahead of dup2 once dup1 is selected.
    const ranked = [item("dup1", 0.9), item("dup2", 0.85), item("novel", 0.6)];
    const vecs = new Map([
      [memoryId("dup1"), DUP],
      [memoryId("dup2"), DUP2],
      [memoryId("novel"), NOVEL],
    ]);
    const order = reorderByMmr(ranked, vecs, 0.7, ALWAYS_SAME).map((i) => String(i.memoryId));
    expect(order[0]).toBe("dup1");
    expect(order[1]).toBe("novel");
    expect(order[2]).toBe("dup2");
  });

  it("keeps the most relevant first and breaks ties on original rank (deterministic)", () => {
    const ranked = [item("a", 0.9), item("b", 0.9), item("c", 0.9)];
    const vecs = new Map([
      [memoryId("a"), DUP],
      [memoryId("b"), DUP2],
      [memoryId("c"), DUP3],
    ]);
    // All near-duplicates; the first pick is the top-ranked, then the order stays stable by rank.
    const order = reorderByMmr(ranked, vecs, DEFAULT_MMR_LAMBDA).map((i) => String(i.memoryId));
    expect(order[0]).toBe("a");
    expect(order).toHaveLength(3);
    expect(new Set(order)).toEqual(new Set(["a", "b", "c"]));
  });

  it("treats a candidate with no embedding as maximally novel (no diversity penalty)", () => {
    // 'noemb' has no vector: maxSimilarity must short-circuit to 0 and it must never be pushed to the
    // selected-vector set. With three items the MMR loop runs; the no-embedding item keeps its score.
    const ranked = [item("dup1", 0.9), item("dup2", 0.85), item("noemb", 0.84)];
    const vecs = new Map([
      [memoryId("dup1"), DUP],
      [memoryId("dup2"), DUP2],
    ]);
    const order = reorderByMmr(ranked, vecs, 0.7, ALWAYS_SAME).map((i) => String(i.memoryId));
    expect(order[0]).toBe("dup1");
    // noemb (novel, penalty 0) is pulled ahead of dup2 (near-identical to dup1).
    expect(order[1]).toBe("noemb");
    expect(order[2]).toBe("dup2");
  });

  it("scores degenerate vectors as zero similarity (length mismatch, zero norm, opposite)", () => {
    // Each non-top candidate exercises one defensive cosine branch against the selected top vector:
    //   wronglen -> length mismatch    zero -> zero magnitude    opposite -> non-positive cosine
    // All yield similarity 0, so the loop completes and every item survives in score order.
    const ranked = [
      item("top", 0.9),
      item("opposite", 0.8),
      item("wronglen", 0.7),
      item("zero", 0.6),
    ];
    const vecs = new Map([
      [memoryId("top"), Float32Array.from([1, 0, 0])],
      [memoryId("opposite"), Float32Array.from([-1, 0, 0])],
      [memoryId("wronglen"), Float32Array.from([1, 0])],
      [memoryId("zero"), Float32Array.from([0, 0, 0])],
    ]);
    const order = reorderByMmr(ranked, vecs, 0.7).map((i) => String(i.memoryId));
    expect(order[0]).toBe("top");
    expect(order).toHaveLength(4);
    expect(new Set(order)).toEqual(new Set(["top", "opposite", "wronglen", "zero"]));
  });

  it("returns a copy (not the same reference) on the inert path", () => {
    const ranked = [item("a", 0.9), item("b", 0.8)];
    const out = reorderByMmr(ranked, new Map());
    expect(out).toEqual(ranked);
    expect(out).not.toBe(ranked);
  });

  // #4698 two-memories lab: two distinct decisions resemble each other (cosine about 0.9), the second
  // is clearly more relevant than the novel rest, so it keeps its seat instead of being pushed below
  // the context cap.
  it("keeps a clearly more relevant memory's seat even when it resembles the chosen one", () => {
    const atlas = Float32Array.from([0.9, 0.436, 0]);
    const ranked = [
      item("borealis", 1),
      item("atlas", 0.9),
      ...["n1", "n2", "n3", "n4", "n5"].map((id) => item(id, 0.6)),
    ];
    const vecs = new Map([
      [memoryId("borealis"), DUP],
      [memoryId("atlas"), atlas],
      ...["n1", "n2", "n3", "n4", "n5"].map(
        (id, index) =>
          [memoryId(id), Float32Array.from([0, Math.cos(index), Math.sin(index)])] as const,
      ),
    ]);
    const order = reorderByMmr(ranked, vecs, DEFAULT_MMR_LAMBDA).map((i) => String(i.memoryId));
    expect(order.slice(0, 2)).toEqual(["borealis", "atlas"]);
  });

  it("still reorders within the band: a novel memory of nearly equal relevance goes first", () => {
    const ranked = [item("top", 1), item("near", 0.95), item("novel", 0.93), item("low", 0.2)];
    const vecs = new Map([
      [memoryId("top"), DUP],
      [memoryId("near"), Float32Array.from([0.9, 0.436, 0])],
      [memoryId("novel"), NOVEL],
      [memoryId("low"), Float32Array.from([0, 0, 1])],
    ]);
    const order = reorderByMmr(ranked, vecs, DEFAULT_MMR_LAMBDA).map((i) => String(i.memoryId));
    expect(order).toEqual(["top", "novel", "near", "low"]);
  });

  // Rank fusion (the default) scores rank r as 61/(60+r) of the best case, so the top of the list
  // differs by a few percent only. The band follows the list's own spread, so the second most
  // relevant memory still keeps a seat inside a cap of six among twenty novel ones.
  it("keeps the second memory's seat under rank-fusion scores", () => {
    const rrf = (rank: number): number => 61 / (60 + rank);
    const ranked = [
      item("borealis", rrf(1)),
      item("atlas", rrf(2)),
      ...Array.from({ length: 18 }, (_, index) => item(`n${String(index)}`, rrf(index + 3))),
    ];
    const vecs = new Map<ReturnType<typeof memoryId>, Float32Array>();
    vecs.set(memoryId("borealis"), Float32Array.from([1, 0, 0, 0]));
    vecs.set(memoryId("atlas"), Float32Array.from([0.9, 0.436, 0, 0]));
    for (let index = 0; index < 18; index += 1) {
      const angle = (index * Math.PI) / 36;
      vecs.set(
        memoryId(`n${String(index)}`),
        Float32Array.from([0, 0, Math.cos(angle), Math.sin(angle)]),
      );
    }
    const order = reorderByMmr(ranked, vecs, DEFAULT_MMR_LAMBDA).map((i) => String(i.memoryId));
    expect(order.indexOf("atlas")).toBeLessThan(3);
  });

  it("gives a true duplicate no seat: a less relevant novel memory outside its band goes ahead", () => {
    const ranked = [item("a", 1), item("a-again", 0.99), item("novel", 0.8)];
    const vecs = new Map([
      [memoryId("a"), DUP],
      [memoryId("a-again"), DUP2],
      [memoryId("novel"), NOVEL],
    ]);
    const order = reorderByMmr(ranked, vecs, DEFAULT_MMR_LAMBDA, ALWAYS_SAME).map((i) =>
      String(i.memoryId),
    );
    expect(order).toEqual(["a", "novel", "a-again"]);
  });

  // #4698 lab: "batch window starts at 02:20" and "... at 02:50" lie at cosine 0.994 and are two
  // facts. Similarity alone never makes a duplicate, so both keep their seats; the same pair under a
  // same-fact rule that calls them one fact gives the second no seat.
  it("keeps two different values of one question seated however close their vectors lie", () => {
    const ranked = [item("0220", 1), item("0250", 0.99), item("novel", 0.8)];
    const vecs = new Map([
      [memoryId("0220"), DUP],
      [memoryId("0250"), DUP2],
      [memoryId("novel"), NOVEL],
    ]);
    const differentFacts = (): boolean => false;
    for (const sameFact of [undefined, differentFacts]) {
      const order = reorderByMmr(ranked, vecs, DEFAULT_MMR_LAMBDA, sameFact).map((i) =>
        String(i.memoryId),
      );
      expect(order).toEqual(["0220", "0250", "novel"]);
    }
  });
});
