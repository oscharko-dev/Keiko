import { describe, expect, it } from "vitest";

import { cosineSimilarity, deferNearDuplicates, type NearDuplicateItem } from "./diversity.js";
import { memoryId } from "./_support.js";
import { DEFAULT_NEAR_DUPLICATE_COSINE } from "./types.js";

function item(id: string): NearDuplicateItem {
  return { memoryId: memoryId(id) };
}

const OPTIONS = { threshold: DEFAULT_NEAR_DUPLICATE_COSINE, limit: 6 } as const;
const ids = (items: readonly NearDuplicateItem[]): readonly string[] =>
  items.map((i) => String(i.memoryId));

// Three paraphrases (cosine >= 0.95 among them) and complementary facts on other axes.
const FACT = Float32Array.from([1, 0, 0]);
const PARAPHRASE_2 = Float32Array.from([0.99, 0.01, 0]);
const PARAPHRASE_3 = Float32Array.from([0.98, 0.02, 0]);
const OTHER = Float32Array.from([0, 1, 0]);
const THIRD = Float32Array.from([0, 0, 1]);

describe("deferNearDuplicates (#204, O-F3)", () => {
  it("is a no-op (byte-identical order, nothing deferred) when no embeddings are supplied", () => {
    const ranked = [item("a"), item("b"), item("c")];
    const result = deferNearDuplicates(ranked, new Map(), OPTIONS);
    expect(result.ordered).toEqual(ranked);
    expect(result.deferredCount).toBe(0);
  });

  it("returns a copy, not the same reference, on the inert path", () => {
    const ranked = [item("a"), item("b")];
    expect(deferNearDuplicates(ranked, new Map(), OPTIONS).ordered).not.toBe(ranked);
  });

  it("supplies complementary facts before the second and third paraphrase of one fact", () => {
    // The documented intent of the stage: three paraphrases of one fact must not crowd out the
    // complementary facts that rank below them.
    const ranked = [item("p1"), item("p2"), item("p3"), item("other"), item("third")];
    const vecs = new Map([
      [memoryId("p1"), FACT],
      [memoryId("p2"), PARAPHRASE_2],
      [memoryId("p3"), PARAPHRASE_3],
      [memoryId("other"), OTHER],
      [memoryId("third"), THIRD],
    ]);
    const result = deferNearDuplicates(ranked, vecs, { ...OPTIONS, limit: 3 });
    expect(ids(result.ordered).slice(0, 3)).toEqual(["p1", "other", "third"]);
    expect(ids(result.ordered).slice(3)).toEqual(["p2", "p3"]);
    expect(result.deferredCount).toBe(2);
  });

  it("never pushes back a related but different memory below the threshold", () => {
    const related = Float32Array.from([0.9, 0.436, 0]); // cosine about 0.9 to FACT
    const vecs = new Map([
      [memoryId("a"), FACT],
      [memoryId("b"), related],
    ]);
    expect(cosineSimilarity(FACT, related)).toBeLessThan(DEFAULT_NEAR_DUPLICATE_COSINE);
    const result = deferNearDuplicates([item("a"), item("b")], vecs, OPTIONS);
    expect(ids(result.ordered)).toEqual(["a", "b"]);
    expect(result.deferredCount).toBe(0);
  });

  it("defers at exactly the threshold (at or above)", () => {
    const ranked = [item("a"), item("b")];
    const vecs = new Map([
      [memoryId("a"), FACT],
      [memoryId("b"), FACT],
    ]);
    const result = deferNearDuplicates(ranked, vecs, { threshold: 1, limit: 6 });
    expect(result.deferredCount).toBe(1);
  });

  it("never defers a candidate without an embedding and never lets it defer anything", () => {
    const ranked = [item("p1"), item("noemb"), item("p2"), item("other")];
    const vecs = new Map([
      [memoryId("p1"), FACT],
      [memoryId("p2"), PARAPHRASE_2],
      [memoryId("other"), OTHER],
    ]);
    const result = deferNearDuplicates(ranked, vecs, OPTIONS);
    expect(ids(result.ordered)).toEqual(["p1", "noemb", "other", "p2"]);
    expect(result.deferredCount).toBe(1);
  });

  it("compares only against kept candidates: a deferred paraphrase defers nothing itself", () => {
    // c is close to b but not to a; b is deferred (repeats a), so c is judged against a only.
    const b = Float32Array.from([0.99, 0.14, 0]);
    const c = Float32Array.from([0.9613, 0.2756, 0]); // 16 degrees from FACT, 8 from b
    expect(cosineSimilarity(FACT, b)).toBeGreaterThanOrEqual(DEFAULT_NEAR_DUPLICATE_COSINE);
    expect(cosineSimilarity(b, c)).toBeGreaterThanOrEqual(DEFAULT_NEAR_DUPLICATE_COSINE);
    expect(cosineSimilarity(FACT, c)).toBeLessThan(DEFAULT_NEAR_DUPLICATE_COSINE);
    const vecs = new Map([
      [memoryId("a"), FACT],
      [memoryId("b"), b],
      [memoryId("c"), c],
    ]);
    const result = deferNearDuplicates([item("a"), item("b"), item("c")], vecs, OPTIONS);
    expect(ids(result.ordered)).toEqual(["a", "c", "b"]);
  });

  it("stops the walk once the limit is kept: the tail keeps rank order behind the kept window", () => {
    const ranked = [item("a"), item("b"), item("c"), item("d")];
    const vecs = new Map([
      [memoryId("a"), FACT],
      [memoryId("b"), OTHER],
      [memoryId("c"), PARAPHRASE_2],
      [memoryId("d"), THIRD],
    ]);
    // limit 2: a and b are kept; c (a paraphrase) is in the unchecked tail and is neither compared
    // nor deferred.
    const result = deferNearDuplicates(ranked, vecs, { ...OPTIONS, limit: 2 });
    expect(ids(result.ordered)).toEqual(["a", "b", "c", "d"]);
    expect(result.deferredCount).toBe(0);
  });

  it("scores degenerate vectors as zero similarity (length mismatch, zero norm, opposite)", () => {
    const top = Float32Array.from([1, 0, 0]);
    expect(cosineSimilarity(top, Float32Array.from([-1, 0, 0]))).toBe(0);
    expect(cosineSimilarity(top, Float32Array.from([1, 0]))).toBe(0);
    expect(cosineSimilarity(top, Float32Array.from([0, 0, 0]))).toBe(0);
    const vecs = new Map([
      [memoryId("top"), top],
      [memoryId("opposite"), Float32Array.from([-1, 0, 0])],
      [memoryId("wronglen"), Float32Array.from([1, 0])],
      [memoryId("zero"), Float32Array.from([0, 0, 0])],
    ]);
    const ranked = [item("top"), item("opposite"), item("wronglen"), item("zero")];
    const result = deferNearDuplicates(ranked, vecs, OPTIONS);
    expect(ids(result.ordered)).toEqual(["top", "opposite", "wronglen", "zero"]);
    expect(result.deferredCount).toBe(0);
  });
});
