// Lexical-relevance primitive. Deterministic Jaccard over the informative words of (body + tags).
// Document frequency comes only from the caller: `commonWords`, read from the memories weighed
// together, and for Coding recall the counts of the person's own messages (`backgroundWordsOf`), so
// the score stays pure and reproducible for the same inputs (#4205 L5, #4841): no list of any
// language decides which words carry no topic.

import {
  memoryWordsText,
  personMemoryTags,
  sameMemoryWord,
  tokenizeMemoryText,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";

import type { MemoryWordBackground } from "./types.js";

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

export interface PreparedMemoryWordQuery {
  readonly words: readonly string[];
  readonly distinctWords: ReadonlySet<string>;
  readonly commonWords: CommonWords;
}

export function prepareMemoryWordQuery(
  queryText: string | undefined,
  commonWords: CommonWords = NO_COMMON_WORDS,
): PreparedMemoryWordQuery {
  const words = queryText ? informativeWords(queryText, commonWords) : [];
  return { words, distinctWords: new Set(words), commonWords };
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
  return lexicalRelevanceOfPreparedQuery(prepareMemoryWordQuery(queryText, commonWords), record);
}

export function lexicalRelevanceOfPreparedQuery(
  { distinctWords: queryTokens, commonWords }: PreparedMemoryWordQuery,
  record: MemoryRecord,
): number {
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
 * memory's source parts. Ordinary word overlap counts the longer words around a short name.
 */
export function sharedInformativeWordCountInText(
  queryText: string | undefined,
  text: string,
  commonWords: CommonWords = NO_COMMON_WORDS,
): number {
  if (queryText === undefined || queryText === "") return 0;
  const recordWords = informativeWords(text, commonWords);
  if (recordWords.length === 0) return 0;
  return countSharedWords(informativeWords(queryText, commonWords), recordWords);
}

export function sharedInformativeWordCountOfPreparedQuery(
  { words, commonWords }: PreparedMemoryWordQuery,
  text: string,
): number {
  if (words.length === 0) return 0;
  return countSharedWords(words, informativeWords(text, commonWords));
}

function countSharedWords(words: readonly string[], recordWords: readonly string[]): number {
  return words.filter((word) => recordWords.some((recordWord) => sameMemoryWord(word, recordWord)))
    .length;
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

// Below this many messages the counts say nothing about a word, so a word alone is no evidence:
// lexical recall fails toward recalling nothing rather than toward an unrelated memory.
export const MIN_BACKGROUND_DOCUMENTS = 50;
// A word in more than one of every ten of the person's messages is how they write, not a topic:
// "the", "this", "ist" and "use" are, a tool or a project name is not. A document-frequency
// threshold over the person's own words, the same for every language (#4205 L5, #4841).
const BACKGROUND_COMMON_SHARE = 10;

/** What the person's own messages say about the words of a question. */
export type BackgroundWords =
  | { readonly kind: "none" }
  | { readonly kind: "too-small" }
  | { readonly kind: "read"; readonly isCommon: CommonWords };

/**
 * The words of `queryText` the person's messages state too often to name a topic. Only the
 * question's own words are read: a shared word is always one of them.
 */
export function backgroundWordsOf(
  queryText: string | undefined,
  background: MemoryWordBackground | undefined,
): BackgroundWords {
  if (background === undefined) return { kind: "none" };
  const { documentCount } = background;
  if (!Number.isSafeInteger(documentCount) || documentCount < MIN_BACKGROUND_DOCUMENTS) {
    return { kind: "too-small" };
  }
  const common = new Set<string>();
  for (const [word, written] of writtenWordsOf(queryText ?? "")) {
    if (word.length < MIN_INFORMATIVE_CHARS) continue;
    const stating = Math.max(...[...written].map((form) => background.documentsStating(form)));
    if (stating >= COMMON_WORD_MIN_COUNT && stating * BACKGROUND_COMMON_SHARE > documentCount) {
      common.add(word);
    }
  }
  return { kind: "read", isCommon: (word) => common.has(word) };
}

/** Whether `background` holds enough of the person's messages for a shared word to count. */
export function wordBackgroundState(background: MemoryWordBackground): "read" | "too-small" {
  return backgroundWordsOf(undefined, background).kind === "read" ? "read" : "too-small";
}

const WRITTEN_WORD_SEPARATOR = /[^\p{L}\p{N}]+/u;

// Each word of `text` the way retrieval compares it, with the forms the person wrote it in: case
// folded, accents kept, as a word index of their messages holds them ("für", not "fur").
function writtenWordsOf(text: string): ReadonlyMap<string, ReadonlySet<string>> {
  const words = new Map<string, Set<string>>();
  for (const piece of text.normalize("NFC").split(WRITTEN_WORD_SEPARATOR)) {
    if (piece === "") continue;
    const form = piece.toLocaleLowerCase("und");
    for (const word of tokenize(piece)) {
      const forms = words.get(word) ?? new Set<string>();
      forms.add(form);
      words.set(word, forms);
    }
  }
  return words;
}
