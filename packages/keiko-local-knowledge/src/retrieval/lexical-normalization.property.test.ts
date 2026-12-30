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
  analyzeLexicalText,
  lexicalGroupCoverage,
  lexicalGroupMatch,
  lexicalGroupWeight,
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

  // #4882: the held share orders passages whose coverage saturated, so it must keep growing where
  // coverage stops: a share no larger than coverage that never falls as a passage gains text.
  it("holds a share no larger than coverage that never falls as a passage grows", async () => {
    const name = "lexical group held share";
    const { runs } = propertySettings({ name });
    let saturatedApart = 0;
    await checkProperty({
      name,
      generate,
      property: ({ question, passage, addition }) => {
        const groups = groupsOf(question);
        const weights = {
          groups: groups.map((_, index) => lexicalGroupWeight(1 + index, 50)),
          identifying: lexicalGroupWeight(1, 50),
          absent: 0,
        };
        // Missing weights use the unit weight. Surplus entries have no corresponding term.
        const shortened = weights.groups.slice(0, -1);
        const padded = { ...weights, groups: [...shortened, 1] };
        const expected = lexicalGroupMatch(passage, groups, padded);
        expect(lexicalGroupMatch(passage, groups, { ...weights, groups: shortened })).toEqual(
          expected,
        );
        const surplus = { ...weights, groups: [...padded.groups, 100] };
        expect(lexicalGroupMatch(passage, groups, surplus)).toEqual(expected);
        expect(expected.coverage).toBeGreaterThanOrEqual(expected.share);
        expect(expected.coverage).toBeLessThanOrEqual(1);
        expect(
          lexicalGroupCoverage(`${passage} ${addition}`, groups, padded),
        ).toBeGreaterThanOrEqual(expected.coverage);
        const match = lexicalGroupMatch(passage, groups, weights);
        const grown = lexicalGroupMatch(`${passage} ${addition}`, groups, weights);
        expect(match.coverage).toBe(lexicalGroupCoverage(passage, groups, weights));
        expect(match.heldShare).toBeGreaterThanOrEqual(0);
        expect(match.heldShare).toBeLessThanOrEqual(match.coverage);
        expect(grown.heldShare).toBeGreaterThanOrEqual(match.heldShare);
        expect(lexicalGroupMatch(question, groups, weights).heldShare).toBeCloseTo(1, 12);
        // Without weights every group counts alike, and all three numbers are that one share.
        const plain = lexicalGroupMatch(passage, groups);
        const plainGrown = lexicalGroupMatch(`${passage} ${addition}`, groups);
        expect(plainGrown.heldShare).toBeGreaterThanOrEqual(plain.heldShare);
        expect(plainGrown.coverage).toBeLessThanOrEqual(1);
        expect(plain).toEqual({
          coverage: match.share,
          heldShare: match.share,
          share: match.share,
        });
        // Words no passage of the scope holds only ever weaken what singles a passage out.
        const total = weights.groups.reduce((sum, weight) => sum + weight, 0);
        const inexpressible = lexicalGroupMatch(passage, groups, { ...weights, absent: total / 2 });
        expect(inexpressible.coverage).toBeLessThanOrEqual(match.coverage);
        expect(inexpressible.coverage).toBeGreaterThanOrEqual(
          Math.max(match.share, match.heldShare),
        );
        expect(inexpressible.heldShare).toBe(match.heldShare);
        const withAbsent = lexicalGroupMatch(`${passage} ${addition}`, groups, {
          ...weights,
          absent: total / 2,
        });
        expect(withAbsent.coverage).toBeGreaterThanOrEqual(inexpressible.coverage);
        expect(withAbsent.heldShare).toBeGreaterThanOrEqual(inexpressible.heldShare);
        expect(withAbsent.heldShare).toBeLessThanOrEqual(withAbsent.coverage);
        if (match.coverage === 1 && match.heldShare < 1) saturatedApart += 1;
      },
    });
    // Guard against vacuity: a real share of the runs must saturate coverage before the held
    // share is complete, the case the held share exists to order.
    assertFrequencyFloor({
      what: "a saturated coverage with an incomplete held share",
      count: saturatedApart,
      runs,
      share: 0.05,
      validatedRuns: 200,
    });
  });

  // The match looks only at words that can be one of the question's terms. What it finds must be
  // what a comparison with every index term and every keyword-index token of the passage finds.
  it("holds exactly the groups the passage's complete set of terms holds", async () => {
    const fold = (term: string): string => term.replaceAll("ς", "σ");
    const completeTerms = (text: string): ReadonlySet<string> =>
      new Set(
        [
          ...analyzeLexicalText(text).indexTerms,
          ...text
            .normalize("NFC")
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u),
        ].map(fold),
      );
    // Few stems and endings, so a question and a passage often hold two forms of one word.
    const inflected: Generator<string> = (random) =>
      random.pick(["Haus", "Häus", "ΜΑΙΟ", "日本"]) +
      random.pick(["", "er", "en", "Σ", "語", "-7"]);
    const mixed = oneOf(inflected, inflected, inflected, word);
    let partial = 0;
    await checkProperty({
      name: "lexical group match against the complete term set",
      generate: (random) => ({
        question: textOf(mixed, 1, 6)(random),
        passage: textOf(mixed, 0, 8)(random),
      }),
      property: ({ question, passage }) => {
        const groups = groupsOf(question);
        if (groups.length === 0) return;
        const terms = completeTerms(passage);
        const held = groups.filter((group) => group.terms.some((term) => terms.has(fold(term))));
        if (held.length > 0 && held.length < groups.length) partial += 1;
        expect(lexicalGroupMatch(passage, groups).coverage).toBe(held.length / groups.length);
      },
    });
    assertFrequencyFloor({
      what: "a passage that holds some of the question's groups",
      count: partial,
      runs: propertySettings({ name: "lexical group match against the complete term set" }).runs,
      share: 0.2,
      validatedRuns: 200,
    });
  });
});
