// Words of a learned fact: what it says, whom it is about and whether it is negated. Deterministic
// and language-bound (German and English); the model never decides any of this.

import {
  normalizeMemoryText,
  sameMemoryWord,
  tokenizeMemoryText,
} from "@oscharko-dev/keiko-contracts/memory";

const CLAUSE_PUNCTUATION = new Set([",", ";", ":", ".", "!", "?", "…", ")", "-", "–", "—"]);

export function isClausePunctuation(character: string): boolean {
  return CLAUSE_PUNCTUATION.has(character);
}

const STATED_PREFERENCE_RE =
  /^(?:ich\s+bevorzuge|i\s+prefer|i\s+would\s+prefer|i['’]d\s+prefer)\s/iu;

export function startsWithStatedPreference(sentence: string): boolean {
  return STATED_PREFERENCE_RE.test(sentence);
}

// Words that carry no fact of their own: pronouns, particles and the framing of a preference.
const FRAME_WORDS = new Set([
  "ab",
  "actually",
  "all",
  "also",
  "always",
  "auch",
  "bitte",
  "d",
  "dir",
  "dass",
  "eigentlich",
  "ganz",
  "gern",
  "gerne",
  "immer",
  // When a fact holds says nothing about what it is: "Ich arbeite inzwischen bei Foo".
  "aktuell",
  "currently",
  "derzeit",
  "inzwischen",
  "jetzt",
  "kunftig",
  "kuenftig",
  "mittlerweile",
  "momentan",
  "nowadays",
  "lieber",
  "ll",
  "m",
  "mehr",
  "me",
  "mein",
  "meine",
  "meinem",
  "meinen",
  "meiner",
  "mich",
  "mine",
  "mir",
  "now",
  "re",
  "really",
  "s",
  "sehr",
  "t",
  "that",
  "ve",
  "wenn",
  "when",
  "you",
]);

const NEGATION_WORDS = new Set([
  "aren",
  "cannot",
  "didn",
  "doesn",
  "don",
  "isn",
  "wasn",
  "weren",
  "kein",
  "keine",
  "keinem",
  "keinen",
  "keiner",
  "keines",
  "never",
  "nicht",
  "nie",
  "niemals",
  "no",
  "not",
  "ohne",
  "nichts",
  "niemand",
  "weder",
  "without",
  "nobody",
  "none",
  "neither",
  "nor",
  // A verb that rejects its object: a body must not turn "Ich hasse Excel" into "Nutzt Excel".
  "hasse",
  "hasst",
  "vermeide",
  "vermeidet",
  "meide",
  "meidet",
  "hate",
  "hates",
  "avoid",
  "avoids",
  "dislike",
  "dislikes",
]);

// Predicates that name different facts, never rewordings of each other: where a person lives, works
// and what they are called. Whether a new value replaces the old one is the slot's preposition.
const SINGLE_VALUE_PREDICATES: readonly string[] = [
  "arbeitet",
  "heisst",
  "live",
  "named",
  "work",
  "wohnt",
];

// A normalized body may name the kind of fact in a word the person did not use: "Bevorzugt Tabellen"
// for "Ich mag Tabellen lieber". Every other word of a body must come from the person's own words.
const PREDICATE_WORDS: readonly string[] = [
  "arbeitet",
  "bevorzugt",
  "decided",
  "decision",
  "entscheidung",
  "heisst",
  "live",
  "liebt",
  "like",
  "love",
  "mag",
  "named",
  "nutzt",
  "prefer",
  "use",
  "uses",
  "verwendet",
  "wohnt",
  "work",
];

// English contraction "don't" and German "nicht" read the same to polarity.
const CONTRACTED_NEGATION_RE = /\p{L}n['’]t\b/u;
const NUMBER_RE = /^\p{N}/u;
const HAS_DIGIT_RE = /\p{N}/u;
// "bevorzuge" and "bevorzugt" are one word; a stem this short could be two.
const MIN_SHARED_STEM = 4;

// Number words that count something are read as their digits, so a changed number replaces the older fact however it is
// written (#4791). The set is closed: two to twenty and the tens to ninety, in English and German.
// "one", "ein" and "eine" are left out: they are also a pronoun and an article.
const ENGLISH_NUMERALS = [
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
  "twenty",
];
const GERMAN_NUMERALS = [
  "zwei",
  "drei",
  "vier",
  "fünf",
  "sechs",
  "sieben",
  "acht",
  "neun",
  "zehn",
  "elf",
  "zwölf",
  "dreizehn",
  "vierzehn",
  "fünfzehn",
  "sechzehn",
  "siebzehn",
  "achtzehn",
  "neunzehn",
  "zwanzig",
];
const ENGLISH_TENS = ["thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const GERMAN_TENS = ["dreißig", "vierzig", "fünfzig", "sechzig", "siebzig", "achtzig", "neunzig"];
const NUMERAL_DIGITS: ReadonlyMap<string, string> = new Map([
  ...[ENGLISH_NUMERALS, GERMAN_NUMERALS].flatMap((words) =>
    words.map((word, index) => [word, String(index + 2)] as const),
  ),
  ...[ENGLISH_TENS, GERMAN_TENS].flatMap((words) =>
    words.map((word, index) => [word, String((index + 3) * 10)] as const),
  ),
]);
const WORD_RE = /[\p{L}\p{N}]+/gu;

// A number word is a value only where it counts something: "three cats". In a name ("Final Fantasy
// Seven", "Seven Samurai") it stays a word, so two names never read as one changed number. What cannot
// be told apart stays a word too, and both facts are kept.
function countsSomething(text: string, start: number, word: string): boolean {
  if (/^\p{Lu}/u.test(word)) return false;
  const counted = /^\s+(\p{L}+)/u.exec(
    text.slice(start + word.length, start + word.length + 80),
  )?.[1];
  if (counted === undefined || isFrameWord(counted)) return false;
  const before = text
    .slice(Math.max(0, start - 80), start)
    .trimEnd()
    .split(/\s/u)
    .at(-1);
  return !before || /^(?:\p{Ll}|(?:I|Ich|We|Wir)$)/u.test(before);
}

function withDigits(text: string): string {
  const composed = text.normalize("NFC");
  return composed.replace(WORD_RE, (word, start: number) => {
    const digits = NUMERAL_DIGITS.get(word.toLowerCase());
    return digits !== undefined && countsSomething(composed, start, word) ? digits : word;
  });
}

// "C#" and "C++" are different languages and "3.3" is not "3", so they stay one word.
function keepingValueMarks(text: string): string {
  return (
    withDigits(text)
      // Only from a word's start, so a long word is scanned once.
      .replace(/(?<![\p{L}\p{N}])(\p{L}[\p{L}\p{N}]*)\+\+/gu, "$1plusplus")
      .replace(/(?<![\p{L}\p{N}])(\p{L}[\p{L}\p{N}]*)#/gu, "$1sharp")
      .replace(/(\p{N})\.(?=\p{N})/gu, "$1point")
  );
}

// The tokenizer stems long words ("inzwischen" becomes "inzwisch"), so each list also holds the
// tokens its words become.
function withTokens(words: ReadonlySet<string>): ReadonlySet<string> {
  return new Set([...words, ...[...words].flatMap((word) => tokenizeMemoryText(word))]);
}

const FRAME_TOKENS = withTokens(FRAME_WORDS);
const NEGATION_TOKENS = withTokens(NEGATION_WORDS);

function isFrameWord(word: string): boolean {
  return FRAME_TOKENS.has(normalizeMemoryText(word));
}

export function factWords(text: string): readonly string[] {
  return tokenizeMemoryText(keepingValueMarks(text)).filter(
    (word) => !FRAME_TOKENS.has(word) && !NEGATION_TOKENS.has(word),
  );
}

// The fact's words in their order, a repeated word included: `factWords` keeps only a word's first
// occurrence, so it cannot tell "Anna likes Berta" from "Anna likes Berta and Berta likes Anna".
export function factWordSequence(text: string): readonly string[] {
  return keepingValueMarks(text)
    .split(/\s+/u)
    .flatMap((chunk) => tokenizeMemoryText(chunk))
    .filter((word) => !FRAME_TOKENS.has(word) && !NEGATION_TOKENS.has(word));
}

export function isNumberWord(word: string): boolean {
  return NUMBER_RE.test(word);
}

export function sameFactWord(a: string, b: string): boolean {
  if (sameMemoryWord(a, b)) return true;
  if (HAS_DIGIT_RE.test(a) || HAS_DIGIT_RE.test(b)) return false;
  return sharedPrefixLength(a, b) >= Math.max(MIN_SHARED_STEM, Math.max(a.length, b.length) - 2);
}

function sharedPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && a.charAt(length) === b.charAt(length)) length += 1;
  return length;
}

export function isPredicateWord(word: string): boolean {
  return PREDICATE_WORDS.some((predicate) => sameFactWord(word, predicate));
}

export function isSingleValuePredicate(word: string): boolean {
  return SINGLE_VALUE_PREDICATES.some((predicate) => sameFactWord(word, predicate));
}

// A rewording stays inside one kind of fact: "mag" and "bevorzugt" both state a choice, "nutzt" and
// "verwendet" both state a use. Liking a tool and using it are two facts, as is deciding on it.
const PREDICATE_CLASSES: readonly (readonly string[])[] = [
  ["bevorzugt", "liebt", "like", "love", "mag", "prefer"],
  ["nutzt", "use", "uses", "verwendet"],
  ["decided", "decision", "entscheidung"],
];

function predicateClassOf(word: string): number {
  return PREDICATE_CLASSES.findIndex((members) =>
    members.some((member) => sameFactWord(word, member)),
  );
}

// Whether the differing predicate words name more than one kind of fact.
export function spansPredicateClasses(words: readonly string[]): boolean {
  return new Set(words.map((word) => predicateClassOf(word))).size > 1;
}

// A word of one list as a pattern that does not match inside a longer word.
export function anyWordPattern(words: readonly string[]): RegExp {
  return new RegExp(String.raw`(?:^|[^\p{L}])(?:${words.join("|")})(?![\p{L}\p{N}])`, "iu");
}

// Linear on any input: a regular expression anchored at both ends backtracks over long runs.
function trimHyphens(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && word[start] === "-") start += 1;
  while (end > start && word[end - 1] === "-") end -= 1;
  return word.slice(start, end);
}

export function isNegated(text: string): boolean {
  const normalized = normalizeMemoryText(text);
  if (CONTRACTED_NEGATION_RE.test(normalized)) return true;
  // A hyphenated compound is one word: "no-code" and "Nicht-Raucher" deny nothing.
  return normalized.split(/[^\p{L}\p{N}-]+/u).some((word) => NEGATION_WORDS.has(trimHyphens(word)));
}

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

const LETTER_RE = /\p{L}/u;

// The letters a word ends with, by code point, so an astral letter stays one letter. A dash or
// comma glued before them ends the earlier word: "so—wurde" ends in "wurde".
export function lastWord(token: string): string {
  let start = 0;
  let end = 0;
  for (const character of token) {
    end += character.length;
    if (!LETTER_RE.test(character)) start = end;
  }
  return token.slice(start);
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

export function hasWord(words: readonly string[], word: string): boolean {
  return words.some((candidate) => sameFactWord(candidate, word));
}
