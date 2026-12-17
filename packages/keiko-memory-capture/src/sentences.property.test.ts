import { expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  shrinkString,
  textOf,
} from "../../../tests/support/property-testing.js";
import { sentencesOf } from "./sentences.js";

const WORDS = ["Ich", "nutze", "Vim", "z.B.", "14.", "März", "1990.", "I", "use", "it", "Then"];
const withoutSpace = (text: string): string => text.replace(/\s+/gu, "");

// Splitting loses no character but white space and invents none, in any order of words and marks.
it("splits a message into its own sentences without losing or adding a character", async () => {
  const name = "sentences-lossless";
  const { seed, runs } = propertySettings({ name });
  let split = 0;
  await checkProperty<string>({
    name,
    seed,
    runs,
    generate: (random) => textOf((r) => r.pick(WORDS), 0, 24)(random),
    shrink: shrinkString,
    property: (text) => {
      const sentences = sentencesOf(text);
      if (sentences.length > 1) split += 1;
      expect(withoutSpace(sentences.join(""))).toBe(withoutSpace(text));
      for (const sentence of sentences) {
        expect(sentence.length).toBeGreaterThan(0);
        expect(sentence).toBe(sentence.trim());
        expect(text).toContain(sentence);
      }
    },
  });
  assertFrequencyFloor({
    what: "a message of several sentences",
    count: split,
    runs,
    share: 0.3,
    validatedRuns: 200,
  });
});
