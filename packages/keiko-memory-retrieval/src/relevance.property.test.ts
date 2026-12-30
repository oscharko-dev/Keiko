import { expect, it } from "vitest";
import { checkProperty } from "../../../tests/support/property-testing.js";
import { backgroundWordsOf, MIN_BACKGROUND_DOCUMENTS, poolWordsOf } from "./relevance.js";

it("counts a repeated word once per memory and requires a strict majority of at least three", async () => {
  await checkProperty({
    name: "pool common words by document",
    generate: (random) => ({
      hits: random.integer(0, 20),
      misses: random.integer(0, 20),
      repeats: random.integer(1, 8),
    }),
    property: ({ hits, misses, repeats }) => {
      const pool = poolWordsOf([
        ...Array<string>(hits).fill("atlas ".repeat(repeats)),
        ...Array<string>(misses).fill("delta"),
      ]);
      expect(pool.statedBy("atlas")).toBe(hits);
      expect(pool.isCommon("atlas")).toBe(hits >= 3 && hits > misses);
    },
  });
});

it("keeps a topic at the tenth-message boundary and ignores frequencies below the history floor", async () => {
  await checkProperty({
    name: "common words in the person's message history",
    generate: (random) => random.integer(1, 20),
    property: (groups) => {
      const background = backgroundWordsOf("atlas delta", {
        documentCount: groups * 10,
        documentsStating: (word) => (word === "atlas" ? groups : groups + 1),
      });
      if (groups * 10 < MIN_BACKGROUND_DOCUMENTS) {
        expect(background.kind).toBe("too-small");
        return;
      }
      if (background.kind !== "read") throw new Error("Expected a readable message history");
      expect(background.isCommon("atlas")).toBe(false);
      expect(background.isCommon("delta")).toBe(true);
    },
  });
});
