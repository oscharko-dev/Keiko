import { describe, expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  oneOf,
  propertySettings,
  textOf,
  unicodeString,
  type Generator,
  type Random,
} from "../../../../tests/support/property-testing.js";
import {
  lexicalGroupCoverage,
  lexicalQueryTermGroups,
  lexicalTextTokens,
} from "./lexical-normalization.js";

// Seeded properties of the share of a question that a passage covers (#4798). Fusion scales every
// keyword contribution by it, so it must stay a share, be complete for a passage that repeats the
// question and never fall when a passage only gains text.

// A small vocabulary keeps question and passage overlapping, with identifiers, umlauts, stems and
// sentence punctuation that the keyword analysis treats specially.
const WORDS = [
  "release",
  "v1.5.15",
  "config.json",
  "ABC-123",
  "Überweisung",
  "Verträge",
  "pressure",
  "Blutdruck",
  "Zahlungen",
  "rollout",
  "owners",
  "中文",
] as const;

const word: Generator<string> = oneOf(
  (random: Random) => random.pick(WORDS),
  (random: Random) => `${random.pick(WORDS)}${random.pick([".", ",", "?", "!", ":"])}`,
  unicodeString(8),
);

interface Case {
  readonly question: string;
  readonly passage: string;
  readonly addition: string;
}

const generate: Generator<Case> = (random) => ({
  question: textOf(word, 1, 8)(random),
  passage: textOf(word, 0, 12)(random),
  addition: textOf(word, 0, 6)(random),
});

function groupsOf(question: string): ReturnType<typeof lexicalQueryTermGroups> {
  return lexicalQueryTermGroups(lexicalTextTokens(question));
}

describe("lexicalGroupCoverage properties", () => {
  it("stays a share, is complete for the question itself and never falls as a passage grows", async () => {
    const name = "lexical group coverage";
    const { runs } = propertySettings({ name });
    let partial = 0;
    await checkProperty({
      name,
      generate,
      property: ({ question, passage, addition }) => {
        const groups = groupsOf(question);
        const coverage = lexicalGroupCoverage(passage, groups);
        expect(coverage).toBeGreaterThanOrEqual(0);
        expect(coverage).toBeLessThanOrEqual(1);
        expect(lexicalGroupCoverage(question, groups)).toBe(1);
        expect(lexicalGroupCoverage(`${passage} ${addition}`, groups)).toBeGreaterThanOrEqual(
          coverage,
        );
        if (coverage > 0 && coverage < 1) partial += 1;
      },
    });
    // Guard against vacuity: a real share of the runs must cover only part of the question.
    assertFrequencyFloor({
      what: "a passage covering only part of the question",
      count: partial,
      runs,
      share: 0.1,
      validatedRuns: 200,
    });
  });
});
