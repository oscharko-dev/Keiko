import { describe, expect, it } from "vitest";
import { normalizeMemoryText, sameMemoryWord, tokenizeMemoryText } from "./memory-text.js";

describe("known lexical gaps (#4205 D9, until step 6)", () => {
  it.each([
    ["Hindi", "दिन", "दीन"],
    ["Thai", "กี่", "ก"],
    ["Arabic", "عَلَم", "عِلْم"],
  ])("loses meaning-bearing marks in %s", (_language, first, second) => {
    expect(normalizeMemoryText(first)).toBe(normalizeMemoryText(second));
  });

  it("folds German sharp s into two letters", () => {
    expect(normalizeMemoryText("Maße")).toBe(normalizeMemoryText("Masse"));
  });

  it("treats a shared prefix as an inflection even for unrelated words", () => {
    expect(sameMemoryWord("port", "portal")).toBe(true);
    expect(sameMemoryWord("port", "portable")).toBe(false);
  });

  it.each([
    ["Chinese", "我喜欢喝茶", "喝茶"],
    ["Japanese", "東京に住む", "東京"],
    ["Thai", "ฉันชอบชา", "ชา"],
  ])("cannot find a partial term inside unsegmented %s", (_language, text, term) => {
    const tokens = tokenizeMemoryText(text);
    expect(tokens).toEqual([normalizeMemoryText(text)]);
    expect(tokens).not.toContain(normalizeMemoryText(term));
  });
});
