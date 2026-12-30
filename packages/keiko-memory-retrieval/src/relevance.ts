// Lexical-relevance primitive. Deterministic Jaccard over the informative words of (body + tags).
// Document frequency comes only from the caller: `commonWords`, read from the memories weighed
// together, and for Chat and Coding recall the counts of the person's own messages (`backgroundWordsOf`), so
// the score stays pure and reproducible for the same inputs (#4205 L5, #4841): no list of any
// language decides which words carry no topic.

import {
  memoryWordSegments,
  memoryWordsText,
  wholeMemoryWords,
  personMemoryTags,
  sameMemoryWord,
  tokenizeMemoryText,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";

import type { MemoryRetrievalRequest, MemoryWordBackground } from "./types.js";

export const tokenize = tokenizeMemoryText;

// Two ideographs or Thai letters can form a complete topic. Keep the usual floor
// for abbreviations and the common-word filter for every script.
const SHORT_TOPIC = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]{2}$/u;

function canNameTopic(word: string): boolean {
  return word.length >= 3 || SHORT_TOPIC.test(word);
}

export type CommonWords = (word: string) => boolean;

const NO_COMMON_WORDS: CommonWords = () => false;

function informativeWords(text: string, commonWords: CommonWords): readonly string[] {
  return tokenize(text).filter((word) => canNameTopic(word) && !commonWords(word));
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
 * weighed together mostly state (`commonWords`) or a word below its length floor names no topic, so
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

/** Counts informative words in the statement and evidence, including earlier values for Coding. */
export function sharedInformativeWordCountInText(
  queryText: string | undefined,
  text: string,
  commonWords: CommonWords = NO_COMMON_WORDS,
  corroborates?: (word: string) => boolean,
): number {
  if (queryText === undefined || queryText === "") return 0;
  const recordWords = informativeWords(text, commonWords);
  const words = informativeWords(queryText, commonWords).filter((word) =>
    recordWords.some((candidate) => sameMemoryWord(word, candidate)),
  );
  if (corroborates === undefined) return words.length;
  const anchor = words.find(corroborates);
  return anchor === undefined ? 0 : independentMatches([anchor, ...words], recordWords);
}

// Two query inflections can point at one stored root even when the forms do not
// match one another. Keep independent matches on both sides, starting with the anchor.
function independentMatches(words: readonly string[], candidates: readonly string[]): number {
  const queries: string[] = [];
  const matched: string[] = [];
  for (const word of words) {
    if (queries.some((seen) => sameMemoryWord(word, seen))) continue;
    const match = candidates.find((candidate) => sameMemoryWord(word, candidate));
    if (match === undefined || matched.some((seen) => sameMemoryWord(match, seen))) continue;
    queries.push(word);
    matched.push(match);
  }
  return matched.length;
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
      if (!canNameTopic(word)) continue;
      documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
    }
  }
  const limit = Math.max(COMMON_WORD_MIN_COUNT, Math.floor(texts.length / 2) + 1);
  const statedBy = (word: string): number => documentFrequency.get(word) ?? 0;
  return { isCommon: (word) => statedBy(word) >= limit, statedBy };
}

// Below this many messages the counts cannot establish a topic on a single word (#4841).
export const MIN_BACKGROUND_DOCUMENTS = 50;
// A word in more than one of every ten of the person's messages is how they write, not a topic:
// "the", "this", "ist" and "use" are, a tool or a project name is not. A document-frequency
// threshold over the person's own words, the same for every language (#4205 L5, #4841).
const BACKGROUND_COMMON_SHARE = 10;
// Two observations fit the one-in-ten rule for the first time at this sample size.
const MIN_CORROBORATING_MESSAGES = 2 * BACKGROUND_COMMON_SHARE;

/** What the person's own messages say about the words of a question. */
export type BackgroundWords =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "initial" }
  | {
      readonly kind: "too-small";
      readonly isCommon: CommonWords;
      readonly corroborates: (word: string) => boolean;
    }
  | { readonly kind: "read"; readonly isCommon: CommonWords };

/**
 * The words of `queryText` the person's messages state too often to name a topic. Only the
 * question's own words are read: a shared word is always one of them.
 */
export function backgroundWordsOf(
  queryText: string | undefined,
  background: MemoryWordBackground | undefined,
  profile?: MemoryRetrievalRequest["strictRelevanceProfile"],
): BackgroundWords {
  if (background === undefined) return { kind: "none" };
  const { documentCount } = background;
  if (!Number.isSafeInteger(documentCount) || documentCount < 0) return { kind: "invalid" };
  const small = documentCount < MIN_BACKGROUND_DOCUMENTS;
  if (small && profile !== "chat") {
    return { kind: "too-small", isCommon: NO_COMMON_WORDS, corroborates: () => false };
  }
  const evidence = queryWordEvidence(queryText ?? "", background);
  if (evidence === undefined) return { kind: "invalid" };
  // At first the vault pool is the only frequency filter Chat had in 1.15.0.
  if (documentCount < MIN_CORROBORATING_MESSAGES) return { kind: "initial" };
  return { kind: small ? "too-small" : "read", ...evidence };
}

// An absent word says nothing about a small sample. An indexed occurrence can corroborate
// a query only inside the same document-frequency bound used for an established history.
function queryWordEvidence(
  queryText: string,
  background: MemoryWordBackground,
): { isCommon: CommonWords; corroborates: (word: string) => boolean } | undefined {
  const { documentCount } = background;
  const common = new Set<string>();
  const observed = new Set<string>();
  for (const [word, written] of writtenWordsOf(queryText)) {
    if (!canNameTopic(word)) continue;
    const counts = [...written].map((form) => background.documentsStating(form));
    if (counts.some((n) => !Number.isSafeInteger(n) || n < 0 || n > documentCount))
      return undefined;
    const stating = Math.max(...counts);
    const frequent = stating * BACKGROUND_COMMON_SHARE > documentCount;
    if (frequent && stating >= COMMON_WORD_MIN_COUNT) common.add(word);
    // The current message may already be indexed. One observation can be the query itself.
    if (!frequent && stating > 1) observed.add(word);
  }
  return { isCommon: (word) => common.has(word), corroborates: (word) => observed.has(word) };
}

/** Whether `background` holds enough of the person's messages for a shared word to count. */
export function wordBackgroundState(background: MemoryWordBackground): "read" | "too-small" {
  return backgroundWordsOf(undefined, background).kind === "read" ? "read" : "too-small";
}

// A combining mark belongs to its word: without it, a Devanagari or Thai word falls into pieces that
// no memory word equals, and how often the person writes it would never be read (#4842).
const WRITTEN_WORD_SEPARATOR = /[^\p{L}\p{N}\p{M}]+/u;

// Each word of `text` the way retrieval compares it, with the forms the person wrote it in: case
// folded, accents kept, as a word index of their messages holds them ("für", not "fur").
function writtenWordsOf(text: string): ReadonlyMap<string, ReadonlySet<string>> {
  const words = new Map<string, Set<string>>();
  for (const piece of text.normalize("NFC").split(WRITTEN_WORD_SEPARATOR)) {
    if (piece === "") continue;
    for (const segment of [piece, ...memoryWordSegments(piece)]) {
      const form = segment.toLocaleLowerCase("und");
      for (const word of wholeMemoryWords(segment)) {
        const forms = words.get(word) ?? new Set<string>();
        forms.add(form);
        words.set(word, forms);
      }
    }
  }
  return words;
}
