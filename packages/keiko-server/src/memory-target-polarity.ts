// Whether the person's words name a stored statement with the same polarity (#4684). Both texts are
// split into clauses; a word stands in a negated clause ("the room is not loud", "Ich will Filz
// nicht") or on the rejected side of a choice ("cork over thick felt", "statt dem dicken Filz"). A
// target word names a statement only when it stands the same way in both, so "Forget that the room
// is loud" never reaches "the room is not loud" and "Forget that I chose felt" never reaches "I
// chose cork over felt". When in doubt the words do not match, and the person is asked instead.

import { isNegated, sameFactWord, statesChoice } from "@oscharko-dev/keiko-memory-capture";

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

// "or" carries a negation on to the next predicate ("not slippery or expensive to maintain") unless
// a new clause starts after it, with its own subject ("not slippery or it is …") or its own verb
// ("… or coffee is fine"). "and" ends the negation, as "I don't like tea and coffee is fine" shows.
const NEGATION_JOINS = new Set(["or", "oder"]);
const CLAUSE_VERBS = new Set(["is", "are", "was", "were", "ist", "sind", "war", "waren"]);

function endsNegation(words: readonly string[], index: number): boolean {
  const word = words[index] ?? "";
  if (!CLAUSE_WORDS.has(word)) return false;
  if (!NEGATION_JOINS.has(word) || CLAUSE_STARTS.has(words[index + 1] ?? "")) return true;
  const rest = words.slice(index + 1);
  const nextJoin = rest.findIndex((next) => CLAUSE_WORDS.has(next));
  return rest
    .slice(0, nextJoin < 0 ? rest.length : nextJoin)
    .some((next) => CLAUSE_VERBS.has(next));
}

function wordsOf(clause: string): readonly string[] {
  return lowerWords(clause.match(WORD_RE) ?? [], clause);
}

// In a text written all in capitals ("I CHOSE CORK OVER FELT AND IT WAS CHEAP") capitals mark no
// name, so every word is read in lower case.
function lowerWords(words: readonly string[], text: string): readonly string[] {
  return /\p{Ll}/u.test(text) ? words.map(lowerWord) : words.map((word) => word.toLowerCase());
}

// An all-capital word that reads like a pronoun ("IT support") is a name: it keeps its capitals, so
// it never opens a clause.
function lowerWord(word: string): string {
  const lower = word.toLowerCase();
  const name = word.length > 1 && word !== lower && word === word.toUpperCase();
  return name && CLAUSE_STARTS.has(lower) ? word : lower;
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
    return clausesOf(text, PUNCTUATION_RE, endsNegation).flatMap((words) =>
      negatedClause(words) ? tokenize(words.join(" ")) : [],
    );
  }
  return text
    .split(OPTION_END_RE)
    .flatMap((segment) => tokenize(rejectedWords(optionTokensOf(segment))));
}

// A comma is kept as a token for options: after a purpose it may open the next rejected option.
const OPTION_TOKEN_RE = /[\p{L}\p{N}'’-]+|,/gu;
const LIST_COMMA = ",";

function optionTokensOf(segment: string): readonly string[] {
  return lowerWords(segment.match(OPTION_TOKEN_RE) ?? [], segment);
}

// A purpose ("over felt for the walls") belongs to the option before it, and a list of rejected
// options may go on after it ("… for the walls or wool", "… for the walls, wool"), so "and", "or"
// or a comma after a purpose returns to the rejected side. A comma cannot tell a list item from a
// new clause, so when in doubt a word counts as rejected and the person is asked instead.
const PURPOSE_WORDS = new Set(["for", "für"]);
type OptionSide = "chosen" | "rejected" | "purpose";

function continuesList(words: readonly string[], index: number): boolean {
  const word = words[index] ?? "";
  if (word === LIST_COMMA) return true;
  return LIST_JOINS.has(word) && !opensClause(words, index);
}

function nextSide(side: OptionSide, words: readonly string[], index: number): OptionSide {
  const word = words[index] ?? "";
  if (ALTERNATIVE_MARKERS.has(word)) return "rejected";
  if (side === "chosen") return side;
  if (opensFrontedChoice(words, index)) return "chosen";
  if (side === "purpose" && continuesList(words, index)) return "rejected";
  if (!endsOption(words, index)) return side;
  return side === "rejected" && PURPOSE_WORDS.has(word) ? "purpose" : "chosen";
}

// A German choosing verb at the clause's end closes the choice, not the rejected option: "Kork statt
// Filz gewählt" rejects only felt.
function closesChoice(words: readonly string[], index: number): boolean {
  const next = words[index + 1];
  return statesChoice(words[index] ?? "") && (next === undefined || next === LIST_COMMA);
}

function rejectedWords(words: readonly string[]): string {
  const rejected: string[] = [];
  let side: OptionSide = "chosen";
  words.forEach((word, index) => {
    const next = nextSide(side, words, index);
    if (
      side === "rejected" &&
      next === "rejected" &&
      word !== LIST_COMMA &&
      !ALTERNATIVE_MARKERS.has(word) &&
      !closesChoice(words, index)
    )
      rejected.push(word);
    side = next;
  });
  return rejected.join(" ");
}

// A comma before a clause with its own subject ends a fronted alternative ("Instead of felt, I chose
// wool", "Statt Filz, ich wähle Wolle"; with the German verb first, "Statt Filz, habe ich Wolle
// gewählt"). After the choice the same comma may set off an aside, so the list goes on there ("cork
// over felt, I should add, and wool"), as it does before anything else ("over felt, slate and
// tile"), unless the clause makes a choice of its own ("cork over felt, I chose wool"): what it
// chooses is chosen, not rejected. A relative clause ("…, den ich nicht mag") describes the rejected
// option and starts no clause.
const INVERTED_SUBJECTS = new Set(["ich", "wir"]);
const RELATIVE_WORDS = new Set(["der", "die", "das", "den", "dem", "denen", "dessen", "deren"]);
RELATIVE_WORDS.add("welche").add("welcher").add("welches").add("welchen").add("welchem");

function opensClause(words: readonly string[], index: number): boolean {
  const next = words[index + 1] ?? "";
  if (words[index] !== LIST_COMMA) return CLAUSE_STARTS.has(next) || opensOwnChoice(words, index);
  if (RELATIVE_WORDS.has(next)) return false;
  if (!ALTERNATIVE_MARKERS.has(words[0] ?? "")) return opensOwnChoice(words, index);
  return CLAUSE_STARTS.has(next) || INVERTED_SUBJECTS.has(words[index + 2] ?? "");
}

// The auxiliary of a perfect whose choosing verb stands at the clause's end: "…, ich habe Wolle
// gewählt", "…, I have chosen wool".
const AUXILIARIES = new Set([
  "habe",
  "hab",
  "haben",
  "hatte",
  "hatten",
  "have",
  "has",
  "had",
  "ve",
]);

// A choosing verb before the clause ends at a comma or an alternative ("… Wolle gewählt").
function choosesBeforeClauseEnd(words: readonly string[], from: number): boolean {
  for (let index = from; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word === LIST_COMMA || ALTERNATIVE_MARKERS.has(word)) return false;
    if (statesChoice(word)) return true;
  }
  return false;
}

// A refusal in the clause: "… und entscheide mich gegen Schiefer", "… und habe Schiefer nicht
// gewählt" chooses nothing of its own, so the list of what is rejected goes on.
const REFUSALS = new Set(["not", "never", "no", "against", "nicht", "nie", "gegen"]);

function refusesBeforeClauseEnd(words: readonly string[], from: number): boolean {
  for (let index = from; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word === LIST_COMMA) return false;
    if (REFUSALS.has(word) || word.startsWith("kein") || word.endsWith("n't")) return true;
  }
  return false;
}

// A choosing verb at `at`, or an auxiliary there with the choosing verb later in the clause, and no
// refusal in it.
function choosesFrom(words: readonly string[], at: number, rest: number): boolean {
  const word = words[at] ?? "";
  const chooses =
    statesChoice(word) || (AUXILIARIES.has(word) && choosesBeforeClauseEnd(words, rest));
  return chooses && !refusesBeforeClauseEnd(words, at);
}

// "I've", "we've": a subject with its auxiliary in one word.
const CONTRACTED_PERFECTS = new Set(["i've", "we've", "you've", "they've"]);

function isSubjectWithAuxiliary(word: string): boolean {
  return CONTRACTED_PERFECTS.has(word.replaceAll("’", "'"));
}

// "…, I chose wool", "…, ich wähle Wolle", "…, wähle ich Wolle", "…, ich habe Wolle gewählt",
// "…, habe ich Wolle gewählt": a subject and a choosing verb, also as a complete perfect. After
// "and"/"und" the clause may share the subject: "… und habe Wolle gewählt", "… and chose wool".
function opensOwnChoice(words: readonly string[], index: number): boolean {
  const next = words[index + 1] ?? "";
  const after = words[index + 2] ?? "";
  if (CLAUSE_STARTS.has(next)) return choosesFrom(words, index + 2, index + 3);
  if (isSubjectWithAuxiliary(next)) {
    return choosesBeforeClauseEnd(words, index + 2) && !refusesBeforeClauseEnd(words, index + 2);
  }
  if (INVERTED_SUBJECTS.has(after)) return choosesFrom(words, index + 1, index + 3);
  return LIST_JOINS.has(words[index] ?? "") && choosesFrom(words, index + 1, index + 2);
}

// After a fronted alternative the choice starts where a clause with its own subject does, after a
// purpose too and with or without a comma ("Instead of felt for the walls, I chose wool", "Instead
// of felt I chose wool", "Statt Filz für die Wände nehme ich Wolle"). Inside a relative clause about
// the rejected option ("…, den ich im Keller habe") a subject starts nothing.
function opensFrontedChoice(words: readonly string[], index: number): boolean {
  if (!ALTERNATIVE_MARKERS.has(words[0] ?? "")) return false;
  const word = words[index] ?? "";
  if (word === LIST_COMMA || LIST_JOINS.has(word)) return opensClause(words, index);
  const opens = CLAUSE_STARTS.has(word) || INVERTED_SUBJECTS.has(words[index + 1] ?? "");
  // Read only where a subject is found, so a long rejected option stays linear.
  return opens && !insideRelativeClause(words, index);
}

function insideRelativeClause(words: readonly string[], index: number): boolean {
  const comma = words.lastIndexOf(LIST_COMMA, index - 1);
  return comma >= 0 && RELATIVE_WORDS.has(words[comma + 1] ?? "");
}

function endsOption(words: readonly string[], index: number): boolean {
  const word = words[index] ?? "";
  return (
    OPTION_END_WORDS.has(word) ||
    ((LIST_JOINS.has(word) || word === LIST_COMMA) && opensClause(words, index))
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

// The options a clause of its own chooses after a rejected list ("cork over felt, I chose wool"
// chooses wool), without its subject and choosing verb.
function ownChoiceWords(words: readonly string[]): readonly string[] {
  const chosen: string[] = [];
  let side: OptionSide = "chosen";
  let ownChoice = false;
  words.forEach((word, index) => {
    if (ALTERNATIVE_MARKERS.has(word)) ownChoice = false;
    else if (side !== "chosen" && startsOwnChoice(words, index)) ownChoice = true;
    else if (ownChoice && namesOption(word)) chosen.push(word);
    side = nextSide(side, words, index);
  });
  return chosen;
}

function startsOwnChoice(words: readonly string[], index: number): boolean {
  const word = words[index] ?? "";
  return (word === LIST_COMMA || LIST_JOINS.has(word)) && opensOwnChoice(words, index);
}

// A word of the chosen option, not the clause's subject, auxiliary or choosing verb.
function namesOption(word: string): boolean {
  return (
    word !== LIST_COMMA &&
    !CLAUSE_STARTS.has(word) &&
    !AUXILIARIES.has(word) &&
    !isSubjectWithAuxiliary(word) &&
    !statesChoice(word)
  );
}

function chosenAfterRejection(text: string, tokenize: PolarityTokenizer): readonly string[] {
  return text
    .split(OPTION_END_RE)
    .flatMap((segment) => tokenize(ownChoiceWords(optionTokensOf(segment)).join(" ")));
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
  if (kind !== "alternative") {
    // A negation has to agree both ways.
    return words.every((word) => marked(inTarget, word) === marked(inStatement, word));
  }
  // A rejected option in the statement has to be rejected in the person's words too; their words may
  // reject more (a German verb after "statt Filz" is still the choice), since every word has to
  // occur in the statement anyway, but never an option the statement chooses in a clause of its own
  // ("cork over wool" does not name "cork over felt, I chose wool").
  const chosen = chosenAfterRejection(texts.statement, tokenize);
  return words.every(
    (word) =>
      (!marked(inStatement, word) || marked(inTarget, word)) &&
      !(marked(inTarget, word) && marked(chosen, word)),
  );
}
