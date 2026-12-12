// Whether the person's words name a stored statement with the same polarity (#4684). Both texts are
// split into clauses; a word stands in a negated clause ("the room is not loud", "Ich will Filz
// nicht") or on the rejected side of a choice ("cork over thick felt", "statt dem dicken Filz"). A
// target word names a statement only when it stands the same way in both, so "Forget that the room
// is loud" never reaches "the room is not loud" and "Forget that I chose felt" never reaches "I
// chose cork over felt". When in doubt the words do not match, and the person is asked instead.

import { isNegated, sameFactWord } from "@oscharko-dev/keiko-memory-capture";

const WORD_RE = /[\p{L}\p{N}'’-]+/gu;
// Punctuation and the words that start a new clause end a negation's reach.
const PUNCTUATION_RE = /[.,;:!?]/u;
const CLAUSE_WORDS = new Set([
  "and",
  "but",
  "or",
  "because",
  "for",
  "while",
  "und",
  "aber",
  "oder",
  "sondern",
  "weil",
  "denn",
  "für",
]);
// A rejected option may be a list ("over felt, slate and tile"), so only a sentence end or a word
// that starts a reason or a contrast ends its reach.
const OPTION_END_RE = /[.;:!?]/u;
const OPTION_END_WORDS = new Set([
  "but",
  "because",
  "for",
  "while",
  "aber",
  "sondern",
  "weil",
  "denn",
  "für",
]);
// "and" or "or" continues the list of rejected options ("over felt and slate") unless a new clause
// with its own subject starts after it ("over felt and I like slate", "statt Filz und dann …").
const LIST_JOINS = new Set(["and", "or", "und", "oder"]);
const CLAUSE_STARTS = new Set([
  "i",
  "we",
  "you",
  "he",
  "she",
  "they",
  "it",
  "then",
  "ich",
  "wir",
  "du",
  "er",
  "sie",
  "es",
  "dann",
]);
// "without" and "ohne" deny only the thing they name, which makes it a rejected option.
const OBJECT_NEGATIONS = new Set(["without", "ohne"]);
const ALTERNATIVE_MARKERS = new Set([
  "over",
  "instead",
  "rather",
  "without",
  "statt",
  "anstatt",
  "anstelle",
  "ohne",
]);

export type PolarityKind = "negation" | "alternative";

function wordsOf(clause: string): readonly string[] {
  return (clause.match(WORD_RE) ?? []).map((word) => word.toLowerCase());
}

function negatedClause(words: readonly string[]): boolean {
  return words.some((word) => !OBJECT_NEGATIONS.has(word) && isNegated(word));
}

// How the resolver splits and stems a text into words, so marked words compare like its matches.
export type PolarityTokenizer = (text: string) => readonly string[];

// The words a text marks: every word of a negated clause, or every word of a clause from its
// alternative marker on.
function markedWords(
  text: string,
  kind: PolarityKind,
  tokenize: PolarityTokenizer,
): readonly string[] {
  if (kind === "negation") {
    return clausesOf(text, PUNCTUATION_RE, (words, index) =>
      CLAUSE_WORDS.has(words[index] ?? ""),
    ).flatMap((words) => (negatedClause(words) ? tokenize(words.join(" ")) : []));
  }
  return clausesOf(text, OPTION_END_RE, endsOption).flatMap((words) => {
    const start = words.findIndex((word) => ALTERNATIVE_MARKERS.has(word));
    return start < 0 ? [] : tokenize(words.slice(start + 1).join(" "));
  });
}

function endsOption(words: readonly string[], index: number): boolean {
  const word = words[index] ?? "";
  return (
    OPTION_END_WORDS.has(word) ||
    (LIST_JOINS.has(word) && CLAUSE_STARTS.has(words[index + 1] ?? ""))
  );
}

function clausesOf(
  text: string,
  ends: RegExp,
  endsAt: (words: readonly string[], index: number) => boolean,
): readonly (readonly string[])[] {
  const clauses: string[][] = [];
  for (const segment of text.split(ends)) {
    const words = wordsOf(segment);
    let clause: string[] = [];
    words.forEach((word, index) => {
      if (endsAt(words, index)) {
        clauses.push(clause);
        clause = [];
      } else clause.push(word);
    });
    clauses.push(clause);
  }
  return clauses;
}

export function agreesOnPolarity(
  words: readonly string[],
  texts: { readonly target: string; readonly statement: string },
  kind: PolarityKind,
  tokenize: PolarityTokenizer,
): boolean {
  const inTarget = markedWords(texts.target, kind, tokenize);
  const inStatement = markedWords(texts.statement, kind, tokenize);
  const marked = (list: readonly string[], word: string): boolean =>
    list.some((candidate) => sameFactWord(word, candidate));
  // A rejected option in the statement has to be rejected in the person's words too; their words may
  // reject more (a German verb after "statt Filz" is still the choice), since every word has to
  // occur in the statement anyway. A negation has to agree both ways.
  return words.every((word) =>
    kind === "alternative"
      ? !marked(inStatement, word) || marked(inTarget, word)
      : marked(inTarget, word) === marked(inStatement, word),
  );
}
