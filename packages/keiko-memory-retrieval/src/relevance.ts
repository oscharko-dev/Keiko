// Lexical-relevance primitive. Deterministic Jaccard over the informative words of (body + tags).
// The only document-frequency state is the caller's `commonWords`, read from the memories weighed
// together, so the score stays pure and reproducible for the same store (#4205 L5): no list of any
// language decides which words carry no topic.

import {
  memoryWordsText,
  personMemoryTags,
  sameMemoryWord,
  tokenizeMemoryText,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";

export const tokenize = tokenizeMemoryText;

// A word names a topic when it has at least three characters and is not common in the memories it
// is weighed against. No list of any language says which words carry no topic
// (#4205 L5): the caller passes which words most memories share (`commonWords`), so a word written
// in every fact ("ich", "the", "nutze") never makes an unrelated memory fit a question (#4228).
const MIN_INFORMATIVE_CHARS = 3;

export type CommonWords = (word: string) => boolean;

const NO_COMMON_WORDS: CommonWords = () => false;

function informativeWords(text: string, commonWords: CommonWords): readonly string[] {
  return tokenize(text).filter(
    (word) => word.length >= MIN_INFORMATIVE_CHARS && !commonWords(word),
  );
}

/** Whether `text` holds a word that can name a topic among the memories weighed together. */
export function hasInformativeWord(
  text: string | undefined,
  commonWords: CommonWords = NO_COMMON_WORDS,
): boolean {
  return text !== undefined && informativeWords(text, commonWords).length > 0;
}

/**
 * Jaccard similarity between the query's informative words and the record's (body + tags).
 * Returns 0 for empty/undefined queries; returns 1 when the two sets are equal. A word the memories
 * weighed together mostly state (`commonWords`) or a word below three characters names no topic, so
 * it neither raises nor dilutes the score (#4205 L5).
 */
export function lexicalRelevance(
  queryText: string | undefined,
  record: MemoryRecord,
  commonWords: CommonWords = NO_COMMON_WORDS,
): number {
  if (queryText === undefined || queryText === "") return 0;
  const queryTokens = new Set(informativeWords(queryText, commonWords));
  if (queryTokens.size === 0) return 0;
  const docTokens = recordTokens(record, commonWords);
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

function recordTokens(record: MemoryRecord, commonWords: CommonWords): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const t of informativeWords(memoryWordsText(record), commonWords)) tokens.add(t);
  // Keiko's own tags are not the person's words about the fact.
  for (const tag of personMemoryTags(record.tags)) {
    for (const t of informativeWords(tag, commonWords)) tokens.add(t);
  }
  return tokens;
}

/**
 * Number of the question's informative words that the record's statement or evidence states, counting a short
 * inflection as the same word ("Tabelle" and "Tabellen"). Tags are not read: they are labels the
 * system set, not words the person said.
 */
export function sharedInformativeWordCount(
  queryText: string | undefined,
  record: MemoryRecord,
  commonWords: CommonWords = NO_COMMON_WORDS,
): number {
  return sharedInformativeWordCountInText(queryText, memoryWordsText(record), commonWords);
}

/**
 * The same count for any text a memory stands for, such as a fact it superseded or a Coding
 * memory's source parts. A name below three characters ("CI", "Go") is never evidence: its meaning
 * depends on the sentence around it, and such a memory is found by its longer words.
 */
export function sharedInformativeWordCountInText(
  queryText: string | undefined,
  text: string,
  commonWords: CommonWords = NO_COMMON_WORDS,
): number {
  if (queryText === undefined || queryText === "") return 0;
  const recordWords = informativeWords(text, commonWords);
  if (recordWords.length === 0) return 0;
  return informativeWords(queryText, commonWords).filter((word) =>
    recordWords.some((recordWord) => sameMemoryWord(word, recordWord)),
  ).length;
}

// A word is common when more than half of the memories weighed together state it, and at least
// three do. No list of any language says which words carry no topic (#4205 L5), and no statistic over
// the memories alone can tell a word every sentence carries from a topic many memories share: "mir"
// in four of eight memories and "Postgres" in four of eight look the same. The rule therefore fails
// toward recall. A topic stays evidence until it outnumbers the rest of the store, at the cost that
// a function word stated by fewer than half of the memories can let an unrelated memory through;
// the semantic score and the model decide among what is retrieved. Telling the two apart is the
// retrieval rebuild's (#4205 step 6).
const COMMON_WORD_MIN_COUNT = 3;

/** How many of the weighed memories state each word, read the same way as the count reads them. */
export interface PoolWords {
  readonly isCommon: CommonWords;
  readonly statedBy: (word: string) => number;
}

/** The words of `texts`: which are common, and how many of the texts state each one. */
export function poolWordsOf(texts: readonly string[]): PoolWords {
  const documentFrequency = new Map<string, number>();
  for (const text of texts) {
    for (const word of tokenize(text)) {
      if (word.length < MIN_INFORMATIVE_CHARS) continue;
      documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
    }
  }
  const limit = Math.max(COMMON_WORD_MIN_COUNT, Math.floor(texts.length / 2) + 1);
  const statedBy = (word: string): number => documentFrequency.get(word) ?? 0;
  return { isCommon: (word) => statedBy(word) >= limit, statedBy };
}

/** The words that most of `texts` state. */
export function commonWordsOf(texts: readonly string[]): CommonWords {
  return poolWordsOf(texts).isCommon;
}
