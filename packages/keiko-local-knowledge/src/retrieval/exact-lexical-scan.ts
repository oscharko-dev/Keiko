// Finds the passages that hold a question's exact terms: identifiers, versions, acronyms and quoted
// phrases, which must match on word boundaries and not as a part of a longer word.
//
// The keyword index names the passages that can hold a term and scores them against the whole
// question, so a bounded read keeps the passages that say most about the question. It never keeps
// "the first ones stored": before, a term that more passages hold than the read is bounded to lost
// every passage of the documents whose names sort last, before anything was ranked (#4830).

import { UNPUBLISHED_LEXICAL_DOCUMENTS_SQL } from "../capsule-answerability.js";
import type { KnowledgeStore } from "../store.js";

import { ftsPhrase, hasFtsToken, normaliseLexicalTerm } from "./lexical-normalization.js";
import {
  chunkFilterClause,
  chunkParams,
  podScopesClause,
  podScopesParams,
  type PodScope,
} from "./scope-sql.js";

/** A passage verified to hold at least one exact term, with the terms it holds. */
export interface ExactTermHolder {
  readonly chunkId: string;
  readonly capsuleId: string;
  readonly exactText: string;
  readonly terms: readonly string[];
}

export interface ExactTermRead {
  readonly holders: readonly ExactTermHolder[];
  /** How many of the reads ended at their bound, so further holders may exist. */
  readonly readsAtBound: number;
}

export interface ExactScanScope {
  readonly store: KnowledgeStore;
  readonly pods: readonly PodScope[];
  readonly chunkFilter: readonly string[] | undefined;
}

interface ExactRow {
  readonly chunk_id: string;
  readonly capsule_id: string;
  readonly exact_text: string;
}

/** The most passages one read verifies, for the whole searched scope. Exported for tests. */
export const MAX_SCAN_ROWS = 500;

/**
 * An exact term that at most this many passages hold names them, as an identifier does ("Where
 * is Q1FY24 mentioned?"). Terms more passages hold, such as a source name ("TechCrunch") or a date
 * ("October 6th"), describe the question but identify no passage (#4882).
 */
export const RARE_EXACT_TERM_MAX_PASSAGES = 3;

function isAlphanumeric(value: string | undefined): boolean {
  return value !== undefined && /^[\p{L}\p{N}]$/u.test(value);
}

function isExactContinuation(value: string, index: number, neighborIndex: number): boolean {
  const char = value[index];
  if (char === undefined) return false;
  if (/^[\p{L}\p{N}_]$/u.test(char)) return true;
  if (char === "." || char === "-" || char === "/" || char === "#" || char === ":") {
    return isAlphanumeric(value[neighborIndex]);
  }
  return false;
}

function hasExactBoundaries(value: string, start: number, term: string): boolean {
  const before = start - 1;
  const after = start + term.length;
  return (
    !isExactContinuation(value, before, before - 1) && !isExactContinuation(value, after, after + 1)
  );
}

function holdsExactTerm(haystack: string, term: string): boolean {
  let offset = haystack.indexOf(term);
  while (offset >= 0) {
    if (hasExactBoundaries(haystack, offset, term)) return true;
    offset = haystack.indexOf(term, offset + 1);
  }
  return false;
}

/** The exact terms a passage holds on word boundaries; substring-only matches do not count. */
export function boundaryExactMatches(
  exactText: string,
  exactTerms: readonly string[],
): readonly string[] {
  const haystack = normaliseLexicalTerm(exactText);
  return exactTerms.filter((term) => holdsExactTerm(haystack, term));
}

// SQLite lower-cases ASCII letters only, so its text comparison can rule a row out only for terms
// that hold no other letter. Every row is verified on word boundaries afterwards either way.
function isComparableInSql(term: string): boolean {
  return !/[^\p{ASCII}]/u.test(term) || !/\p{L}/u.test(term);
}

interface ScanStatement {
  /** What the keyword index is asked for; without it every passage of the scope is compared. */
  readonly match: string | undefined;
  readonly terms: readonly string[];
  readonly ordered: boolean;
}

function scanSql(scope: ExactScanScope, statement: ScanStatement): string {
  const guards = statement.terms.every(isComparableInSql)
    ? statement.terms.map((_, i) => `instr(lower(li.exact_text), :exact${String(i)}) > 0`)
    : [];
  const matched = statement.match !== undefined;
  const byRank = matched ? "bm25(chunk_lexical_fts) ASC, " : "";
  return [
    "SELECT li.chunk_id AS chunk_id, li.capsule_id AS capsule_id, li.exact_text AS exact_text",
    matched
      ? "FROM chunk_lexical_fts JOIN chunk_lexical_index AS li ON li.rowid = chunk_lexical_fts.rowid"
      : "FROM chunk_lexical_index AS li",
    `WHERE ${matched ? "chunk_lexical_fts MATCH :match" : "1"}`,
    podScopesClause(scope.pods, "li."),
    chunkFilterClause(scope.chunkFilter, "li."),
    `AND (li.capsule_id, li.document_id) NOT IN (${UNPUBLISHED_LEXICAL_DOCUMENTS_SQL})`,
    guards.length === 0 ? "" : `AND (${guards.join(" OR ")})`,
    statement.ordered ? `ORDER BY ${byRank}li.chunk_id ASC` : "",
    "LIMIT :limit",
  ].join(" ");
}

function scanRows(
  scope: ExactScanScope,
  statement: ScanStatement,
  limit: number,
): Iterable<ExactRow> {
  const compared = statement.terms.every(isComparableInSql);
  return scope.store._internal.db.prepare(scanSql(scope, statement)).iterate({
    limit,
    ...(statement.match === undefined ? {} : { match: statement.match }),
    ...podScopesParams(scope.pods),
    ...chunkParams(scope.chunkFilter),
    ...(compared
      ? Object.fromEntries(statement.terms.map((term, i) => [`exact${String(i)}`, term]))
      : {}),
  }) as unknown as Iterable<ExactRow>;
}

// What the index is asked for. A term with a letter or digit names its own passages; the question's
// other words only score them. A quoted phrase of symbols alone ("===") is no index term, so it is
// looked for in the passages that hold one of the question's words: a passage that holds none of
// them says nothing about the question. A question of symbols alone reads the scope itself.
function scanStatements(
  terms: readonly string[],
  questionQueries: readonly string[],
): readonly ScanStatement[] {
  const indexed = terms.filter(hasFtsToken);
  const symbols = terms.filter((term) => !hasFtsToken(term));
  const named = indexed.map(ftsPhrase);
  const statements: ScanStatement[] = [];
  if (named.length > 0) {
    const scored = [...new Set([...named, ...questionQueries])].join(" OR ");
    statements.push({
      match: `(${named.join(" OR ")}) AND (${scored})`,
      terms: indexed,
      ordered: true,
    });
  }
  if (symbols.length > 0) {
    const match = questionQueries.length === 0 ? undefined : questionQueries.join(" OR ");
    statements.push({ match, terms: symbols, ordered: true });
  }
  return statements;
}

/**
 * The passages of the scope that hold one of the terms on word boundaries: at most
 * `MAX_SCAN_ROWS` per read, those that fit the whole question best.
 */
export function readExactTermHolders(
  scope: ExactScanScope,
  terms: readonly string[],
  questionQueries: readonly string[],
): ExactTermRead {
  const holders = new Map<string, ExactTermHolder>();
  let readsAtBound = 0;
  for (const statement of scanStatements(terms, questionQueries)) {
    let read = 0;
    for (const row of scanRows(scope, statement, MAX_SCAN_ROWS)) {
      read += 1;
      const held = boundaryExactMatches(row.exact_text, terms);
      if (held.length === 0) continue;
      holders.set(`${row.capsule_id}|${row.chunk_id}`, {
        chunkId: row.chunk_id,
        capsuleId: row.capsule_id,
        exactText: row.exact_text,
        terms: held,
      });
    }
    if (read === MAX_SCAN_ROWS) readsAtBound += 1;
  }
  return { holders: [...holders.values()], readsAtBound };
}

/**
 * Whether at most `RARE_EXACT_TERM_MAX_PASSAGES` passages of the whole searched scope, every pod
 * together, hold the term. The count stops as soon as the answer is known. A read that reaches its
 * bound without an answer means the term is written in many passages, so it does not count as rare.
 */
export function isRareExactTerm(scope: ExactScanScope, term: string): boolean {
  // A phrase of symbols alone ("===") is no index term: the passages themselves are compared.
  const match = hasFtsToken(term) ? ftsPhrase(term) : undefined;
  const statement: ScanStatement = { match, terms: [term], ordered: false };
  let read = 0;
  let held = 0;
  for (const row of scanRows(scope, statement, MAX_SCAN_ROWS)) {
    read += 1;
    if (boundaryExactMatches(row.exact_text, [term]).length === 0) continue;
    held += 1;
    if (held > RARE_EXACT_TERM_MAX_PASSAGES) return false;
  }
  return held > 0 && read < MAX_SCAN_ROWS;
}
