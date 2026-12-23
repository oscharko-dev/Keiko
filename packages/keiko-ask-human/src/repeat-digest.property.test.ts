// Seeded properties of the repeat digest (ADR-0188 D5, AGENTS.md section 10). It is deterministic;
// it ignores exactly what its documented normalization removes (NFC, whitespace runs, surrounding
// whitespace) and the "why"; it keeps case; and it never lets text move across a field or option
// boundary unnoticed, whatever separator a naive join would use.

import { describe, expect, it } from "vitest";
import {
  ASK_HUMAN_KINDS,
  type AskHumanRequestInput,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  arrayOf,
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Generator,
  type Random,
} from "../../../tests/support/property-testing.js";
import { askHumanRepeatDigest } from "./repeat-digest.js";

// Words in NFC with precomposed letters, so their NFD spelling differs from what is stored.
const WORD_CHARACTERS = ["a", "b", "Z", "q", "7", "é", "ä", "Ö", "ñ", "ü", "中", "😀", "-", "."];

/** A word that always holds an ASCII letter, so changing its case always changes it. */
const word: Generator<string> = (random) =>
  `w${arrayOf((r) => r.pick(WORD_CHARACTERS), 0, 6)(random).join("")}`;

/** Normalized text: NFC words joined by single spaces. */
const normalizedText: Generator<string> = (random) => arrayOf(word, 1, 5)(random).join(" ");

const normalizedInput: Generator<AskHumanRequestInput> = (random) => ({
  kind: random.pick(ASK_HUMAN_KINDS),
  question: normalizedText(random),
  why: normalizedText(random),
  ...(random.chance(0.5) ? { reference: normalizedText(random) } : {}),
  ...(random.chance(0.5) ? { options: arrayOf(normalizedText, 1, 4)(random) } : {}),
});

// Whitespace the normalization folds into one space: JavaScript's `\s`, line breaks included.
const WHITESPACE_RUNS = [" ", "  ", "\t", "\n", "\r\n", " \t ", "\u00a0", "\u3000", "\u2028"];

/** The same text spelled differently: other whitespace runs, padding and decomposed letters. */
function respelled(random: Random, text: string): string {
  const spaced = text
    .split(" ")
    .map((part) => (random.chance(0.5) ? part.normalize("NFD") : part))
    .join(random.pick(WHITESPACE_RUNS));
  return `${random.pick(["", ...WHITESPACE_RUNS])}${spaced}${random.pick(["", ...WHITESPACE_RUNS])}`;
}

interface Respelling {
  readonly input: AskHumanRequestInput;
  readonly variant: AskHumanRequestInput;
}

const respelling: Generator<Respelling> = (random) => {
  const input = normalizedInput(random);
  const variant: AskHumanRequestInput = {
    kind: input.kind,
    question: respelled(random, input.question),
    // The "why" is no part of what is asked.
    why: normalizedText(random),
    ...(input.reference === undefined ? {} : { reference: respelled(random, input.reference) }),
    ...(input.options === undefined
      ? {}
      : { options: input.options.map((option) => respelled(random, option)) }),
  };
  return { input, variant };
};

// Separators a naive join might use, including JSON's own quote-comma-quote and nothing at all.
const SEPARATORS = [",", "|", ";", " ", "\u0000", "\u001f", '","', ""];

/** Tokens laid out across question, reference and options by cutting them at `cuts`. */
function laidOut(
  kind: AskHumanRequestInput["kind"],
  tokens: readonly string[],
  cuts: readonly number[],
  separator: string,
): AskHumanRequestInput {
  const groups: string[] = [];
  let start = 0;
  for (const cut of [...cuts, tokens.length]) {
    groups.push(tokens.slice(start, cut).join(separator));
    start = cut;
  }
  const [question = "", reference = "", ...options] = groups;
  return { kind, question, why: "Needed.", reference, options };
}

/** At least two distinct cut positions inside `length` tokens, ascending. */
function cutsOf(random: Random, length: number): number[] {
  const cuts = new Set<number>();
  while (cuts.size < 2) cuts.add(random.integer(1, length - 1));
  for (let position = 1; position < length; position += 1) {
    if (random.chance(0.3)) cuts.add(position);
  }
  return [...cuts].sort((left, right) => left - right);
}

interface Layouts {
  readonly first: AskHumanRequestInput;
  readonly second: AskHumanRequestInput;
}

const layouts: Generator<Layouts> = (random) => {
  const tokens = arrayOf(
    (r) => arrayOf((c) => c.pick(["a", "b", "c", "1"]), 1, 3)(r).join(""),
    3,
    7,
  )(random);
  const separator = random.pick(SEPARATORS);
  const kind = random.pick(ASK_HUMAN_KINDS);
  return {
    first: laidOut(kind, tokens, cutsOf(random, tokens.length), separator),
    second: laidOut(kind, tokens, cutsOf(random, tokens.length), separator),
  };
};

function sameFields(left: AskHumanRequestInput, right: AskHumanRequestInput): boolean {
  return (
    left.question === right.question &&
    left.reference === right.reference &&
    JSON.stringify(left.options) === JSON.stringify(right.options)
  );
}

function swapCase(text: string): string {
  return Array.from(text, (character) =>
    character === character.toUpperCase() ? character.toLowerCase() : character.toUpperCase(),
  ).join("");
}

describe("askHumanRepeatDigest properties", () => {
  it("is a deterministic SHA-256 hex digest of equal inputs", async () => {
    await expect(
      checkProperty<AskHumanRequestInput>({
        name: "ask-human repeat digest deterministic",
        generate: normalizedInput,
        property: (input) => {
          const digest = askHumanRepeatDigest(input);
          expect(digest).toMatch(/^[0-9a-f]{64}$/u);
          expect(askHumanRepeatDigest(structuredClone(input))).toBe(digest);
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("ignores NFC spelling, whitespace runs, padding and the why", async () => {
    await expect(
      checkProperty<Respelling>({
        name: "ask-human repeat digest normalization",
        generate: respelling,
        property: ({ input, variant }) => {
          expect(askHumanRepeatDigest(variant)).toBe(askHumanRepeatDigest(input));
        },
        runs: 300,
      }),
    ).resolves.toBeUndefined();
  });

  it("keeps upper and lower case apart", async () => {
    await expect(
      checkProperty<AskHumanRequestInput>({
        name: "ask-human repeat digest keeps case",
        generate: normalizedInput,
        property: (input) => {
          const swapped = { ...input, question: swapCase(input.question) };
          expect(askHumanRepeatDigest(swapped)).not.toBe(askHumanRepeatDigest(input));
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("tells apart text laid out across other field and option boundaries", async () => {
    const name = "ask-human repeat digest field boundaries";
    let distinct = 0;
    await expect(
      checkProperty<Layouts>({
        name,
        generate: layouts,
        property: ({ first, second }) => {
          const same = sameFields(first, second);
          if (!same) distinct += 1;
          expect(askHumanRepeatDigest(first) === askHumanRepeatDigest(second)).toBe(same);
        },
        runs: 400,
      }),
    ).resolves.toBeUndefined();
    assertFrequencyFloor({
      what: "two different layouts of the same text",
      count: distinct,
      runs: propertySettings({ name, runs: 400 }).runs,
      share: 0.5,
      validatedRuns: 400,
    });
  });
});

describe("askHumanRepeatDigest field joins", () => {
  const base: AskHumanRequestInput = { kind: "unclear_request", question: "Which one?", why: "x" };

  it.each([
    [
      { ...base, options: ["a,b", "c"] },
      { ...base, options: ["a", "b,c"] },
    ],
    [
      { ...base, options: ['a","b'] },
      { ...base, options: ["a", "b"] },
    ],
    [
      { ...base, question: "a", reference: "b" },
      { ...base, question: "b", reference: "a" },
    ],
    [{ ...base, reference: "null" }, base],
    [
      { ...base, reference: "c" },
      { ...base, options: ["c"] },
    ],
    [
      { ...base, question: "Which one? a" },
      { ...base, options: ["a"] },
    ],
  ] satisfies readonly (readonly [AskHumanRequestInput, AskHumanRequestInput])[])(
    "gives %j and %j different digests",
    (left, right) => {
      expect(askHumanRepeatDigest(left)).not.toBe(askHumanRepeatDigest(right));
    },
  );
});
