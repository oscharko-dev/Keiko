// Whether the person's words name a stored statement with the same polarity (#4684). Both texts are
// split into clauses; a word stands in a negated clause ("the room is not loud", "Ich will Filz
// nicht") or on the rejected side of a choice ("cork over thick felt", "statt dem dicken Filz"). A
// target word names a statement only when it stands the same way in both, so "Forget that the room
// is loud" never reaches "the room is not loud" and "Forget that I chose felt" never reaches "I
// chose cork over felt". When in doubt the words do not match, and the person is asked instead.

import { isNegated, sameFactWord } from "@oscharko-dev/keiko-memory-capture";

const WORD_RE = /[\p{L}\p{N}'’-]+/gu;
// Punctuation and the words that start a new clause end a negation's or an option's reach.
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
  return clausesOf(text).flatMap((words) => {
    if (kind === "negation") return negatedClause(words) ? tokenize(words.join(" ")) : [];
    const start = words.findIndex((word) => ALTERNATIVE_MARKERS.has(word));
    return start < 0 ? [] : tokenize(words.slice(start + 1).join(" "));
  });
}

function clausesOf(text: string): readonly (readonly string[])[] {
  const clauses: string[][] = [];
  for (const segment of text.split(PUNCTUATION_RE)) {
    let clause: string[] = [];
    for (const word of wordsOf(segment)) {
      if (CLAUSE_WORDS.has(word)) {
        clauses.push(clause);
        clause = [];
      } else clause.push(word);
    }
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
