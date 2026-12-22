import { describe, expect, it } from "vitest";
import type { AskHumanRequestInput } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { askHumanRepeatDigest, normalizeAskHumanText } from "./repeat-digest.js";

const BASE: AskHumanRequestInput = {
  kind: "needs_internet",
  question: "I need the current migration guide.",
  why: "The API changed.",
  reference: "foo 5.2",
  options: ["Paste it", "Skip"],
};

const digest = (overrides: Partial<AskHumanRequestInput>): string =>
  askHumanRepeatDigest({ ...BASE, ...overrides });

describe("askHumanRepeatDigest", () => {
  it("is a lower-case SHA-256 hex digest", () => {
    expect(askHumanRepeatDigest(BASE)).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("treats a question that differs only in whitespace as the same question", () => {
    expect(digest({ question: "  I need the current\n\tmigration   guide. " })).toBe(
      askHumanRepeatDigest(BASE),
    );
  });

  it("treats canonically equivalent Unicode (NFC) as the same question", () => {
    const composed = "Caf\u00e9 guide";
    const decomposed = "Cafe\u0301 guide";
    expect(digest({ question: decomposed })).toBe(digest({ question: composed }));
  });

  it("keeps upper and lower case: a differently cased question is asked again", () => {
    expect(digest({ question: "I need the current Migration Guide." })).not.toBe(
      askHumanRepeatDigest(BASE),
    );
  });

  it("asks again for the same question about another reference", () => {
    expect(digest({ reference: "bar 2.0" })).not.toBe(askHumanRepeatDigest(BASE));
  });

  it("asks again when the reference is added or removed", () => {
    const { reference: _reference, ...withoutReference } = BASE;
    expect(askHumanRepeatDigest(withoutReference)).not.toBe(askHumanRepeatDigest(BASE));
  });

  it("asks again for other options, other option order, or no options", () => {
    const { options: _options, ...withoutOptions } = BASE;
    expect(digest({ options: ["Paste it", "Later"] })).not.toBe(askHumanRepeatDigest(BASE));
    expect(digest({ options: ["Skip", "Paste it"] })).not.toBe(askHumanRepeatDigest(BASE));
    expect(askHumanRepeatDigest(withoutOptions)).not.toBe(askHumanRepeatDigest(BASE));
  });

  it("normalizes the reference and options like the question", () => {
    expect(digest({ reference: " foo   5.2 ", options: [" Paste  it", "Skip\n"] })).toBe(
      askHumanRepeatDigest(BASE),
    );
  });

  it("asks again for another kind", () => {
    expect(digest({ kind: "missing_knowledge" })).not.toBe(askHumanRepeatDigest(BASE));
  });

  it("ignores the why: the same question with another explanation is the same question", () => {
    expect(digest({ why: "Something else entirely." })).toBe(askHumanRepeatDigest(BASE));
  });

  it("cannot be confused by field contents that look like separators", () => {
    expect(digest({ question: "a", reference: "b" })).not.toBe(
      digest({ question: 'a","b', reference: "" }),
    );
  });
});

describe("normalizeAskHumanText", () => {
  it("applies NFC, collapses whitespace runs, trims, and keeps case", () => {
    expect(normalizeAskHumanText("  A\u0301\u00a0b\n\nC  ")).toBe("\u00c1 b C");
  });
});
