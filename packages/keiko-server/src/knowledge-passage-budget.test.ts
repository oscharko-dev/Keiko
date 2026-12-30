import { describe, expect, it } from "vitest";

import { isNoEvidenceAnswerText } from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";

import {
  capPromptPassage,
  passagePromptLabel,
  longestPassageChars,
  qualifiedShortenedRefusal,
  shortenedPassagesAnswer,
} from "./knowledge-passage-budget.js";

describe("longestPassageChars", () => {
  it("takes the ceiling when it fits and the longest length below it otherwise", () => {
    expect(longestPassageChars(() => true, 900, 12_288)).toBe(12_288);
    expect(longestPassageChars((chars) => chars <= 1_534, 900, 12_288)).toBe(1_534);
    expect(longestPassageChars((chars) => chars <= 12_287, 900, 12_288)).toBe(12_287);
  });

  it("stays at the floor when not even that fits", () => {
    expect(longestPassageChars(() => false, 900, 12_288)).toBe(900);
  });
});

describe("capPromptPassage", () => {
  it.each(["x", "é", "界", "🙂"])(
    "fits a passage ending in %s without growing its bytes",
    (end) => {
      const raw = "a".repeat(900) + end;
      const cut = capPromptPassage(raw, 900);
      expect(cut.shortened).toBe(true);
      expect(cut.text.endsWith("…")).toBe(true);
      expect(cut.text.length).toBeLessThanOrEqual(900);
      expect(Buffer.byteLength(cut.text)).toBeLessThanOrEqual(Buffer.byteLength(raw));
    },
  );
});

describe("passagePromptLabel", () => {
  it("identifies a shortened excerpt only when marked at the cut", () => {
    expect(passagePromptLabel("[1] text…", false)).toBe("[1] text…");
    expect(passagePromptLabel("[1] text", false)).toBe("[1] text");
    expect(passagePromptLabel("[1] text…", true)).toBe("[1] text… (shortened excerpt)");
    expect(passagePromptLabel("[1] text", true)).toBe("[1] text (shortened excerpt)");
  });
});

describe("shortenedPassagesAnswer", () => {
  it.each([true, false])("is read as a refusal in later turns (german: %s)", (german) => {
    expect(isNoEvidenceAnswerText(shortenedPassagesAnswer(german))).toBe(true);
  });
});

describe("qualifiedShortenedRefusal", () => {
  it("replaces the source-backed refusal and keeps the model's own assessment", () => {
    const content =
      "No evidence found in the documents.\n\n<assessment>\nLikely 1234.\n</assessment>";
    expect(qualifiedShortenedRefusal(content, false)).toBe(
      `${shortenedPassagesAnswer(false)}\n\n<assessment>\nLikely 1234.\n</assessment>`,
    );
  });

  it("leaves an answer that is no refusal", () => {
    expect(qualifiedShortenedRefusal("The code is 1234 [1].", false)).toBeUndefined();
  });
});
