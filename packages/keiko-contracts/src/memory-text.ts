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

export function tokenizeMemoryText(text: string): readonly string[] {
  if (text === "") return [];
  const split = normalizeMemoryText(text).split(NON_WORD);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of split) {
    if (piece === "" || seen.has(piece)) continue;
    seen.add(piece);
    out.push(piece);
  }
  return out;
}

const MIN_SHARED_PREFIX_CHARS = 4;
const MAX_INFLECTION_CHARS = 3;

// Two tokens are the same word only when one is a short inflection of the other: "Tabelle" reaches
// "Tabellen", and "Java" does not reach "JavaScript".
export function sameMemoryWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
  return (
    shorter.length >= MIN_SHARED_PREFIX_CHARS &&
    longer.length - shorter.length <= MAX_INFLECTION_CHARS &&
    longer.startsWith(shorter)
  );
}
