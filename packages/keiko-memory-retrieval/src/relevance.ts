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

// Exact casing distinguishes the Go language and common technical abbreviations from ordinary
// words. Require a whole token so CI does not match CICD or a longer identifier.
const SHORT_CODING_TERMS: ReadonlySet<string> = new Set(
  "AI CD CI DB GC Go IO IP JS OS PR QA TS UI UX VM".split(" "),
);
const CODING_WORD = /[\p{L}\p{M}\p{N}_]+/gu;

function shortCodingTerms(text: string): ReadonlySet<string> {
  const terms = new Set<string>();
  for (const [word] of text.matchAll(CODING_WORD)) {
    if (SHORT_CODING_TERMS.has(word)) terms.add(word);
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
