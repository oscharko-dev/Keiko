import type { DatabaseSync, StatementSync } from "node:sqlite";
import type {
  GatewayHistorySearchResult,
  GatewayHistorySearchTerm,
  GatewayHistoryVisitor,
  MessageWordCounts,
} from "./types.js";
import { gatewaySearchAdmissionSql, visitGatewaySearchCandidates } from "./messages.js";

const CANDIDATES_PER_INDEX = 64;
const MATCH_KINDS: ReadonlySet<string> = new Set(["word-prefix", "identifier"]);
type IndexName = "chat_history_words" | "chat_history_fragments";
interface SearchHit {
  readonly rowid: number;
  readonly timestamp: number;
}

function validateTerms(terms: readonly GatewayHistorySearchTerm[]): void {
  if (terms.length > 24) throw new TypeError("Too many history search terms.");
  for (const term of terms) {
    if (term.value.length > 256 || !/^[\p{L}\p{N}]+(?:[-_.:][\p{L}\p{N}]+)*$/u.test(term.value))
      throw new TypeError("Invalid history search term.");
    if (!MATCH_KINDS.has(term.kind)) throw new TypeError("Invalid history search match kind.");
  }
}

function expression(terms: readonly GatewayHistorySearchTerm[], fragments: boolean): string {
  return terms
    .filter((term) => !fragments || Array.from(term.value).length >= 3)
    .map((term) => `"${term.value}"${!fragments && term.kind === "word-prefix" ? "*" : ""}`)
    .join(" OR ");
}

function hits(
  db: DatabaseSync,
  chatId: string,
  name: IndexName,
  query: string,
): readonly SearchHit[] {
  if (query.length === 0) return [];
  // The index name is a closed server-owned constant; all source and chat values are parameters.
  return db
    .prepare(
      `SELECT m.rowid AS rowid, m.timestamp FROM ${name}
    JOIN chat_messages m ON m.rowid = ${name}.rowid
    WHERE ${name} MATCH ? AND m.chat_id = ? AND m.role IN ('user', 'assistant')
      AND ${gatewaySearchAdmissionSql()}
    ORDER BY ${name}.rank, m.timestamp DESC, m.rowid DESC LIMIT ?`,
    )
    .all(query, chatId, CANDIDATES_PER_INDEX + 1) as unknown as SearchHit[];
}

function mergeHits(groups: readonly (readonly SearchHit[])[]): readonly number[] {
  const selected = new Map<number, SearchHit & { readonly priority: number }>();
  for (const group of groups) {
    for (const [priority, hit] of group.slice(0, CANDIDATES_PER_INDEX).entries()) {
      const previous = selected.get(hit.rowid);
      if (previous === undefined || priority < previous.priority)
        selected.set(hit.rowid, { ...hit, priority });
    }
  }
  return [...selected.values()]
    .sort(
      (left, right) =>
        left.priority - right.priority ||
        right.timestamp - left.timestamp ||
        right.rowid - left.rowid,
    )
    .map((hit) => hit.rowid);
}

export function searchGatewayMessageUnits(
  db: DatabaseSync,
  chatId: string,
  terms: readonly GatewayHistorySearchTerm[],
  visit: GatewayHistoryVisitor,
): GatewayHistorySearchResult {
  validateTerms(terms);
  const groups = [
    hits(db, chatId, "chat_history_words", expression(terms, false)),
    hits(db, chatId, "chat_history_fragments", expression(terms, true)),
  ];
  const rowids = mergeHits(groups);
  return {
    candidateRows: rowids.length,
    indexLimitReached: groups.some((group) => group.length > CANDIDATES_PER_INDEX),
    ...visitGatewaySearchCandidates(db, chatId, rowids, visit),
  };
}

const COUNTABLE_WORD = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}]{0,255}$/u;
const COMBINING_MARK = /\p{M}/u;
const WORD_SEPARATOR = /[^\p{L}\p{N}\p{M}]+/u;

function statesWord(content: string, word: string): boolean {
  return content.normalize("NFC").toLocaleLowerCase("und").split(WORD_SEPARATOR).includes(word);
}

interface WordQueries {
  readonly total: StatementSync;
  readonly withoutAttachment: StatementSync;
  readonly withAttachment: StatementSync;
  readonly all: StatementSync;
}

function prepareWordCounts(db: DatabaseSync): WordQueries {
  const total = db.prepare("SELECT count(*) AS n FROM chat_messages WHERE role = 'user'");
  const hitsOf = (columns: string, attached: string): string =>
    `SELECT ${columns} FROM chat_history_words
       JOIN chat_messages ON chat_messages.rowid = chat_history_words.rowid
      WHERE chat_history_words MATCH ? AND chat_messages.role = 'user' ${attached}`;
  const withoutAttachment = db.prepare(
    hitsOf("count(*) AS n", "AND chat_messages.document_context_json IS NULL"),
  );
  const contents = "chat_messages.content AS content";
  const withAttachment = db.prepare(
    hitsOf(contents, "AND chat_messages.document_context_json IS NOT NULL"),
  );
  const all = db.prepare(hitsOf(contents, ""));
  return { total, withoutAttachment, withAttachment, all };
}

const wordQueries = new WeakMap<DatabaseSync, WordQueries>();

// Memory recall's background (#4841): how many of the person's own messages the word index holds,
// and how many of them state a word. Assistant answers are not how the person writes, so only user
// messages count, and of those only what the person typed: the index also holds the text of attached
// documents, which other people wrote (#4842). A hit in a message with an attachment is therefore
// checked against the typed text. So is every hit for a word with combining marks (Devanagari, Thai,
// Hebrew points): the index splits such a word at its marks and also finds words that only share its
// letters. Only counts leave the database; a word outside the index's word form counts as unseen, and
// each word is counted once per read.
export function messageWordCounts(db: DatabaseSync): MessageWordCounts {
  let queries = wordQueries.get(db);
  if (queries === undefined) {
    queries = prepareWordCounts(db);
    wordQueries.set(db, queries);
  }
  const { withoutAttachment, withAttachment, all } = queries;
  const total = queries.total.get() as { n: number };
  const typed = (statement: typeof all, word: string): number => {
    let count = 0;
    for (const row of statement.iterate(`"${word}"`)) {
      if (statesWord(String(row.content), word)) count += 1;
    }
    return count;
  };
  const countOf = (word: string): number => {
    if (COMBINING_MARK.test(word)) return typed(all, word);
    const { n } = withoutAttachment.get(`"${word}"`) as { n: number };
    return n + typed(withAttachment, word);
  };
  const seen = new Map<string, number>();
  return {
    documentCount: total.n,
    documentsStating: (word: string): number => {
      if (!COUNTABLE_WORD.test(word)) return 0;
      const known = seen.get(word);
      if (known !== undefined) return known;
      const count = countOf(word);
      seen.set(word, count);
      return count;
    },
  };
}
