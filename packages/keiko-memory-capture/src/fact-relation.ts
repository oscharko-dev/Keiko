// How a new fact relates to one the person already stated. The model labels the relation; these
// checks confirm it, because a wrong replacement would quietly lose a true fact and nobody approves
// learned facts. A check that cannot confirm a change leaves both facts standing.

import {
  normalizeMemoryText,
  type MemoryScopeKind,
  type MemoryType,
} from "@oscharko-dev/keiko-contracts/memory";

import {
  anyWordPattern,
  factWords,
  factWordSequence,
  hasWord,
  isNegated,
  isNumberWord,
  isPredicateWord,
  isSingleValuePredicate,
  spansPredicateClasses,
} from "./fact-text.js";
import { sameFactWord } from "./words.js";

export const FACT_RELATION_LABELS = ["new", "same", "update", "contradiction"] as const;

export type FactRelationLabel = (typeof FACT_RELATION_LABELS)[number];

export type FactComparison =
  | "same"
  | "reversed"
  | "number-changed"
  | "polarity-changed"
  | "slot-changed"
  // The same words, stated with their values assigned to other contexts: never a confirmation.
  | "reassigned"
  | "different";

export const FACT_CHANGE_BASES = [
  "reversed",
  "number-changed",
  "polarity-changed",
  "slot-changed",
  "stated-change",
  // The person told of something they did or reached whose result holds now (#4792).
  "completed-change",
  // The person repeated the fact with a new end date (#4212).
  "validity-changed",
  // The person gave a reason for a learned decision it did not have yet (#4697).
  "details-added",
] as const;

export type FactChangeBasis = (typeof FACT_CHANGE_BASES)[number];

export interface KnownFact {
  readonly id: string;
  readonly body: string;
  // A fact a learned one may confirm and never replace: what the person stated clearly, and anything
  // outside their private scope.
  readonly fixed?: boolean;
  // Where the fact lives. A team's fact is compared only with its project's facts, so it never
  // confirms or replaces what the person keeps privately.
  readonly scopeKind?: MemoryScopeKind;
  // When the fact stops holding. Absent means it holds without a stated end.
  readonly validUntil?: number;
  // What kind of fact it is and, for a decision, its stored reason, so a reason the person gives
  // later finds the decision it explains (#4697).
  readonly type?: MemoryType;
  readonly reason?: string;
  // The decision Keiko learned last in this conversation, which a reason without the option's words
  // may explain (#4697).
  readonly latestInConversation?: boolean;
  // Whether Keiko learned it from this conversation; only such a decision gains a later reason, so
  // forgetting the conversation's messages always finds it (#4697).
  readonly inConversation?: boolean;
}

export type FactRelationDecision =
  | { readonly kind: "new" }
  | { readonly kind: "confirm"; readonly factId: string }
  | { readonly kind: "supersede"; readonly factId: string; readonly basis: FactChangeBasis };

const MAX_SLOT_WORDS = 2;
const COMPARATOR_RE = anyWordPattern([
  "als",
  "anstatt",
  "instead",
  "over",
  "rather",
  "statt",
  "than",
  "versus",
  "vs",
  "über",
  "ueber",
  "gegenüber",
  "gegenueber",
]);
// "Ab jetzt lieber Listen" names no word of "Ich bevorzuge Tabellen" and changes it all the same:
// both are preferences. Only a stated change with a model label gets this far.
const PREFERENCE_RE = anyWordPattern([
  "bevorzuge",
  "bevorzugt",
  "lieber",
  "liebe",
  "liebt",
  "mag",
  "like",
  "likes",
  "prefer",
  "prefers",
  "rather",
]);
const QUALIFIER_RE = /(?:^|[^\p{L}])(?:für|fuer|for)\s+(\S.*)$/iu;
const STATED_CHANGE_RE = anyWordPattern([
  "ab jetzt",
  "ab sofort",
  "von nun an",
  "künftig",
  "kuenftig",
  "inzwischen",
  "mittlerweile",
  "neuerdings",
  "seit kurzem",
  "seit heute",
  "seit diesem",
  "seit dieser",
  "nicht mehr",
  "stattdessen",
  "lieber",
  "jetzt",
  "gewechselt",
  "umgestiegen",
  "from now on",
  "no longer",
  "instead",
  "anymore",
  "any more",
  "switched",
  "moved to",
  "now",
  "these days",
  "nowadays",
  "recently",
  "since this",
  // A correction says the known value was wrong: "Das war falsch. Ich arbeite in Düsseldorf."
  "das war falsch",
  "das ist falsch",
  "das stimmt nicht",
  // Only as an introduction: "Korrektur: …", never the noun "an der Korrektur".
  String.raw`korrektur\s*:`,
  "ich meinte",
  "that was wrong",
  "that['’]s wrong",
  "that is wrong",
  String.raw`correction\s*:`,
  "i meant",
]);
// A return to an earlier value: "I use the Everforest theme again". It says the new value is recent,
// not that the old one ended, so it changes only a labelled fact whose frame it repeats: "theme" and
// "editor", not just the "plays" of "plays piano".
const RETURN_RE = anyWordPattern(["wieder", "erneut", "again"]);
// What the person is: "Ich bin Kreditanalystin" and "Seit diesem Monat bin ich Teamleiterin" share no
// word and describe one thing all the same. Only a stated change with a model label gets this far.
const SELF_DESCRIPTION_RE = anyWordPattern(["ich bin", "bin ich", "i am", "i['’]m"]);

function unmatched(words: readonly string[], other: readonly string[]): readonly string[] {
  return words.filter((word) => !hasWord(other, word));
}

function keepsOrder(a: readonly string[], b: readonly string[]): boolean {
  let last = -1;
  for (const word of a) {
    const index = b.findIndex((candidate) => sameFactWord(candidate, word));
    if (index < last) return false;
    last = index;
  }
  return true;
}

const CLAUSE_SPLIT_RE = /\s(?:and|und|oder|or)\s|[,;]/u;
const MIN_CLAUSE_WORDS = 2;

// A shared verb ("use") belongs to no clause; "work" and "live" name the context of one.
function clausesOf(text: string): readonly (readonly string[])[] {
  return normalizeMemoryText(text)
    .split(CLAUSE_SPLIT_RE)
    .map((clause) =>
      factWords(clause).filter((word) => !isPredicateWord(word) || isSingleValuePredicate(word)),
    );
}

// "Java at home and Python at work" is not "Python at home and Java at work": the same words, with
// each value assigned to the other context. Only coordinated clauses that each carry a value and
// its context are judged, so a plain reordered list ("Java and Python") stays the same fact.
function reassignsClauses(a: string, b: string): boolean {
  const clausesA = clausesOf(a);
  const clausesB = clausesOf(b);
  if (clausesA.length < 2 || clausesA.length !== clausesB.length) return false;
  if ([...clausesA, ...clausesB].some((clause) => clause.length < MIN_CLAUSE_WORDS)) return false;
  return clausesA.some((clause) => !clausesB.some((other) => sameWords(clause, other)));
}

function equalWordsComparison(
  a: string,
  b: string,
  wordsA: readonly string[],
  wordsB: readonly string[],
): FactComparison {
  if (isNegated(a) !== isNegated(b)) return "polarity-changed";
  if (reassignsClauses(a, b)) return "reassigned";
  return COMPARATOR_RE.test(a) && !keepsOrder(wordsA, wordsB) ? "reversed" : "same";
}

// A person has one of these at a time, so a new value replaces the old one. The preposition decides:
// "Arbeitet bei Acme" names one employer, "Arbeitet mit Excel" one of many tools. A few words may
// stand between ("Ich arbeite jetzt bei Foo"). Each pattern ends where the slot's value begins.
const BETWEEN = String.raw`(?:[\p{L}\p{N}]+\s+){0,3}?`;
const SINGLE_VALUE_SLOT_RES: readonly RegExp[] = [
  new RegExp(String.raw`(?:^|[^\p{L}])arbeite\p{L}*\s+${BETWEEN}(?:bei|fur|fuer)\s+`, "u"),
  new RegExp(String.raw`(?:^|[^\p{L}])works?\s+${BETWEEN}(?:at|for)\s+`, "u"),
  new RegExp(String.raw`(?:^|[^\p{L}])wohn\p{L}*\s+${BETWEEN}in\s+`, "u"),
  new RegExp(String.raw`(?:^|[^\p{L}])lives?\s+${BETWEEN}in\s+`, "u"),
  // The verb, never the adjective: "Heißt Alex", "Ich heiße Alex", not "heiße Schokolade".
  /(?:^|[^\p{L}])(?:heisst|ich\s+heisse)\s+/u,
  /(?:^\s*|(?:is|am|i['’]m|be)\s+)(?:named|called)\s+/u,
];
// The value ends where the next phrase begins: "Acme" in "bei Acme mit Excel".
const VALUE_END_WORDS = [
  "mit",
  "seit",
  "als",
  "im",
  "in",
  "am",
  "an",
  "auf",
  "fur",
  "fuer",
  "wegen",
  "weil",
  "und",
  "oder",
  "with",
  "as",
  "since",
  "from",
  "on",
  "at",
  "for",
  "because",
  "and",
  "or",
];
const VALUE_END_RE = new RegExp(String.raw`\s(?:${VALUE_END_WORDS.join("|")})\s|[,;:.!?]`, "u");
// One preference at a time for one purpose: "Bevorzugt Tabellen für Zahlen". Using or liking
// something does not end using or liking another thing.
const CHOSEN_PREFERENCE_RE = anyWordPattern([
  String.raw`bevorzug\p{L}*`,
  "prefers?",
  "preferred",
  "lieber",
  "rather",
]);
// "Ich nutze jetzt auch Python" adds a fact; only a replacing word makes it a change.
const ADDITIVE_RE = anyWordPattern([
  "auch",
  "ebenfalls",
  "zusätzlich",
  "zusaetzlich",
  "außerdem",
  "ausserdem",
  "also",
  "too",
  "as well",
]);
const REPLACING_RE = anyWordPattern([
  "nicht mehr",
  "kein(?:e|en)? mehr",
  "stattdessen",
  "statt",
  "anstatt",
  "no longer",
  "anymore",
  "instead",
  "rather than",
]);

// The words of each one-at-a-time slot's value, or undefined where the text has no such slot.
function slotValues(text: string): readonly (readonly string[] | undefined)[] {
  const normalized = `${normalizeMemoryText(text)} `;
  return SINGLE_VALUE_SLOT_RES.map((slot) => {
    const match = slot.exec(normalized);
    if (match === null) return undefined;
    const rest = normalized.slice(match.index + match[0].length);
    const end = VALUE_END_RE.exec(rest);
    return factWords(end === null ? rest : rest.slice(0, end.index));
  });
}

function sameWords(a: readonly string[], b: readonly string[]): boolean {
  return unmatched(a, b).length === 0 && unmatched(b, a).length === 0;
}

// Whether a statement only adds to what is known: "auch", "also", without "nicht mehr" or "instead".
export function addsRatherThanReplaces(text: string): boolean {
  return ADDITIVE_RE.test(text) && !REPLACING_RE.test(text);
}

function sharesSingleValueSlot(a: string, b: string): boolean {
  const valuesB = slotValues(b);
  return slotValues(a).some((value, index) => value !== undefined && valuesB[index] !== undefined);
}

// The words that join one value of two words: "Tabellen mit Summenzeile" names one format, while
// "Tee morgens" names a drink and a time, which no word here joins.
const VALUE_JOINER_RE = /^(?:mit|ohne|with|without)$/u;

// Where the words a statement has and the other lacks begin, counted in fact words, when they form
// one value: a single word, or two joined by "mit" or "with". Null otherwise.
function valuePhraseOffset(text: string, other: readonly string[]): number | null {
  const pieces = normalizeMemoryText(text).split(/\s+/u);
  const positions: number[] = [];
  let offset = 0;
  pieces.forEach((piece, index) => {
    for (const word of factWords(piece)) {
      if (!hasWord(other, word)) positions.push(index);
      else if (positions.length === 0) offset += 1;
    }
  });
  const [first, second, ...rest] = positions;
  if (first === undefined || rest.length > 0) return null;
  if (second === undefined) return offset;
  const between = pieces.slice(first + 1, second);
  const joined = between.length > 0 && between.every((piece) => VALUE_JOINER_RE.test(piece));
  return joined ? offset : null;
}

// A chosen preference changes when one value differs at the same place on each side and the rest,
// its purpose and context, stays: "lange Antworten in Chats" is no change of "kurze Antworten in
// Meetings", while "Listen mit Nummerierung" changes "Tabellen mit Summenzeile".
function preferenceChanged(a: string, b: string): boolean {
  if (!CHOSEN_PREFERENCE_RE.test(a) || !CHOSEN_PREFERENCE_RE.test(b)) return false;
  const offsetA = valuePhraseOffset(a, factWords(b));
  return offsetA !== null && offsetA === valuePhraseOffset(b, factWords(a));
}

// A changed preference keeps its context: "light mode in the terminal" is no change of "dark mode in
// the editor". Other facts are not preferences, so this leaves them alone.
function keepsPreferenceContext(a: string, b: string): boolean {
  if (!CHOSEN_PREFERENCE_RE.test(a) || !CHOSEN_PREFERENCE_RE.test(b)) return true;
  return preferenceChanged(a, b);
}

// Two preferences that each name a context the other lacks ("dark mode in the editor", "light mode
// in the terminal") are two preferences, whatever the statement says about change.
function bringsOwnPreferenceContext(a: string, b: string): boolean {
  if (!CHOSEN_PREFERENCE_RE.test(a) || !CHOSEN_PREFERENCE_RE.test(b)) return false;
  const own = (words: readonly string[], other: readonly string[]): number =>
    unmatched(words, other).filter((word) => !isPredicateWord(word)).length;
  const wordsA = factWords(a);
  const wordsB = factWords(b);
  return own(wordsA, wordsB) >= MIN_CLAUSE_WORDS && own(wordsB, wordsA) >= MIN_CLAUSE_WORDS;
}

// Whether the value of a one-at-a-time slot differs: the new employer, not a new tool beside it.
function singleValueChanged(a: string, b: string): boolean {
  if (preferenceChanged(a, b)) return true;
  const valuesB = slotValues(b);
  return slotValues(a).some((value, index) => {
    const other = valuesB[index];
    return value !== undefined && other !== undefined && !sameWords(value, other);
  });
}

// A shared "bevorzugt" does not make "Tabellen" and "Tee" two values of one fact; a shared content
// word or a shared single-value slot does.
function sharesSlot(
  a: string,
  b: string,
  wordsA: readonly string[],
  wordsB: readonly string[],
): boolean {
  if (sharesSingleValueSlot(a, b)) return true;
  return wordsA.some((word) => hasWord(wordsB, word) && !isPredicateWord(word));
}

// Only the wording differs: "Mag Tabellen" and "Bevorzugt Tabellen". Living somewhere and working
// there are two facts, so a differing single-value predicate never reads as a rewording; nor does a
// predicate of another kind: using Python is not preferring it.
function predicateOnlyComparison(
  a: string,
  b: string,
  wordsA: readonly string[],
  wordsB: readonly string[],
  differing: readonly string[],
): FactComparison {
  if (differing.some((word) => isSingleValuePredicate(word))) return "different";
  if (spansPredicateClasses(differing)) return "different";
  return equalWordsComparison(a, b, wordsA, wordsB);
}

export function compareFacts(a: string, b: string): FactComparison {
  const wordsA = factWords(a);
  const wordsB = factWords(b);
  const onlyA = unmatched(wordsA, wordsB);
  const onlyB = unmatched(wordsB, wordsA);
  if (wordsA.length === 0 || wordsB.length === 0) return "different";
  const differing = [...onlyA, ...onlyB];
  if (differing.every((word) => isPredicateWord(word))) {
    return predicateOnlyComparison(a, b, wordsA, wordsB, differing);
  }
  const shared = wordsA.length - onlyA.length;
  if (shared === 0 || onlyA.length !== onlyB.length) return "different";
  if (differing.every((word) => isNumberWord(word))) return "number-changed";
  return sharesSlot(a, b, wordsA, wordsB) && onlyA.length <= MAX_SLOT_WORDS
    ? "slot-changed"
    : "different";
}

// Whether a stored body states a preference ("Bevorzugt Tabellen", "Likes dark mode").
export function statesPreference(body: string): boolean {
  return PREFERENCE_RE.test(body);
}

// Whether two bodies state one fact. A changed value or a reversed preference is never the same
// fact, however alike the two read.
export function statesSameFact(a: string, b: string): boolean {
  return compareFacts(a, b) === "same" && sameWordSequence(a, b);
}

// One fact needs the same words in the same order after normalization, repeats included (#4698): a
// word set alone calls "Anna reports to Berta" and "Berta reports to Anna" the same.
function sameWordSequence(a: string, b: string): boolean {
  const wordsA = factWordSequence(a);
  const wordsB = factWordSequence(b);
  return (
    wordsA.length === wordsB.length &&
    wordsA.every((word, index) => sameFactWord(wordsB[index] ?? "", word))
  );
}

function qualifierOf(body: string): readonly string[] | null {
  const match = QUALIFIER_RE.exec(body);
  return match?.[1] === undefined ? null : factWords(match[1]);
}

// "Tabellen für Zahlen" and "Tabellen für Text" share a preference and differ in what it is about.
function sameSubject(a: string, b: string): boolean {
  const qualifierA = qualifierOf(a);
  const qualifierB = qualifierOf(b);
  if (qualifierA === null || qualifierB === null) return true;
  return (
    unmatched(qualifierA, qualifierB).length === 0 && unmatched(qualifierB, qualifierA).length === 0
  );
}

function sharesWord(a: string, b: string): boolean {
  const wordsB = factWords(b);
  return factWords(a).some((word) => hasWord(wordsB, word));
}

function deterministicRelation(
  body: string,
  evidence: string,
  known: readonly KnownFact[],
): FactRelationDecision | null {
  const adds = addsRatherThanReplaces(evidence) || addsRatherThanReplaces(body);
  for (const fact of known) {
    const comparison = compareFacts(body, fact.body);
    if (comparison === "same") {
      // Same words in another order ("Anna reports to Berta") are another fact, not a confirmation.
      if (sameWordSequence(body, fact.body)) return { kind: "confirm", factId: fact.id };
      continue;
    }
    if (replacesByComparison(comparison, adds)) {
      return { kind: "supersede", factId: fact.id, basis: comparison };
    }
  }
  return null;
}

// A reversed or negated fact replaces the old one even when the person says "also". Only a changed
// value can be an addition: "I also run 10 km" beside "I run 5 km" adds a fact.
function replacesByComparison(
  comparison: FactComparison,
  adds: boolean,
): comparison is "reversed" | "number-changed" | "polarity-changed" {
  if (comparison === "reversed" || comparison === "polarity-changed") return true;
  return comparison === "number-changed" && !adds;
}

// Whether a stated change can be about the known fact: they share a word, or both are preferences or
// both say what the person is.
function statesSameKind(body: string, evidence: string, knownBody: string): boolean {
  if (sharesWord(body, knownBody)) return true;
  return [PREFERENCE_RE, SELF_DESCRIPTION_RE].some(
    (kind) => kind.test(evidence) && kind.test(knownBody),
  );
}

function statesChange(body: string, evidence: string, knownBody: string): boolean {
  if (STATED_CHANGE_RE.test(evidence)) return true;
  if (!RETURN_RE.test(evidence)) return false;
  const known = factWords(knownBody);
  return factWords(body).filter((word) => hasWord(known, word)).length >= MIN_CLAUSE_WORDS;
}

// A completed change the person tells of themself (#4792) is a closed form: the whole sentence is the
// change and its new value, with nothing but a time that has passed around it. Anything more may turn
// it into something else ("I moved to Hamburg for three months", "I joined the Initech waiting list",
// "I helped Anna who moved to Hamburg", "I wish I moved to Hamburg"), so it ends nothing.
const MONTH =
  "(?:january|february|march|april|may|june|july|august|september|october|november|december|januar|februar|marz|mai|juni|juli|oktober|dezember)";
const WEEKDAY =
  "(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)";
const PERIOD = `(?:week|month|year|spring|summer|autumn|fall|winter|woche|monat|jahr|fruhling|sommer|herbst|${MONTH}|${WEEKDAY})`;
const PASSED_TIME = `(?:${[
  "just|now|recently|finally|yesterday|today",
  "gerade|eben|jetzt|nun|kurzlich|neulich|endlich|vorgestern|gestern|heute",
  String.raw`(?:last|this|(?:letzte|vorige|vergangene|diese)[nrs]?)\s+${PERIOD}`,
  String.raw`(?:in|im)\s+${MONTH}`,
  String.raw`(?:on|am)\s+${WEEKDAY}`,
  String.raw`(?:an?|one|two|three|\d{1,2})\s+(?:day|week|month)s?\s+ago`,
  String.raw`vor\s+(?:einem|einer|zwei|drei|\d{1,2})\s+(?:tag|woche|monat)(?:en|n)?`,
].join("|")})`;
const TIMES = String.raw`(?:${PASSED_TIME}\s+){0,2}`;
const VALUE = "(.{1,100}?)";

function iDid(verb: string): RegExp {
  return new RegExp(
    String.raw`^(?:${PASSED_TIME},?\s+)?i(?:['’]ve|\s+have)?\s+${TIMES}(?:${verb})\s+${VALUE}(?:\s+${PASSED_TIME})?$`,
    "u",
  );
}

function ichHabe(before: string, verb: string): RegExp {
  const opening = String.raw`(?:ich\s+(?:bin|habe?)|${PASSED_TIME}\s+(?:bin|habe?)\s+ich)`;
  return new RegExp(String.raw`^${opening}\s+${TIMES}${before}${VALUE}\s+(?:${verb})$`, "u");
}

const EMPLOYER_CHANGE_RES: readonly RegExp[] = [
  iDid(String.raw`joined|started\s+(?:working\s+)?(?:at|with|for)`),
  ichHabe(String.raw`bei\s+`, "angefangen|begonnen|eingestiegen"),
];
const HOME_CHANGE_RES: readonly RegExp[] = [
  iDid(String.raw`(?:moved|relocated)\s+(?:back\s+)?to`),
  ichHabe(String.raw`nach\s+`, "(?:um)?gezogen"),
];
// For the one-at-a-time slots above at the same place; a slot without a form changes only by a stated
// value of its own.
const SLOT_CHANGE_RES: readonly (readonly RegExp[])[] = [
  EMPLOYER_CHANGE_RES,
  EMPLOYER_CHANGE_RES,
  HOME_CHANGE_RES,
  HOME_CHANGE_RES,
];
const NUMBER_CHANGE_RES: readonly RegExp[] = [
  iDid("reached|scored|achieved|attained|hit"),
  ichHabe("", "erreicht|erzielt|geschafft"),
];
const ARTICLES: ReadonlySet<string> = new Set(
  "a an the der die das den dem ein eine einen einem einer".split(" "),
);

function plainWords(text: string): readonly string[] {
  const words = normalizeMemoryText(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter((word) => !ARTICLES.has(word));
}

// The new values the sentence tells, each only when the state holds every word of it: "the Hamburg
// office" is not the "Hamburg" the model states.
function changedValues(
  sentence: string,
  state: string,
  forms: readonly RegExp[],
): readonly (readonly string[])[] {
  const told = normalizeMemoryText(sentence)
    .trim()
    .replace(/[.!]{1,3}$/u, "");
  const stated = plainWords(state);
  return forms
    .map((form) => plainWords(form.exec(told)?.[1] ?? ""))
    .filter((value) => value.length > 0 && value.every((word) => hasWord(stated, word)));
}

// What a known fact may say around its number without naming anything the person left out: "My high
// score is 124 points" says no more than "I reached 132 points". "My chess high score" does.
const RECORD_WORDS: readonly string[] = factWords(
  "high score highscore record best personal rekord bestleistung bestwert punktestand liegt",
);

function onlyNumber(words: readonly string[]): number | undefined {
  const numbers = words.filter(isNumberWord);
  return numbers.length === 1 ? Number(numbers[0]) : undefined;
}

// A number the person reached replaces a smaller record of the same thing. Everything the known fact
// names besides its number must stand in the sentence or only say that it is a record, and no other
// known fact may count the same thing; otherwise it is unclear which number the person means.
function reachesNumber(
  sentence: string,
  state: string,
  knownBody: string,
  known: readonly KnownFact[],
): boolean {
  if (compareFacts(state, knownBody) !== "number-changed") return false;
  const before = factWords(knownBody);
  const changed = unmatched(factWords(state), before);
  const [older, newer] = [onlyNumber(before), onlyNumber(changed)];
  if (older === undefined || newer === undefined || newer <= older) return false;
  return changedValues(sentence, state, NUMBER_CHANGE_RES).some((value) => {
    const counted = unmatched(value, changed);
    return (
      counted.length > 0 &&
      counted.length < value.length &&
      unmatched(before, [...value, ...RECORD_WORDS]).every(isNumberWord) &&
      !known.some((fact) => fact.body !== knownBody && countsToo(fact.body, counted))
    );
  });
}

function countsToo(body: string, counted: readonly string[]): boolean {
  const words = factWords(body);
  return words.some(isNumberWord) && counted.every((word) => hasWord(words, word));
}

function changesSlot(sentence: string, state: string, knownBody: string): boolean {
  const before = slotValues(knownBody);
  return slotValues(state).some((value, index) => {
    const known = before[index];
    if (value === undefined || known === undefined || sameWords(value, known)) return false;
    return (
      value.length > 0 &&
      changedValues(sentence, state, SLOT_CHANGE_RES[index] ?? []).some((told) =>
        value.every((word) => hasWord(told, word)),
      )
    );
  });
}

// "I just reached 132 points" ends "My high score is 124 points" and "I moved to Hamburg" ends "I live
// in Berlin", although the words share little. Two things must agree: the model states what is true now
// in the known fact's words ("I live in Hamburg"), and the person's whole sentence tells the change of
// that very value.
function completesChange(input: FactRelationInput, knownBody: string): boolean {
  const { state } = input;
  if (state === undefined || state === null) return false;
  const sentence = input.sentence ?? input.evidence;
  return (
    reachesNumber(sentence, state, knownBody, input.known) ||
    changesSlot(sentence, state, knownBody)
  );
}

function labelledChange(input: FactRelationInput, related: KnownFact): FactRelationDecision | null {
  const { body } = input;
  const evidence = changeEvidence(input.evidence, input.remark);
  if (!sameSubject(body, related.body) || addsRatherThanReplaces(evidence)) return null;
  // A model label alone replaces only a one-at-a-time value; anything else needs a stated change.
  if (
    compareFacts(body, related.body) === "slot-changed" &&
    singleValueChanged(body, related.body)
  ) {
    return { kind: "supersede", factId: related.id, basis: "slot-changed" };
  }
  if (
    statesChange(body, evidence, related.body) &&
    statesSameKind(body, evidence, related.body) &&
    !bringsOwnPreferenceContext(body, related.body)
  ) {
    return { kind: "supersede", factId: related.id, basis: "stated-change" };
  }
  if (completesChange(input, related.body)) {
    return { kind: "supersede", factId: related.id, basis: "completed-change" };
  }
  return null;
}

export interface FactRelationInput {
  readonly body: string;
  readonly evidence: string;
  // The whole sentence the evidence stands in; without it the evidence is the sentence.
  readonly sentence?: string;
  readonly label: FactRelationLabel;
  // The known fact the model named, when it named one.
  readonly related?: KnownFact;
  readonly known: readonly KnownFact[];
  // The person's sentence just before the evidence. A bare remark there ("Das war falsch.") states
  // the change the fact itself does not mention.
  readonly remark?: string | undefined;
  // What is true now, as the model states it, when the person told of something they did or reached.
  readonly state?: string | null;
}

// A remark that states a change and no fact of its own: "Das war falsch.", "Korrektur:".
function changeEvidence(evidence: string, remark: string | undefined): string {
  // A question states nothing: "Das war falsch?" asks, it does not correct.
  if (remark === undefined || remark.trim().endsWith("?") || !STATED_CHANGE_RE.test(remark)) {
    return evidence;
  }
  return factWords(remark).length <= MAX_SLOT_WORDS ? `${remark} ${evidence}` : evidence;
}

function keepingFixedFacts(
  decision: FactRelationDecision,
  known: readonly KnownFact[],
): FactRelationDecision {
  if (decision.kind !== "supersede") return decision;
  const fixed = known.some((fact) => fact.id === decision.factId && fact.fixed === true);
  return fixed ? { kind: "new" } : decision;
}

export function decideFactRelation(input: FactRelationInput): FactRelationDecision {
  return keepingFixedFacts(relationOf(input), input.known);
}

function relationOf(input: FactRelationInput): FactRelationDecision {
  const { body, evidence, label, related, known } = input;
  const certain = deterministicRelation(body, evidence, known);
  if (certain !== null) return certain;
  if (related === undefined) return { kind: "new" };
  if (label === "update" || label === "contradiction") {
    return labelledChange(input, related) ?? { kind: "new" };
  }
  // A "same" label the words do not prove is a new fact (#4698): keeping a fact twice is visible and
  // deletable, a dropped value is lost.
  return { kind: "new" };
}

function statementChanges(statement: string, fact: KnownFact): boolean {
  const comparison = compareFacts(statement, fact.body);
  if (replacesByComparison(comparison, addsRatherThanReplaces(statement))) return true;
  return (
    comparison === "slot-changed" &&
    STATED_CHANGE_RE.test(statement) &&
    !addsRatherThanReplaces(statement) &&
    sameSubject(statement, fact.body) &&
    keepsPreferenceContext(statement, fact.body)
  );
}

// The older learned fact a person's clear statement replaces. No model labels such a statement, so
// the words alone must show the change; several matches leave it unclear which one is meant.
export function factReplacedByStatement(
  statement: string,
  learned: readonly KnownFact[],
): KnownFact | null {
  const changed = learned.filter((fact) => statementChanges(statement, fact));
  return changed.length === 1 ? (changed[0] ?? null) : null;
}

function charBigrams(text: string): ReadonlySet<string> {
  const normalized = factWords(text).join(" ");
  const bigrams = new Set<string>();
  for (let index = 0; index < normalized.length - 1; index += 1) {
    bigrams.add(normalized.slice(index, index + 2));
  }
  return bigrams;
}

function bigramSimilarity(a: string, b: string): number {
  const bigramsA = charBigrams(a);
  const bigramsB = charBigrams(b);
  if (bigramsA.size === 0 || bigramsB.size === 0) return 0;
  const shared = [...bigramsA].filter((bigram) => bigramsB.has(bigram)).length;
  return shared / (bigramsA.size + bigramsB.size - shared);
}

// The known facts worth showing the model for one message: those that read most like it.
export function mostSimilarFacts(
  userText: string,
  known: readonly KnownFact[],
  limit: number,
): readonly KnownFact[] {
  // "Ab jetzt lieber Listen" shares no letters with "Bevorzugt Tabellen" and still changes it, so a
  // dissimilar fact stays eligible while there is room.
  if (factWords(userText).length === 0) return [];
  return known
    .map((fact) => ({ fact, similarity: bigramSimilarity(userText, fact.body) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit)
    .map(({ fact }) => fact);
}
