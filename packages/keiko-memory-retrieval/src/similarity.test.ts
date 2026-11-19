import { describe, expect, it } from "vitest";

import { cosineSimilarity } from "./similarity.js";

describe("cosineSimilarity", () => {
  it("is 1 for identical vectors and 0 for orthogonal ones", () => {
    const v = Float32Array.from([1, 2, 3]);
    expect(cosineSimilarity(v, Float32Array.from([2, 4, 6]))).toBeCloseTo(1);
    expect(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([0, 1]))).toBe(0);
  });

  it("clamps opposite vectors (negative cosine) to 0", () => {
    expect(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([-1, 0]))).toBe(0);
  });

  it("is 0 for a length mismatch, an empty vector and a zero norm", () => {
    expect(cosineSimilarity(Float32Array.from([1, 2]), Float32Array.from([1, 2, 3]))).toBe(0);
    expect(cosineSimilarity(new Float32Array(0), new Float32Array(0))).toBe(0);
    expect(cosineSimilarity(Float32Array.from([0, 0]), Float32Array.from([1, 1]))).toBe(0);
  });
});
