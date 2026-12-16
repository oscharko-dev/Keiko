// Lexical-relevance primitive. Deterministic Jaccard over (body + tags) tokens.
// No IDF, no document-frequency state — keeps the function pure and the score reproducible
// across runs without a corpus dependency. The brief explicitly permits "normalized token
// Jaccard or simple BM25-lite without IDF — keep deterministic"; Jaccard is the simplest
// fully-deterministic choice and the cheapest to reason about for explainability.

import {
  normalizeMemoryText,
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

// Whole, case-sensitive aliases supply the same matching key in the question and the fact.
// The context of each sentence can confirm a title-cased alias or identify any alias as a label.
const SHORT_CODING_TERMS: ReadonlySet<string> = new Set(
  "AI CD CI DB GC Go IO IP JS OS PR QA TS UI UX VM".split(" "),
);
const CODING_WORD = /[\p{L}\p{M}\p{N}_]+/gu;
const CODING_CONTEXT_BOUNDARY =
  /[.!?;](?=\s|$)|[\r\n]|(?<=\s)(?:when|while|if|wenn|während|sobald)(?=\s)/giu;
const LABEL_WORDS = tokenize(
  "button buttons caption captions icon icons indicator label labels option screen toggle toolbar " +
    "beschreibung beschriftung knopf schaltfläche schaltflächen symbol umschaltung werkzeugleiste",
);
const TECHNICAL_TOPIC_WORDS = new Set(
  tokenize(
    "compiler infrastructure language module modules programming runtime socket sockets " +
      "toolchain tooling laufzeit modul module programmiersprache",
  ),
);
const PROJECT_WORDS = new Set(
  tokenize("project repository workspace stack projekt vorhaben arbeitsbereich"),
);
const USE_WORDS = new Set(
  tokenize(
    "use uses used using nutze nutzt nutzen benutze benutzt benutzen verwende verwendet verwenden",
  ),
);
const DIRECT_REQUEST_WORDS = new Set([
  ...USE_WORDS,
  ...tokenize("about define describe explain inspect beschreibe definiere erkläre über"),
]);
const DEFINITION_PREFIXES: ReadonlySet<string> = new Set(["what is", "was ist"]);
const DIRECT_DETERMINERS: ReadonlySet<string> = new Set(["the", "das", "den", "die"]);
const INTERFACE_LINKS: ReadonlySet<string> = new Set(["on", "auf"]);
const INTERFACE_ACTIONS = new Set(
  tokenize(
    "click tap press klicke klickt klicken anklicken tippe tippt tippen antippen drücke drückt drücken",
  ),
);
const TOPIC_ROLES: ReadonlySet<string> = new Set(["as", "als"]);
const DESCRIPTION_LINKS: ReadonlySet<string> = new Set([
  ...TOPIC_ROLES,
  ..."is has supports uses ist hat nutzt".split(" "),
]);
const DESCRIPTION_MODIFIERS: ReadonlySet<string> = new Set(
  "a an the our its ein eine einen unser unsere widely used statically typed dedicated isolated main".split(
    " ",
  ),
);
const PROJECT_LINKS: ReadonlySet<string> = new Set("in within for im fur".split(" "));
const TECHNICAL_PHRASE_END_WORDS: ReadonlySet<string> = new Set([
  ...DESCRIPTION_LINKS,
  ...PROJECT_LINKS,
  ..."at from of on to with an bei mit nach von zu manage manages".split(" "),
]);
const PROJECT_DETERMINERS: ReadonlySet<string> = new Set(
  "this the our dieses dem diesem unser".split(" "),
);
const SHORT_TOPIC_QUOTES: ReadonlyMap<string, string> = new Map([
  ["`", "`"],
  ["'", "'"],
  ['"', '"'],
  ["“", "”"],
  ["„", "“"],
  ["‘", "’"],
]);

interface CodingQuotation {
  readonly start: number;
  readonly end: number;
  readonly content: string | undefined;
}

function codingQuotations(text: string): CodingQuotation[] {
  const quotations: CodingQuotation[] = [];
  let opening: { readonly start: number; readonly closing: string } | undefined;
  for (const match of text.matchAll(/['"“”„‘’`]/gu)) {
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
      (!/['’]/u.test(mark) || !/^[\p{L}\p{M}\p{N}_]/u.test(text.slice(start + 1, start + 3)))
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

interface CodingContext {
  readonly text: string;
  readonly offset: number;
  readonly quotations: readonly CodingQuotation[];
}

function* codingContexts(text: string): Iterable<CodingContext> {
  const quotations = codingQuotations(text);
  let offset = 0;
  let firstQuote = 0;
  let quoteIndex = 0;
  for (const boundary of text.matchAll(CODING_CONTEXT_BOUNDARY)) {
    let quote = quotations[quoteIndex];
    while (quote !== undefined && quote.end <= boundary.index) {
      quoteIndex += 1;
      quote = quotations[quoteIndex];
    }
    if (quote !== undefined && quote.start <= boundary.index) continue;
    yield {
      text: text.slice(offset, boundary.index),
      offset,
      quotations: quotations.slice(firstQuote, quoteIndex),
    };
    offset = boundary.index + boundary[0].length;
    firstQuote = quoteIndex;
  }
  yield { text: text.slice(offset), offset, quotations: quotations.slice(firstQuote) };
}

function hasVocabulary(vocabulary: ReadonlySet<string>, words: Iterable<string>): boolean {
  for (const word of words) {
    if (vocabulary.has(word)) return true;
  }
  return false;
}

type CodingWords = readonly RegExpExecArray[];

function codingWord(words: CodingWords, index: number): string {
  return normalizeMemoryText(words[index]?.[0] ?? "");
}

function matchesCodingWord(
  words: CodingWords,
  index: number,
  vocabulary: ReadonlySet<string>,
): boolean {
  return hasVocabulary(vocabulary, tokenize(words[index]?.[0] ?? ""));
}

interface CodingMention {
  readonly sentence: string;
  readonly words: CodingWords;
  readonly index: number;
  readonly next: number;
  readonly start: number;
  readonly end: number;
}

function endOfWord(word: RegExpExecArray): number {
  return word.index + word[0].length;
}

function hasHorizontalGap(sentence: string, start: number, end: number): boolean {
  return /^[\t\p{Zs}]+$/u.test(sentence.slice(start, end));
}

function areAdjacentWords(
  sentence: string,
  left: RegExpExecArray | undefined,
  right: RegExpExecArray | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    hasHorizontalGap(sentence, endOfWord(left), right.index)
  );
}

function precedingTopicCue(mention: CodingMention): number | undefined {
  const { sentence, words, index, start } = mention;
  const previous = words[index - 1];
  if (previous === undefined || !hasHorizontalGap(sentence, endOfWord(previous), start)) {
    return undefined;
  }
  if (!DIRECT_DETERMINERS.has(codingWord(words, index - 1))) return index - 1;
  return areAdjacentWords(sentence, words[index - 2], previous) ? index - 2 : undefined;
}

function isInterfaceOperand(mention: CodingMention, cueIndex: number): boolean {
  const { sentence, words } = mention;
  if (matchesCodingWord(words, cueIndex, INTERFACE_ACTIONS)) return true;
  return (
    INTERFACE_LINKS.has(codingWord(words, cueIndex)) &&
    areAdjacentWords(sentence, words[cueIndex - 1], words[cueIndex]) &&
    matchesCodingWord(words, cueIndex - 1, INTERFACE_ACTIONS)
  );
}

function hasDirectTopicRequest(mention: CodingMention, cueIndex: number | undefined): boolean {
  if (cueIndex === undefined) return false;
  const { sentence, words } = mention;
  if (matchesCodingWord(words, cueIndex, DIRECT_REQUEST_WORDS)) return true;
  const definition = codingWord(words, cueIndex - 1) + " " + codingWord(words, cueIndex);
  return (
    DEFINITION_PREFIXES.has(definition) &&
    areAdjacentWords(sentence, words[cueIndex - 1], words[cueIndex])
  );
}

function adjacentProjectNoun(mention: CodingMention): number | undefined {
  const { sentence, words, next, end } = mention;
  const linker = words[next];
  if (linker === undefined || !PROJECT_LINKS.has(codingWord(words, next))) return undefined;
  if (!/^,?[\t\p{Zs}]+$/u.test(sentence.slice(end, linker.index))) return undefined;
  const first = next + 1;
  if (!areAdjacentWords(sentence, linker, words[first])) return undefined;
  const noun = PROJECT_DETERMINERS.has(codingWord(words, first)) ? first + 1 : first;
  if (noun !== first && !areAdjacentWords(sentence, words[first], words[noun])) return undefined;
  return matchesCodingWord(words, noun, PROJECT_WORDS) ? noun : undefined;
}

function hasProjectUse(
  mention: CodingMention,
  direct: boolean,
  project: number | undefined,
): boolean {
  const { sentence, words, index, start } = mention;
  if (project !== undefined) {
    // The local use verb can precede the alias or follow its project phrase.
    return (
      direct ||
      (matchesCodingWord(words, project + 1, USE_WORDS) &&
        areAdjacentWords(sentence, words[project], words[project + 1]))
    );
  }
  const cue = words[index - 1];
  return (
    cue !== undefined &&
    hasHorizontalGap(sentence, endOfWord(cue), start) &&
    hasVocabulary(USE_WORDS, tokenize(cue[0])) &&
    matchesCodingWord(words, index - 2, PROJECT_WORDS) &&
    areAdjacentWords(sentence, words[index - 2], cue)
  );
}

function skipDescriptionModifiers(sentence: string, words: CodingWords, start: number): number {
  let index = start;
  while (
    DESCRIPTION_MODIFIERS.has(codingWord(words, index)) &&
    areAdjacentWords(sentence, words[index], words[index + 1])
  ) {
    index += 1;
  }
  return index;
}

function hasProjectPossessive(
  sentence: string,
  word: RegExpExecArray,
  suffix: RegExpExecArray,
): boolean {
  return (
    hasVocabulary(PROJECT_WORDS, tokenize(word[0])) &&
    suffix[0] === "s" &&
    /^['’]$/u.test(sentence.slice(endOfWord(word), suffix.index))
  );
}

function hasCompleteTechnicalPhrase(sentence: string, words: CodingWords, head: number): boolean {
  let index = head;
  let word = words[index];
  while (word !== undefined && matchesCodingWord(words, index, TECHNICAL_TOPIC_WORDS)) {
    const next = words[index + 1];
    if (next === undefined) return true;
    const gap = sentence.slice(endOfWord(word), next.index);
    if (/^[\t\p{Zs}]*[,:][\t\p{Zs}]*$/u.test(gap)) return true;
    const spaced = hasHorizontalGap(sentence, endOfWord(word), next.index);
    if (spaced && TECHNICAL_PHRASE_END_WORDS.has(codingWord(words, index + 1))) return true;
    if (!spaced && !/^[-‐‑]$/u.test(gap)) return false;
    index += 1;
    word = next;
  }
  return false;
}

function hasTechnicalTopic(mention: CodingMention, direct: boolean): boolean {
  const { sentence, words, next, end } = mention;
  const word = words[next];
  if (word === undefined) return false;
  const gap = direct ? /^(?:[\t\p{Zs}]*[,—–])?[\t\p{Zs}]+$/u : /^[\t\p{Zs}]+$/u;
  if (!gap.test(sentence.slice(end, word.index))) return false;
  const description =
    DESCRIPTION_LINKS.has(codingWord(words, next)) &&
    areAdjacentWords(sentence, word, words[next + 1])
      ? next + 1
      : next;
  let head = skipDescriptionModifiers(sentence, words, description);
  const modifier = words[head];
  const suffix = words[head + 1];
  if (
    modifier !== undefined &&
    suffix !== undefined &&
    hasProjectPossessive(sentence, modifier, suffix) &&
    areAdjacentWords(sentence, suffix, words[head + 2])
  ) {
    head = skipDescriptionModifiers(sentence, words, head + 2);
  }
  // An ordinary continuation can make an apparent technical noun a modifier of another topic.
  return hasCompleteTechnicalPhrase(sentence, words, head);
}

function attachedRoleDescription(
  mention: CodingMention,
  project: number | undefined,
): CodingMention | undefined {
  const { sentence, words } = mention;
  const projectWord = project === undefined ? undefined : words[project];
  let next = project === undefined ? mention.next : project + 1;
  let end = projectWord === undefined ? mention.end : endOfWord(projectWord);
  const cue = words[next];
  if (
    cue !== undefined &&
    matchesCodingWord(words, next, USE_WORDS) &&
    hasHorizontalGap(sentence, end, cue.index)
  ) {
    next += 1;
    end = endOfWord(cue);
  }
  const role = words[next];
  if (role === undefined || !TOPIC_ROLES.has(codingWord(words, next))) return undefined;
  if (!/^(?:[\t\p{Zs}]+|[\t\p{Zs}]*,[\t\p{Zs}]+)$/u.test(sentence.slice(end, role.index)))
    return undefined;
  return { ...mention, next, end };
}

function hasExplicitShortTopic(
  mention: CodingMention,
  spelling: string,
  quote: CodingQuotation | undefined,
  direct: boolean,
  project: number | undefined,
  hasTechnicalRole: boolean,
): boolean {
  const abbreviation = spelling === spelling.toUpperCase();
  if (quote !== undefined) {
    if (quote.content === undefined) return false;
    if (quote.content !== spelling) {
      // A longer quoted acronym needs its own project-scoped request outside the quote.
      return abbreviation && direct && project !== undefined;
    }
  }
  return (
    hasTechnicalRole ||
    (direct && mention.sentence.slice(mention.end).trim() === "") ||
    hasProjectUse(mention, direct, project) ||
    hasTechnicalTopic(mention, direct)
  );
}

function codingMention(
  sentence: string,
  words: CodingWords,
  word: RegExpExecArray,
  index: number,
  quote: CodingQuotation | undefined,
): CodingMention | undefined {
  const start = quote === undefined ? word.index : quote.start;
  const end = quote === undefined ? endOfWord(word) : quote.end;
  // A quoted phrase can supply its leading alias, so its span is traversed at most once.
  const previous = words[index - 1];
  if (previous !== undefined && previous.index >= start) return undefined;
  let next = index + 1;
  while ((words[next]?.index ?? end) < end) next += 1;
  return { sentence, words, index, next, start, end };
}

function isTechnicalAlias(
  mention: CodingMention,
  spelling: string,
  quote: CodingQuotation | undefined,
  hasInterfaceAction: boolean,
): boolean {
  const cue = precedingTopicCue(mention);
  if (cue !== undefined && isInterfaceOperand(mention, cue)) return false;
  const project = adjacentProjectNoun(mention);
  const role = attachedRoleDescription(mention, project);
  if (role !== undefined && !hasTechnicalTopic(role, true)) return false;
  if (!hasInterfaceAction && quote === undefined && spelling === spelling.toUpperCase())
    return true;
  return hasExplicitShortTopic(
    mention,
    spelling,
    quote,
    hasDirectTopicRequest(mention, cue),
    project,
    role !== undefined,
  );
}

function collectSentenceTopics(
  terms: Set<string>,
  context: CodingContext,
  words: CodingWords,
  hasInterfaceAction: boolean,
): void {
  const { text: sentence, offset } = context;
  const quotations = context.quotations
    .map(({ start, end, content }) => ({ start: start - offset, end: end - offset, content }))
    .reverse();
  let quote = quotations.pop();
  for (const [index, word] of words.entries()) {
    const [spelling] = word;
    if (!SHORT_CODING_TERMS.has(spelling)) continue;
    while (quote !== undefined && word.index >= quote.end) quote = quotations.pop();
    const quotation = quote !== undefined && word.index >= quote.start ? quote : undefined;
    const mention = codingMention(sentence, words, word, index, quotation);
    if (mention !== undefined && isTechnicalAlias(mention, spelling, quotation, hasInterfaceAction))
      terms.add(spelling);
  }
}

function shortCodingTerms(text: string): ReadonlySet<string> {
  const terms = new Set<string>();
  for (const context of codingContexts(text)) {
    const words = [...context.text.matchAll(CODING_WORD)];
    if (!words.some(([word]) => SHORT_CODING_TERMS.has(word))) continue;
    const vocabulary = new Set(tokenize(context.text));
    // Naming a UI control supplies no short technical overlap, even in upper case. A separate
    // statement or condition can still supply an independent topical use of the same term.
    if (!hasVocabulary(vocabulary, LABEL_WORDS)) {
      // In an interface action, even a bare abbreviation needs its own topic evidence.
      collectSentenceTopics(terms, context, words, hasVocabulary(vocabulary, INTERFACE_ACTIONS));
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
