export const LEXICAL_ANALYZER_KEY = "keiko-multilingual-bm25-analyzer-v2" as const;

export interface LexicalQueryTermGroup {
  readonly terms: readonly string[];
}

export interface LexicalAnalysis {
  readonly tokens: readonly string[];
  readonly indexTerms: readonly string[];
  readonly exactTerms: readonly string[];
}

const TOKEN_PATTERN = /[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}_./:#-]*[\p{L}\p{N}])?/gu;
const CJK_OR_KANA_OR_HANGUL_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_PATTERN = /\p{Script=Latin}/u;
const LETTER_PATTERN = /\p{L}/u;
const DIGIT_PATTERN = /\p{N}/u;
const EXACT_SYMBOL_PATTERN = /[._:/#-]/u;
const CAMEL_CASE_PATTERN = /[a-z][A-Z]/u;

const SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
  "a",
  "aber",
  "about",
  "als",
  "am",
  "an",
  "and",
  "are",
  "as",
  "auf",
  "aus",
  "bei",
  "by",
  "das",
  "dem",
  "den",
  "der",
  "des",
  "die",
  "ein",
  "eine",
  "einen",
  "einer",
  "eines",
  "for",
  "from",
  "fuer",
  "für",
  "how",
  "im",
  "in",
  "into",
  "is",
  "ist",
  "mit",
  "of",
  "on",
  "oder",
  "sagen",
  "steht",
  "the",
  "to",
  "und",
  "vom",
  "von",
  "was",
  "what",
  "wie",
  "zu",
  "zum",
  "zur",
]);

function unique(values: Iterable<string>): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function normaliseLexicalTerm(value: string): string {
  return value.normalize("NFC").toLocaleLowerCase("und");
}

function rawTokens(value: string): readonly string[] {
  return [...value.matchAll(TOKEN_PATTERN)].map((match) => normaliseLexicalTerm(match[0]));
}

function isIdentifierLike(token: string): boolean {
  return EXACT_SYMBOL_PATTERN.test(token) || CAMEL_CASE_PATTERN.test(token);
}

function isSearchStopword(token: string): boolean {
  return SEARCH_STOPWORDS.has(token);
}

function keepSearchToken(token: string): boolean {
  if (token.length === 0 || isSearchStopword(token)) return false;
  if (CJK_OR_KANA_OR_HANGUL_PATTERN.test(token)) return true;
  return token.length >= 2;
}

// An unsegmented CJK/Kana/Hangul run has no whitespace to bound `TOKEN_PATTERN` matches, so a
// pasted document (or a hostile query) can hand this a single token thousands of characters
// long. Without a cap, every character and every adjacent pair becomes its own alternative
// inside one lexical term group, and `ftsGroupQuery` OR-joins the whole group into one FTS5
// MATCH string — unbounded CPU/memory for a single query. Capping the characters considered
// for n-gram expansion bounds the group to a small, fixed ceiling regardless of input length.
const MULTILINGUAL_SUBTOKEN_EXPANSION_CHAR_LIMIT = 64;

function multilingualSubtokens(token: string): readonly string[] {
  if (!CJK_OR_KANA_OR_HANGUL_PATTERN.test(token)) return [token];
  const chars = Array.from(token).slice(0, MULTILINGUAL_SUBTOKEN_EXPANSION_CHAR_LIMIT);
  const out = new Set<string>([token, ...chars]);
  for (let i = 0; i < chars.length - 1; i += 1) {
    out.add(`${chars[i] ?? ""}${chars[i + 1] ?? ""}`);
  }
  return [...out].filter((term) => term.length > 0);
}

function germanSpellingVariants(token: string): readonly string[] {
  const out = new Set<string>([token]);
  const umlautToAscii = token
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss");
  out.add(umlautToAscii);
  const asciiToUmlaut = token.replaceAll("ae", "ä").replaceAll("oe", "ö").replaceAll("ue", "ü");
  out.add(asciiToUmlaut);
  if (token.includes("ss")) out.add(token.replaceAll("ss", "ß"));
  return [...out].filter((term) => term.length > 0);
}

function deUmlautStemVariant(token: string): string {
  return token
    .replaceAll("äu", "au")
    .replaceAll("ä", "a")
    .replaceAll("ö", "o")
    .replaceAll("ü", "u");
}

function addSuffixStem(out: Set<string>, token: string, suffix: string, replacement = ""): void {
  if (!token.endsWith(suffix)) return;
  const stem = `${token.slice(0, -suffix.length)}${replacement}`;
  if (stem.length >= 4) out.add(stem);
}

function germanStemCandidates(token: string): readonly string[] {
  if (!LATIN_PATTERN.test(token) || isIdentifierLike(token) || DIGIT_PATTERN.test(token)) {
    return [token];
  }
  const out = new Set<string>([token]);
  addSuffixStem(out, token, "ungen", "ung");
  addSuffixStem(out, token, "innen", "in");
  addSuffixStem(out, token, "heiten", "heit");
  addSuffixStem(out, token, "keiten", "keit");
  addSuffixStem(out, token, "chen");
  addSuffixStem(out, token, "lein");
  addSuffixStem(out, token, "ern");
  addSuffixStem(out, token, "en");
  addSuffixStem(out, token, "n");
  addSuffixStem(out, token, "er");
  addSuffixStem(out, token, "em");
  addSuffixStem(out, token, "es");
  addSuffixStem(out, token, "e");
  addSuffixStem(out, token, "s");
  const stems = [...out];
  for (const candidate of stems) {
    if (candidate === token) continue;
    const deUmlauted = deUmlautStemVariant(candidate);
    if (deUmlauted !== candidate && deUmlauted.length >= 4) out.add(deUmlauted);
  }
  return [...out];
}

function tokenIndexTerms(token: string, mode: "index" | "query"): readonly string[] {
  const surfaces = mode === "query" ? germanSpellingVariants(token) : [token];
  const terms = new Set<string>();
  for (const surface of surfaces) {
    for (const subtoken of multilingualSubtokens(surface)) {
      if (!keepSearchToken(subtoken)) continue;
      terms.add(subtoken);
      for (const stem of germanStemCandidates(subtoken)) {
        if (keepSearchToken(stem)) terms.add(stem);
      }
    }
  }
  return [...terms];
}

function indexTermsForText(value: string): readonly string[] {
  return unique(rawTokens(value).flatMap((token) => tokenIndexTerms(token, "index")));
}

export function lexicalTextTokens(value: string): readonly string[] {
  return unique(rawTokens(value).filter(keepSearchToken));
}

function isLetterOrNumber(codePoint: string): boolean {
  return LETTER_PATTERN.test(codePoint) || DIGIT_PATTERN.test(codePoint);
}

// Strips leading/trailing non-letter/non-number code points without a regex scan: the previous
// `/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu` alternation re-tried its `$`-anchored branch's greedy
// run-then-backtrack at every position a global search visited, which is quadratic for a long
// punctuation run that sits in the middle of an unbroken token (no true trailing match, so every
// position inside the run pays for a full backtrack before giving up). Scanning inward from both
// ends with a single-code-point class test keeps identical trim semantics in linear time.
function trimExactCandidate(value: string): string {
  const codePoints = Array.from(value.normalize("NFC"));
  let start = 0;
  while (start < codePoints.length && !isLetterOrNumber(codePoints[start] ?? "")) {
    start += 1;
  }
  let end = codePoints.length;
  while (end > start && !isLetterOrNumber(codePoints[end - 1] ?? "")) {
    end -= 1;
  }
  return codePoints.slice(start, end).join("");
}

export function isExactTerm(value: string): boolean {
  if (value.length < 2) return false;
  if (DIGIT_PATTERN.test(value)) return true;
  if (EXACT_SYMBOL_PATTERN.test(value)) return true;
  if (CAMEL_CASE_PATTERN.test(value)) return true;
  return (
    value.length >= 3 && value === value.toLocaleUpperCase("und") && LETTER_PATTERN.test(value)
  );
}

export function lexicalExactTerms(value: string): readonly string[] {
  const terms: string[] = [];
  for (const raw of value.split(/\s+/u)) {
    const candidate = trimExactCandidate(raw);
    if (!isExactTerm(candidate)) continue;
    terms.push(normaliseLexicalTerm(candidate));
  }
  return unique(terms);
}

export function analyzeLexicalText(value: string): LexicalAnalysis {
  const tokens = lexicalTextTokens(value);
  const indexTerms = indexTermsForText(value);
  const exactTerms = lexicalExactTerms(value);
  return { tokens, indexTerms, exactTerms };
}

export function lexicalQueryTermGroups(terms: readonly string[]): readonly LexicalQueryTermGroup[] {
  const groups: LexicalQueryTermGroup[] = [];
  const seen = new Set<string>();
  for (const term of terms) {
    const normalized = normaliseLexicalTerm(term);
    const alternatives = unique(tokenIndexTerms(normalized, "query"));
    if (alternatives.length === 0) continue;
    const key = alternatives.join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push({ terms: alternatives });
  }
  return groups;
}

// The keyword index also stores the passage's own text, which its `unicode61` tokenizer splits at
// every character that is neither a letter nor a digit, folds to lower case and keeps diacritics.
// `rollout.config` is one index term but two tokens there, and keyword search matches both.
const FTS_SEPARATOR = /[^\p{L}\p{N}]+/u;

/** Whether the keyword index can hold the term at all: `===` has no letter or digit to index. */
export function hasFtsToken(term: string): boolean {
  return /[\p{L}\p{N}]/u.test(term);
}

/** The term as one keyword-index phrase: its tokens in this order, next to each other. */
export function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

// Two terms keyword search treats as one also count as one here. The `unicode61` tokenizer folds
// case one code point at a time and so writes these letter forms as the letter they stand for, where
// JavaScript's lower-casing keeps them apart: `ΜΑΙΟΣ` becomes `μαιος`, and the micro sign of `µm`
// stays another letter than the Greek mu of `μm`. A test compares every letter with the index.
const LETTER_FORMS = /[µſςϐϑϕϖϰϱϵẛ]/gu;

function ftsCaseFold(term: string): string {
  return term.replace(LETTER_FORMS, (letter) => letter.toUpperCase().toLowerCase());
}

function ftsTokens(text: string): readonly string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .split(FTS_SEPARATOR)
    .filter((token) => token.length > 0);
}

// The share of a query's term groups that a passage contains, in [0, 1] (#4798). A group counts
// when any of its alternatives is one of the passage's own index terms or one of the tokens the
// keyword index makes of the passage's text, the same terms keyword search matched. With weights
// (see `LexicalCoverageWeights`), a passage covers the largest of three shares: its share of the
// groups, its weighted share of the question, and how close the groups it holds come to singling
// out one passage of the scope. A query without term groups gives 1.
//
// The third share is what keeps a specific reference from being outvoted by a long question
// (#4831 measurement): a passage whose held terms are together as rare as a term only one passage
// of the scope holds is identified by them, so its keyword evidence is complete however many other
// words the question has. An indexed scope bounds the sum of the individual weights
// by the observed rarity of their intersection. Words that always occur together give the same
// identifying evidence as one of them. A single identifier needs no further count.
// That share is scaled by how much of the question the scope's words can express at all: what the
// question says in words no passage holds no passage explains, so a lone word shared with a
// question phrased unlike the pod stays a small part of it.
export interface LexicalCoverageWeights {
  /** Each term group's weight, in the order of the groups; see `lexicalGroupWeight`. */
  readonly groups: readonly number[];
  /** The weight of a term only one passage of the scope holds: `lexicalGroupWeight(1, rows)`. */
  readonly identifying: number;
  /** Scope frequency of a combination, including all admitted pods and filters. */
  readonly jointWeight?: (matched: readonly LexicalQueryTermGroup[]) => number | undefined;
  /** The summed weight of the groups no passage of the scope holds. */
  readonly absent: number;
}

/**
 * How a passage's text matches the question's term groups. `coverage` is the share that ranks the
 * passage (see `lexicalGroupCoverage`); it saturates at 1 once the passage holds an identifying
 * amount of the question. `heldShare` is the plain share of the question's weight the passage
 * holds, which never saturates: it orders passages of equal coverage by how much of the question
 * each holds (#4882), so a tie is never settled by where a passage happens to be stored.
 */
export interface LexicalGroupMatch {
  readonly coverage: number;
  readonly heldShare: number;
  /** The plain share of the groups the passage holds, before any weight. */
  readonly share: number;
}

// The start of a term, spelled so that a word and every index term made from it start alike: a stem
// is the front of its word, at least four letters long, with or without its umlauts.
const TERM_START_LENGTH = 3;

function termStart(foldedTerm: string): string {
  return deUmlautStemVariant(foldedTerm).slice(0, TERM_START_LENGTH);
}

interface WantedTerms {
  readonly terms: ReadonlySet<string>;
  readonly starts: ReadonlySet<string>;
}

// A search measures every candidate passage against the same groups.
const WANTED_TERMS = new WeakMap<readonly LexicalQueryTermGroup[], WantedTerms>();

function wantedTerms(groups: readonly LexicalQueryTermGroup[]): WantedTerms {
  const known = WANTED_TERMS.get(groups);
  if (known !== undefined) return known;
  const terms = new Set(groups.flatMap((group) => group.terms.map(ftsCaseFold)));
  const wanted = { terms, starts: new Set([...terms].map(termStart)) };
  WANTED_TERMS.set(groups, wanted);
  return wanted;
}

// The wanted terms a passage holds: its index terms and the tokens the keyword index makes of its
// text. Making every index term of a long passage costs far more than the search itself, so only a
// word that starts like a wanted term is taken apart; an unsegmented CJK run always is.
function heldWantedTerms(
  text: string,
  groups: readonly LexicalQueryTermGroup[],
): ReadonlySet<string> {
  const { terms, starts } = wantedTerms(groups);
  const held = new Set<string>();
  const hold = (term: string): void => {
    const folded = ftsCaseFold(term);
    if (terms.has(folded)) held.add(folded);
  };
  ftsTokens(text).forEach(hold);
  for (const token of new Set(rawTokens(text))) {
    if (held.size === terms.size) break;
    if (!starts.has(termStart(ftsCaseFold(token))) && !CJK_OR_KANA_OR_HANGUL_PATTERN.test(token)) {
      continue;
    }
    tokenIndexTerms(token, "index").forEach(hold);
  }
  return held;
}

/**
 * `verified` names the groups, by position, that another reader already found in the passage: an
 * exact term checked on word boundaries is held whatever tokens the passage's text splits into.
 */
export function lexicalGroupMatch(
  text: string,
  groups: readonly LexicalQueryTermGroup[],
  weights?: LexicalCoverageWeights,
  verified: ReadonlySet<number> = new Set(),
): LexicalGroupMatch {
  if (groups.length === 0) return { coverage: 1, heldShare: 1, share: 1 };
  const held = heldWantedTerms(text, groups);
  const matchedGroups: LexicalQueryTermGroup[] = [];
  let matchedWeight = 0;
  let strongest = 0;
  let totalWeight = 0;
  groups.forEach((group, index) => {
    const weight = weights?.groups[index] ?? 1;
    totalWeight += weight;
    if (!verified.has(index) && !group.terms.some((term) => held.has(ftsCaseFold(term)))) return;
    matchedGroups.push(group);
    matchedWeight += weight;
    strongest = Math.max(strongest, weight);
  });
  const share = matchedGroups.length / groups.length;
  if (weights === undefined || totalWeight <= 0)
    return { coverage: share, heldShare: share, share };
  const heldShare = matchedWeight / totalWeight;
  const expressible = Math.max(0, 1 - weights.absent / totalWeight);
  if (share === 1) return { coverage: 1, heldShare, share };
  const evidence =
    strongest >= weights.identifying
      ? strongest
      : (identifyingWeight(matchedGroups, matchedWeight, weights) ?? strongest);
  const identified =
    weights.identifying > 0 ? Math.min(1, evidence / weights.identifying) * expressible : 0;
  return { coverage: Math.max(share, heldShare, identified), heldShare, share };
}

function identifyingWeight(
  matched: readonly LexicalQueryTermGroup[],
  sum: number,
  weights: LexicalCoverageWeights,
): number | undefined {
  if (matched.length < 2 || !weights.jointWeight) return sum;
  const joint = weights.jointWeight(matched);
  // When the search exhausted its intersection reads, only the strongest word is proven.
  return joint === undefined ? undefined : Math.min(sum, joint);
}

export function lexicalGroupCoverage(
  text: string,
  groups: readonly LexicalQueryTermGroup[],
  weights?: LexicalCoverageWeights,
): number {
  return lexicalGroupMatch(text, groups, weights).coverage;
}

/**
 * How much one term group says about a passage in a scope of `rowCount` passages, `matchCount` of
 * which hold it: the BM25 inverse document frequency. A word every passage shares weighs almost
 * nothing, an identifier only one passage holds weighs most. A word no passage holds weighs like
 * one only a single passage holds: every passage still misses it, so it stays in the question's
 * whole, but it never outweighs a specific term a passage does hold.
 */
export function lexicalGroupWeight(
  matchCount: number,
  rowCount: number,
  activity?: { excessiveGroupCounts: number },
): number {
  if (matchCount > rowCount && activity !== undefined) activity.excessiveGroupCounts += 1;
  const rows = Math.max(1, rowCount);
  const held = Math.min(Math.max(1, matchCount), rows);
  return Math.log(1 + (rows - held + 0.5) / (held + 0.5));
}

export function lexicalQueryTerms(terms: readonly string[]): readonly string[] {
  return unique(lexicalQueryTermGroups(terms).flatMap((group) => group.terms));
}

export function lexicalStemVariants(value: string): readonly string[] {
  const variants = new Set<string>();
  for (const token of rawTokens(value)) {
    for (const term of tokenIndexTerms(token, "index")) {
      if (term !== token) variants.add(term);
    }
  }
  return [...variants];
}

export function lexicalIndexedText(value: string): string {
  const analyzed = analyzeLexicalText(value);
  return unique([value, ...analyzed.indexTerms]).join("\n");
}

export function lexicalExactText(value: string): string {
  const exactTerms = lexicalExactTerms(value);
  return exactTerms.length === 0 ? value : unique([value, ...exactTerms]).join("\n");
}
