import { describe, expect, it } from "vitest";

import { comparisonIncludesOption } from "./decision-text.js";

describe("comparisonIncludesOption", () => {
  it.each([
    ["I compared cork with felt, which is cheap", "felt"],
    ["I compared cork, which is cheap, with felt", "cork"],
    ["I compared cork, which is cheap, and felt", "felt"],
    ["Ich habe Kork mit Filz, der billig ist, verglichen", "filz"],
  ])("reads an aside as part of its option (%s)", (comparison, option) => {
    expect(comparisonIncludesOption(comparison, option)).toBe(true);
  });

  it.each([
    ["I compared cork with felt, that, and wool", "wool"],
    ["I compared cork, which is cheap, felt and wool", "wool"],
    ["I compared cork, felt, and wool", "wool"],
    ["Ich habe Kork, der billig ist, Filz und Wolle verglichen", "wolle"],
  ])("reads a list of three as no two-way comparison (%s)", (comparison, option) => {
    expect(comparisonIncludesOption(comparison, option)).toBe(false);
  });
});
