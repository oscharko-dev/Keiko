import { describe, expect, it } from "vitest";

import { endsSentenceAt, followsShortNumber, sentenceHolding, sentencesOf } from "./sentences.js";

describe("sentencesOf", () => {
  it.each([
    ["Hallo. Ich nutze Vim. Danke.", ["Hallo.", "Ich nutze Vim.", "Danke."]],
    ["Hallo\nIch nutze Vim\n\nDanke", ["Hallo", "Ich nutze Vim", "Danke"]],
    ["Is it Vim? Yes! Good…", ["Is it Vim?", "Yes!", "Good…"]],
    ["我用Vim。你呢？", ["我用Vim。", "你呢？"]],
    ["", []],
    ["  \n \n", []],
  ])("splits %j by marks alone", (text, sentences) => {
    expect(sentencesOf(text)).toEqual(sentences);
  });

  it.each([
    ["a lower-case word", "Ich nutze z.B. bei Zahlen Tabellen."],
    ["a digit", "I moved on Feb. 14 to Hamburg."],
    ["a dotted date", "Ich arbeite bei Acme bis 31.12.2027 in Köln."],
    ["a decimal number", "Ich nutze Python 3.12 täglich."],
  ])("keeps one sentence across %s", (_case, text) => {
    expect(sentencesOf(text)).toEqual([text]);
  });

  // Marks cannot tell a day from a version or an age, so a short number's stop ends a sentence too:
  // two statements are never joined into one (#4205 L3).
  it.each([
    ["I moved in 1990. Then I left.", ["I moved in 1990.", "Then I left."]],
    ["Ich nutze PostgreSQL 16. Ich trinke Tee.", ["Ich nutze PostgreSQL 16.", "Ich trinke Tee."]],
    ["I am 25. My wife is 27.", ["I am 25.", "My wife is 27."]],
    ["Ich arbeite bis zum 14. März.", ["Ich arbeite bis zum 14.", "März."]],
  ])("ends a sentence after any number in %j", (text, sentences) => {
    expect(sentencesOf(text)).toEqual(sentences);
  });

  it("tells a stop after a number of one or two digits", () => {
    expect(followsShortNumber("bis zum 14. März", 10)).toBe(true);
    expect(followsShortNumber("in 1990.", 7)).toBe(false);
    expect(followsShortNumber("v14.", 3)).toBe(false);
    expect(followsShortNumber("Ich bin 25! Ja", 10)).toBe(false);
  });

  it("keeps a stop inside a word or a path", () => {
    expect(sentencesOf("Open README.md now. Then build.")).toEqual([
      "Open README.md now.",
      "Then build.",
    ]);
    expect(endsSentenceAt("a.b", 1)).toBe(false);
    expect(endsSentenceAt("a b", 1)).toBe(false);
  });
});

describe("sentence boundaries (#4205 D8)", () => {
  const cases = [
    ["Spanish opening question mark", "Tomo té", "¿Y tú?", "té", "Tomo té"],
    ["Arabic question mark", "هل تحب الشاي؟", "أحب القهوة", "القهوة", "أحب القهوة"],
    ["Thai without a stop", "ฉันชอบชา", "ฉันไม่ชอบกาแฟ", "ชา", "ฉันชอบชา"],
  ] as const;

  it.fails.each(cases)(
    "separates the two sentences in %s (known gap, #4205 S3)",
    (_case, first, second) => {
      expect(sentencesOf(`${first} ${second}`)).toEqual([first, second]);
    },
  );

  it.fails.each(cases)(
    "keeps a quote within its own sentence in %s (known gap, #4205 S3)",
    (_case, first, second, quote, sentence) => {
      expect(sentenceHolding(`${first} ${second}`, quote)?.text).toBe(sentence);
    },
  );
});
