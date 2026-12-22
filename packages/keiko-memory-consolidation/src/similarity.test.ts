import { describe, expect, it } from "vitest";

import {
  bigramTokens,
  jaccardSimilarityPrepared,
  normalizeBody,
  prepareBody,
} from "./similarity.js";

describe("normalizeBody", () => {
  it("lowercases", () => {
    expect(normalizeBody("Hello WORLD")).toBe("hello world");
  });

  it("collapses internal whitespace runs to a single space", () => {
    expect(normalizeBody("a  b\t\tc\n\nd")).toBe("a b c d");
  });

  it("trims leading and trailing whitespace", () => {
    expect(normalizeBody("   hi   ")).toBe("hi");
  });

  it("strips ASCII punctuation but keeps letters, digits, and underscores collapsed", () => {
    // Punctuation is REMOVED, not replaced with a space. "it's" -> "its". This is intentional:
    // replacing with whitespace would create false bigram boundaries on punctuation-heavy bodies.
    expect(normalizeBody("hello, world! its 2026.")).toBe("hello world its 2026");
  });

  it("returns empty string for empty input", () => {
    expect(normalizeBody("")).toBe("");
  });

  it("returns empty string for whitespace-only input", () => {
    expect(normalizeBody("   \t \n  ")).toBe("");
  });

  it("removes NUL bytes (defence-in-depth against sentinel injection)", () => {
    expect(normalizeBody("a\0b")).toBe("ab");
  });

  it("preserves unicode letters and removes (not replaces) punctuation between them", () => {
    expect(normalizeBody("cafe;;test")).toBe("cafetest");
  });
});

describe("bigramTokens", () => {
  it("returns character bigrams of a normalized string", () => {
    expect(bigramTokens("abcd")).toEqual(new Set(["ab", "bc", "cd"]));
  });

  it("returns an empty set for strings of length less than 2", () => {
    expect(bigramTokens("")).toEqual(new Set());
    expect(bigramTokens("a")).toEqual(new Set());
  });

  it("deduplicates repeated bigrams", () => {
    expect(bigramTokens("abab")).toEqual(new Set(["ab", "ba"]));
  });
});

describe("jaccardSimilarityPrepared", () => {
  it("returns 1 for identical inputs", () => {
    expect(jaccardSimilarityPrepared(prepareBody("hello world"), prepareBody("hello world"))).toBe(
      1,
    );
  });

  it("returns 1 for the empty/empty case (vacuously similar)", () => {
    expect(jaccardSimilarityPrepared(prepareBody(""), prepareBody(""))).toBe(1);
  });

  it("returns 0 when one side is empty and the other is not", () => {
    expect(jaccardSimilarityPrepared(prepareBody(""), prepareBody("hello"))).toBe(0);
    expect(jaccardSimilarityPrepared(prepareBody("hello"), prepareBody(""))).toBe(0);
  });

  it("returns 0 for fully disjoint bigram sets", () => {
    expect(jaccardSimilarityPrepared(prepareBody("ab"), prepareBody("xy"))).toBe(0);
  });

  it("returns a value strictly between 0 and 1 for partial overlap", () => {
    const score = jaccardSimilarityPrepared(
      prepareBody("user prefers tabs"),
      prepareBody("user prefers spaces"),
    );
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThan(1);
  });

  it("is symmetric", () => {
    const a = "user prefers dark mode";
    const b = "the user likes dark mode";
    expect(jaccardSimilarityPrepared(prepareBody(a), prepareBody(b))).toBe(
      jaccardSimilarityPrepared(prepareBody(b), prepareBody(a)),
    );
  });

  it("is deterministic across calls", () => {
    const a = "the build always uses tabs";
    const b = "the build always uses spaces";
    expect(jaccardSimilarityPrepared(prepareBody(a), prepareBody(b))).toBe(
      jaccardSimilarityPrepared(prepareBody(a), prepareBody(b)),
    );
  });
});
