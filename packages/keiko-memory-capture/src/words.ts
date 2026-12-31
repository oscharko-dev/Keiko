// Unicode word helpers shared by capture: case folding, trailing marks, and whether two words are
// the same word. They read code points and letter classes only; no word of any language decides
// them (#4205 decision 33). Moved out of fact-text.ts so the deletion steps of #4205 can remove that
// file without touching "remember", "forget" or the rule-override check (step L0).

import { sameMemoryWord } from "@oscharko-dev/keiko-contracts/memory";

const LETTER_RE = /\p{L}/u;
const HAS_DIGIT_RE = /\p{N}/u;
// "bevorzuge" and "bevorzugt" are one word; a stem this short could be two.
const MIN_SHARED_STEM = 4;

// Lower case as a case-insensitive pattern compares, so a word set answers what `/iu` answered.
// `/iu` folds the long s to "s" ("ruleſ" is "rules"), which `toLowerCase` keeps, and keeps the
// dotted capital I one letter, which `toLowerCase` splits into "i" and a combining dot. The one
// deliberate difference: `/iu` reads the combining ypogegrammeni (U+0345) as the letter iota, here
// it stays a mark, so "rulesͅ" still names rules and "toldͅ" still reports being told.
export function foldWordCase(text: string): string {
  return text
    .split("İ")
    .map((part) => part.toLowerCase().replaceAll("ſ", "s"))
    .join("İ");
}

// A word without the marks after its last letter, by code point: "nimm," is "nimm", and a
// trailing astral letter ("nimm𠀀") stays part of the word.
export function withoutTrailingNonLetters(word: string): string {
  let end = 0;
  let kept = 0;
  for (const character of word) {
    end += character.length;
    if (LETTER_RE.test(character)) kept = end;
  }
  return word.slice(0, kept);
}

export function sameFactWord(a: string, b: string): boolean {
  if (sameMemoryWord(a, b)) return true;
  if (HAS_DIGIT_RE.test(a) || HAS_DIGIT_RE.test(b)) return false;
  const stem = sharedPrefixLength(a, b);
  return (
    stem >= MIN_SHARED_STEM &&
    /^(?:e|en|t|st)$/u.test(a.slice(stem)) &&
    /^(?:e|en|t|st)$/u.test(b.slice(stem))
  );
}

function sharedPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && a.charAt(length) === b.charAt(length)) length += 1;
  return length;
}
