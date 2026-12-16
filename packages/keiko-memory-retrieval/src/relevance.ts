// Lexical-relevance primitive. Deterministic Jaccard over (body + tags) tokens.
// No IDF, no document-frequency state — keeps the function pure and the score reproducible
// across runs without a corpus dependency. The brief explicitly permits "normalized token
// Jaccard or simple BM25-lite without IDF — keep deterministic"; Jaccard is the simplest
// fully-deterministic choice and the cheapest to reason about for explainability.

import {
  personMemoryTags,
  sameMemoryWord,
  tokenizeMemoryText,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";

export const tokenize = tokenizeMemoryText;

function recordTokens(record: MemoryRecord): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const t of tokenize(record.body)) tokens.add(t);
  // Keiko's own tags are not the person's words about the fact.
  for (const tag of personMemoryTags(record.tags)) {
    for (const t of tokenize(tag)) tokens.add(t);
  }
  return tokens;
}

/**
 * Jaccard similarity between the query token set and the record token set (body + tags).
 * Returns 0 for empty/undefined queries; returns 1 when the two sets are equal.
 */
export function lexicalRelevance(queryText: string | undefined, record: MemoryRecord): number {
  if (queryText === undefined || queryText === "") return 0;
  const queryTokens = new Set(tokenize(queryText));
  if (queryTokens.size === 0) return 0;
  const docTokens = recordTokens(record);
  if (docTokens.size === 0) return 0;
  let intersection = 0;
  for (const t of queryTokens) {
    if (docTokens.has(t)) intersection += 1;
  }
  // Union = |A| + |B| - |A ∩ B|
  const union = queryTokens.size + docTokens.size - intersection;
  if (union === 0) return 0;
  return intersection / union;
}

// Words that name no topic: pronouns, auxiliaries, modal verbs, particles and politeness, in the
// shared tokenizer's folded and stemmed spelling. The shared stopword list keeps them because
// capture reads them; the strict floor ignores them, so a shared "mir" or "bitte" never makes an
// unrelated memory fit a question (#4228). Words shorter than three letters are ignored as well.
const FUNCTION_WORDS: ReadonlySet<string> = new Set(
  `
  aber alle alles also auch bist bitte dabei dann danke dass dein deine deinem deinen deiner
  dich diese dieser dies dir doch dort durfen etwas euch habe haben hast hat hier ihm ihn
  ihnen ihr ihre immer jetzt kann kannst kein keine konnen konntest mal mein meine meinem
  meinen meiner mich mir muss musst mussen nicht noch nur schon sehr sein seine sich sie soll
  sollst sollen uns unser unsere wann war waren warum weil wenn werden wer wird wirst willst
  uber gibt mehr wieder viel viele machen mache nach ohne dieses diesem seinen seiner gerne
  gern einfach eigentlich wollen wurde wurdest about all any been being but can could did does
  had has have her his how into just may might must not our please shall she should some than
  thanks that their them then these they this those very was were when where who why will
  would you your yours
`
    .trim()
    .split(/\s+/u),
);
// A usage verb can connect different Coding topics without naming either of them. Normalize the
// English and German forms with the same tokenizer as the query and fact. Other profiles retain
// their existing vocabulary.
const CODING_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  ...FUNCTION_WORDS,
  ...tokenize(
    "what which use uses used using " +
      "nutze nutzt nutzen nutzte nutzten benutze benutzt benutzen benutzte benutzten " +
      "verwende verwendet verwenden verwendete verwendeten",
  ),
]);
const MIN_INFORMATIVE_CHARS = 3;

// Whole, case-sensitive abbreviations distinguish CI from ci or CICD. A title-cased alias
// needs a grammatical role because it can also be a label or the first word of an instruction.
const SHORT_CODING_TERMS: ReadonlySet<string> = new Set(
  "AI CD CI DB GC Go IO IP JS OS PR QA TS UI UX VM".split(" "),
);
const CODING_WORD = /[\p{L}\p{M}\p{N}_]+/gu;
const SHORT_TOPIC_OBJECT_CUES: ReadonlySet<string> = new Set(
  "about define describe explain use used uses using beschreibe erkläre über verwendet".split(" "),
);
const SHORT_TOPIC_QUESTION = /^(?:what[\t\p{Zs}]+is|was[\t\p{Zs}]+ist)[\t\p{Zs}]+$/iu;
const SHORT_TOPIC_COPULAS: ReadonlySet<string> = new Set(["is", "ist"]);
const SHORT_TOPIC_PREDICATES: ReadonlySet<string> = new Set([
  ...SHORT_TOPIC_COPULAS,
  "has",
  "supports",
  "uses",
  "hat",
  "nutzt",
]);
const TECHNICAL_TOPIC_HEADS: ReadonlySet<string> = new Set(
  (
    "compiler infrastructure language module modules programming runtime socket sockets " +
    "toolchain laufzeit modul module programmiersprache"
  ).split(" "),
);
const ROLE_MODIFIERS: ReadonlySet<string> = new Set(["as", "als"]);
const TOPIC_ADJUNCTS: ReadonlySet<string> = new Set(
  "at for from in of on through to with an bei für im mit nach über von zu".split(" "),
);
const NOMINAL_COORDINATORS: ReadonlySet<string> = new Set([
  "and",
  "but",
  "or",
  "aber",
  "oder",
  "und",
]);
const NOMINAL_BOUNDARIES: ReadonlySet<string> = new Set([
  ...SHORT_TOPIC_PREDICATES,
  ...ROLE_MODIFIERS,
  ...TOPIC_ADJUNCTS,
  ...NOMINAL_COORDINATORS,
  "are",
  "that",
  "which",
  "sind",
]);
const SHORT_TOPIC_QUOTES: ReadonlyMap<string, string> = new Map([
  ["`", "`"],
  ["'", "'"],
  ['"', '"'],
  ["“", "”"],
  ["„", "“"],
]);

type ObjectSuffix = "admitted" | "continuation" | "withheld";

interface CodingQuotation {
  readonly start: number;
  readonly end: number;
  readonly content: string | undefined;
}

interface CodingWord {
  readonly spelling: string;
  readonly folded: string;
  readonly start: number;
  readonly end: number;
  readonly nominalHead: string;
  readonly objectSuffix: ObjectSuffix;
  readonly quotation: CodingQuotation | undefined;
}

function horizontalGap(text: string, leftEnd: number, rightStart: number): boolean {
  return /^[\t\p{Zs}]+$/u.test(text.slice(leftEnd, rightStart));
}

function continuesNominal(text: string, from: number, next: CodingWord): boolean {
  if (NOMINAL_BOUNDARIES.has(next.folded)) return false;
  const gap = text.slice(from, next.start);
  return (
    horizontalGap(text, from, next.start) ||
    /^[-‐‑]$/u.test(gap) ||
    (next.folded === "s" && /^['’]$/u.test(gap))
  );
}

function codingQuotations(text: string): CodingQuotation[] {
  const quotations: CodingQuotation[] = [];
  let opening: { readonly start: number; readonly closing: string } | undefined;
  for (const match of text.matchAll(/['"“”„`]/gu)) {
    const [mark] = match;
    const start = match.index;
    if (opening === undefined) {
      const closing = SHORT_TOPIC_QUOTES.get(mark);
      // A word-ending apostrophe is possessive, not an opening quotation mark.
      if (
        closing !== undefined &&
        (mark !== "'" || !/[\p{L}\p{M}\p{N}_]$/u.test(text.slice(Math.max(0, start - 2), start)))
      ) {
        opening = { start, closing };
      }
    } else if (
      mark === opening.closing &&
      (mark !== "'" || !/^[\p{L}\p{M}\p{N}_]/u.test(text.slice(start + 1, start + 3)))
    ) {
      quotations.push({
        start: opening.start,
        end: start + 1,
        content: text.slice(opening.start + 1, start).trim(),
      });
      opening = undefined;
    }
  }
  if (opening !== undefined) {
    quotations.push({ start: opening.start, end: text.length, content: undefined });
  }
  return quotations;
}

/** Compute head and suffix evidence once even when many aliases share a clause. */
function codingWords(text: string): readonly CodingWord[] {
  const words: CodingWord[] = [];
  const quotations = codingQuotations(text);
  let quotation = quotations.pop();
  let next: CodingWord | undefined;
  let complement: CodingWord | undefined;
  for (const match of [...text.matchAll(CODING_WORD)].reverse()) {
    const [spelling] = match;
    const folded = spelling.toLowerCase();
    const start = match.index;
    const end = start + spelling.length;
    const nominalHead =
      next !== undefined && continuesNominal(text, end, next) ? next.nominalHead : folded;
    const objectSuffix = readObjectSuffix(text, end, next, complement);
    while (quotation !== undefined && start < quotation.start) quotation = quotations.pop();
    complement = next;
    next = {
      spelling,
      folded,
      start,
      end,
      nominalHead,
      objectSuffix,
      quotation: quotation !== undefined && start < quotation.end ? quotation : undefined,
    };
    words.push(next);
  }
  return words.reverse();
}

function hasTechnicalNominal(text: string, from: number, first: CodingWord | undefined): boolean {
  return (
    first !== undefined &&
    horizontalGap(text, from, first.start) &&
    TECHNICAL_TOPIC_HEADS.has(first.nominalHead)
  );
}

function hasShortTopicSubject(
  text: string,
  topicEnd: number,
  next: CodingWord | undefined,
  complement: CodingWord | undefined,
): boolean {
  if (next === undefined || !horizontalGap(text, topicEnd, next.start)) return false;
  // A finite predicate may introduce a technical complement. A compound must name that
  // domain itself, so a technical modifier of a label does not qualify the alias.
  if (SHORT_TOPIC_PREDICATES.has(next.folded)) {
    return hasTechnicalNominal(text, next.end, complement);
  }
  return TECHNICAL_TOPIC_HEADS.has(next.folded) && TECHNICAL_TOPIC_HEADS.has(next.nominalHead);
}

function hasShortTopicObject(
  text: string,
  topicStart: number,
  cue: CodingWord | undefined,
  before: CodingWord | undefined,
): boolean {
  if (cue === undefined || !horizontalGap(text, cue.end, topicStart)) return false;
  return (
    SHORT_TOPIC_OBJECT_CUES.has(cue.folded) ||
    (before !== undefined && SHORT_TOPIC_QUESTION.test(text.slice(before.start, topicStart)))
  );
}

function classifyObjectQualifier(
  text: string,
  next: CodingWord,
  complement: CodingWord | undefined,
  hasAppositionSeparator: boolean,
): ObjectSuffix {
  const assignsRole = ROLE_MODIFIERS.has(next.folded);
  if (
    assignsRole ||
    SHORT_TOPIC_COPULAS.has(next.folded) ||
    NOMINAL_COORDINATORS.has(next.folded)
  ) {
    if (!hasTechnicalNominal(text, next.end, complement)) return "withheld";
    // Copulas and coordinated nominals qualify an expression without starting an object adjunct.
    return assignsRole ? "admitted" : "continuation";
  }
  if (TOPIC_ADJUNCTS.has(next.folded)) return "admitted";
  if (hasAppositionSeparator) {
    return TECHNICAL_TOPIC_HEADS.has(next.nominalHead) ? "admitted" : "withheld";
  }
  // An ordinary word can continue an adjunct, but cannot open one.
  return "continuation";
}

function readObjectSuffix(
  text: string,
  from: number,
  next: CodingWord | undefined,
  complement: CodingWord | undefined,
): ObjectSuffix {
  if (next === undefined) return "admitted";
  const gap = text.slice(from, next.start);
  if (/^\s*[.!?;]\s+$/u.test(gap)) return "admitted";
  // A later refusal stays attached across any intervening neutral adjunct.
  if (next.objectSuffix === "withheld") return "withheld";
  const hasAppositionSeparator = /^\s*[,:–—]\s*$/u.test(gap);
  if (hasAppositionSeparator || /^\s+$/u.test(gap)) {
    return classifyObjectQualifier(text, next, complement, hasAppositionSeparator);
  }
  return continuesNominal(text, from, next) ? "continuation" : "withheld";
}

function hasExplicitShortTopic(
  text: string,
  occurrence: CodingWord,
  words: readonly CodingWord[],
  index: number,
): boolean {
  const { quotation, spelling } = occurrence;
  // A quoted phrase can be a label. Only a quotation of the alias itself identifies the word.
  if (quotation !== undefined && quotation.content !== spelling) return false;
  const { start: topicStart, end: topicEnd } = quotation ?? occurrence;
  const next = words[index + 1];
  const complement = words[index + 2];
  const objectSuffix =
    quotation === undefined
      ? occurrence.objectSuffix
      : readObjectSuffix(text, topicEnd, next, complement);
  if (objectSuffix === "withheld") return false;
  return (
    (objectSuffix === "admitted" &&
      hasShortTopicObject(text, topicStart, words[index - 1], words[index - 2])) ||
    hasShortTopicSubject(text, topicEnd, next, complement)
  );
}

function shortCodingTerms(text: string): ReadonlySet<string> {
  const terms = new Set<string>();
  const words = codingWords(text);
  for (const [index, occurrence] of words.entries()) {
    const { spelling } = occurrence;
    if (!SHORT_CODING_TERMS.has(spelling)) continue;
    if (
      spelling === spelling.toUpperCase() ||
      hasExplicitShortTopic(text, occurrence, words, index)
    )
      terms.add(spelling);
  }
  return terms;
}

function informativeWords(text: string, functionWords: ReadonlySet<string>): readonly string[] {
  return tokenize(text).filter(
    (word) => word.length >= MIN_INFORMATIVE_CHARS && !functionWords.has(word),
  );
}

/**
 * Number of the question's informative words that the record's body states, counting a short
 * inflection as the same word ("Tabelle" and "Tabellen"). Tags are not read: they are labels the
 * system set, not words the person said.
 */
export function sharedInformativeWordCount(
  queryText: string | undefined,
  record: MemoryRecord,
): number {
  return sharedInformativeWordCountInText(queryText, record.body);
}

/** The same count for any text a memory stands for, such as a fact it superseded. */
export function sharedInformativeWordCountInText(
  queryText: string | undefined,
  text: string,
): number {
  return countSharedTopicWords(queryText, text, FUNCTION_WORDS);
}

function countSharedTopicWords(
  queryText: string | undefined,
  text: string,
  functionWords: ReadonlySet<string>,
): number {
  if (queryText === undefined || queryText === "") return 0;
  const recordWords = informativeWords(text, functionWords);
  if (recordWords.length === 0) return 0;
  return informativeWords(queryText, functionWords).filter((word) =>
    recordWords.some((recordWord) => sameMemoryWord(word, recordWord)),
  ).length;
}

/** The strict Coding recall floor also accepts explicit, whole short technical terms. */
export function sharedCodingInformativeWordCountInText(
  queryText: string | undefined,
  text: string,
): number {
  if (queryText === undefined || queryText.length === 0) return 0;
  const normalCount = countSharedTopicWords(queryText, text, CODING_FUNCTION_WORDS);
  const queryTerms = shortCodingTerms(queryText);
  if (queryTerms.size === 0) return normalCount;
  const recordTerms = shortCodingTerms(text);
  return normalCount + [...queryTerms].filter((term) => recordTerms.has(term)).length;
}
