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

// Exact casing identifies the uppercase abbreviations. A title-cased word can also be the
// ordinary first word of a sentence, so it needs a nearby reference to the technical topic.
// Whole tokens keep CI distinct from CICD or a longer identifier.
const SHORT_CODING_TERMS: ReadonlySet<string> = new Set(
  "AI CD CI DB GC Go IO IP JS OS PR QA TS UI UX VM".split(" "),
);
const CODING_WORD = /[\p{L}\p{M}\p{N}_]+/gu;
const SHORT_TOPIC_OBJECT_CUES: ReadonlySet<string> = new Set(
  "about define describe explain use used uses using beschreibe erkläre über verwendet".split(" "),
);
const SHORT_TOPIC_QUESTION = /^(?:what[\t\p{Zs}]+is|was[\t\p{Zs}]+ist)[\t\p{Zs}]+$/iu;
// Keep inflections verbatim so an instruction such as "Go use" cannot start a subject phrase.
const SHORT_TOPIC_PREDICATES: ReadonlySet<string> = new Set(
  "has is supports uses hat ist nutzt".split(" "),
);
const SHORT_TOPIC_TECHNICAL_CUES: ReadonlySet<string> = new Set(
  (
    "compiler infrastructure language module modules programming runtime socket sockets " +
    "toolchain laufzeit modul module programmiersprache"
  ).split(" "),
);
const SHORT_TOPIC_QUOTES: ReadonlyMap<string, string> = new Map([
  ["`", "`"],
  ["'", "'"],
  ['"', '"'],
  ["“", "”"],
  ["„", "“"],
]);

function horizontalGap(text: string, leftEnd: number, rightStart: number): boolean {
  return /^[\t\p{Zs}]+$/u.test(text.slice(leftEnd, rightStart));
}

function hasShortTopicSubject(
  text: string,
  topicEnd: number,
  following: readonly RegExpExecArray[],
): boolean {
  const [next, ...complement] = following;
  if (next === undefined || !horizontalGap(text, topicEnd, next.index)) return false;
  const word = next[0].toLowerCase();
  if (SHORT_TOPIC_TECHNICAL_CUES.has(word)) return true;
  if (!SHORT_TOPIC_PREDICATES.has(word)) return false;
  // A finite verb identifies a subject. Its immediate complement must identify the domain.
  let end = next.index + next[0].length;
  for (const token of complement) {
    if (!horizontalGap(text, end, token.index)) return false;
    if (SHORT_TOPIC_TECHNICAL_CUES.has(token[0].toLowerCase())) return true;
    end = token.index + token[0].length;
  }
  return false;
}

function hasShortTopicObject(
  text: string,
  topicStart: number,
  preceding: readonly RegExpExecArray[],
): boolean {
  const cue = preceding.at(-1);
  const before = preceding.at(-2);
  if (cue === undefined || !horizontalGap(text, cue.index + cue[0].length, topicStart)) {
    return false;
  }
  if (SHORT_TOPIC_OBJECT_CUES.has(cue[0].toLowerCase())) return true;
  // A copula alone can just name a label. A definition question identifies the topic.
  return before !== undefined && SHORT_TOPIC_QUESTION.test(text.slice(before.index, topicStart));
}

function hasExplicitShortTopic(
  text: string,
  occurrence: RegExpExecArray,
  preceding: readonly RegExpExecArray[],
  following: readonly RegExpExecArray[],
): boolean {
  const wordStart = occurrence.index;
  const wordEnd = wordStart + occurrence[0].length;
  const quote = SHORT_TOPIC_QUOTES.get(text[wordStart - 1] ?? "");
  const quoteWidth = quote !== undefined && text[wordEnd] === quote ? 1 : 0;
  const topicStart = wordStart - quoteWidth;
  const topicEnd = wordEnd + quoteWidth;
  const after = following[0];
  const endsClause = after === undefined || /[.!?;:]/u.test(text.slice(topicEnd, after.index));
  return (
    (endsClause && hasShortTopicObject(text, topicStart, preceding)) ||
    hasShortTopicSubject(text, topicEnd, following)
  );
}

function shortCodingTerms(text: string): ReadonlySet<string> {
  const terms = new Set<string>();
  const words = [...text.matchAll(CODING_WORD)];
  for (const [index, occurrence] of words.entries()) {
    const [word] = occurrence;
    if (!SHORT_CODING_TERMS.has(word)) continue;
    if (
      word === word.toUpperCase() ||
      // Check the next three words of the same phrase for a technical cue.
      hasExplicitShortTopic(
        text,
        occurrence,
        words.slice(Math.max(0, index - 2), index),
        words.slice(index + 1, index + 4),
      )
    ) {
      terms.add(word);
    }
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
