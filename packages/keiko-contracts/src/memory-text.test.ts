import { describe, expect, it } from "vitest";
import { normalizeMemoryText, sameMemoryWord, tokenizeMemoryText } from "./memory-text.js";

describe("lexical distinctions (#4205 D9)", () => {
  it.fails.each([
    ["Hindi", "दिन", "दीन"],
    ["Thai", "กี่", "ก"],
    ["Arabic", "عَلَم", "عِلْم"],
    ["German", "Maße", "Masse"],
  ])(
    "keeps distinct %s words apart during normalization (known gap, #4205 step 6)",
    (_language, first, second) => {
      expect(normalizeMemoryText(first)).not.toBe(normalizeMemoryText(second));
    },
  );

  it.fails(
    "distinguishes port from portal despite their shared prefix (known gap, #4205 step 6)",
    () => {
      expect(sameMemoryWord("port", "portal")).toBe(false);
    },
  );

  it("distinguishes port from portable", () => {
    expect(sameMemoryWord("port", "portable")).toBe(false);
  });

  const unsegmented = [
    ["Chinese", "我喜欢喝茶", "喝茶"],
    ["Japanese", "東京に住む", "東京"],
    ["Thai", "ฉันชอบชา", "ชา"],
  ] as const;

  it.each(unsegmented)("retains whole-token matches for %s text", (_language, text) => {
    expect(tokenizeMemoryText(text)).toContain(normalizeMemoryText(text));
  });

  it.fails.each(unsegmented)(
    "finds a term inside unsegmented %s text (known gap, #4205 step 6)",
    (_language, text, term) => {
      expect(tokenizeMemoryText(text)).toContain(normalizeMemoryText(term));
    },
  );
});
