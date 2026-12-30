// The words of a memory text, shared by capture and retrieval so a fact is read the same way when it
// is learned and when it is found. Language-neutral (#4205 L5): Unicode letters and digits, case and
// accents folded, no stopword list and no stemming of any language; pure and deterministic.

// Word boundary uses a Unicode-aware non-word matcher: any character that is not a letter, digit,
// or underscore (in any script) becomes a separator. This is a fixed-length pattern with no
// alternation or backreferences — not ReDoS-prone.
const NON_WORD = /[^\p{L}\p{N}_]+/u;
const COMBINING_MARKS = /\p{M}+/gu;

export function normalizeMemoryText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(COMBINING_MARKS, "")
    .replaceAll("ß", "ss")
    .toLocaleLowerCase("und");
}

// Segment before folding marks: Thai word boundaries depend on the written vowels.
const DICTIONARY_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const WORDS = new Intl.Segmenter("und", { granularity: "word" });

const WRITTEN_SEPARATOR = /[^\p{L}\p{N}\p{M}]+/u;

export function* memoryWordSegments(text: string): Iterable<string> {
  if (!DICTIONARY_SCRIPT.test(text)) return;
  for (const run of text.split(WRITTEN_SEPARATOR)) {
    if (!DICTIONARY_SCRIPT.test(run)) continue;
    for (const { segment, isWordLike } of WORDS.segment(run)) {
      if (isWordLike && segment !== run) yield segment;
    }
  }
}

export function wholeMemoryWords(text: string): readonly string[] {
  return normalizeMemoryText(text).split(NON_WORD).filter(Boolean);
}

export function tokenizeMemoryText(text: string): readonly string[] {
  const seen = new Set(wholeMemoryWords(text));
  for (const segment of memoryWordSegments(text)) {
    for (const word of wholeMemoryWords(segment)) seen.add(word);
  }
  return [...seen];
}

const MIN_SHARED_PREFIX_CHARS = 4;
const GRAMMATICAL_ENDING = /^(?:s|es|e|n|en|ed|ing)$/u;

// Two tokens are the same word only when one is a short inflection of the other: "Tabelle" reaches
// "Tabellen", and "Java" does not reach "JavaScript".
export function sameMemoryWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
  return (
    shorter.length >= MIN_SHARED_PREFIX_CHARS &&
    longer.startsWith(shorter) &&
    GRAMMATICAL_ENDING.test(longer.slice(shorter.length)) &&
    !/\p{N}/u.test(shorter)
  );
}
