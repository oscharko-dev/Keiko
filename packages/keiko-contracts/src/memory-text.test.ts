import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../tests/support/property-testing.js";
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

  it.each([
    ["port", "portal"],
    ["rust", "rustic"],
    ["user1", "user10"],
    ["cache", "cachet"],
  ])("separates %s from %s in either direction", (first, second) => {
    expect(sameMemoryWord(first, second)).toBe(false);
    expect(sameMemoryWord(second, first)).toBe(false);
  });

  it("distinguishes port from portable", () => {
    expect(sameMemoryWord("port", "portable")).toBe(false);
  });

  const unsegmented = [
    ["Chinese", "我喜欢喝茶", "喝茶"],
    ["Japanese", "東京に住む", "東京"],
    ["Thai", "ฉันชอบชา", "ชา"],
  ] as const;

  it("keeps unique words across repeated mixed-script runs", async () => {
    await checkProperty({
      name: "unspaced word boundaries",
      generate: (random) => [random.pick(unsegmented), random.integer(1, 8)] as const,
      property: ([[, text, term], count]) => {
        const tokens = tokenizeMemoryText(("DB_2 " + text + "!").repeat(count));
        expect(tokens).toContain(normalizeMemoryText(term));
        expect(tokens).toContain("db_2");
        expect(tokens).toEqual([...new Set(tokens)]);
      },
    });
  });

  it.each(unsegmented)("retains whole-token matches for %s text", (_language, text) => {
    expect(tokenizeMemoryText(text)).toContain(normalizeMemoryText(text));
  });

  it.each(unsegmented)("finds a term inside unsegmented %s text", (_language, text, term) => {
    expect(tokenizeMemoryText(text)).toContain(normalizeMemoryText(term));
  });
});
