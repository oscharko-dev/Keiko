import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { newCorrelationId } from "../correlation.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "../diagnostics-log.js";
import { processServerLogSink } from "../process-log-sink.js";
import { CHAT_HISTORY_SEARCH_INDEXES } from "./chatHistorySearchSchema.js";
import { hasPendingScrubsTable, PENDING_SCRUBS_TABLE_SQL } from "./groundedMemoryPurge.js";
import { afterCommit, withImmediateTransaction } from "./transaction.js";

// Erasing chat text without holding the server.
//
// The search indexes run with FTS5 `secure-delete`: every removed message is looked up term by term
// in every index segment and cut out in place. For the trigram index that is about a thousand
// lookups for one ordinary answer, 13 ms or more, all on the server thread.
//
// An erasure of whole chats therefore works in two steps:
//
// 1. At once, in one transaction: the messages move to an owner of their own that no project or
//    chat query returns, and the chats are removed with everything else that belongs to them.
//    From then on no chat, search, history, export or memory learning finds the messages.
// 2. In the background, in small steps between which the server answers: the text of the moved rows
//    is overwritten in place, the indexes are rewritten without its terms, the rows are deleted and
//    the write-ahead log is emptied. The connection runs with `PRAGMA secure_delete = ON`, so freed
//    content is overwritten.
//
// No row is deleted while another one still waits with its text: a deletion makes SQLite move
// neighbouring rows to other pages, and what it leaves behind there is not overwritten.
//
// The transaction also records that a scrub is owed, and the next open finishes one that a crash
// interrupted. A removal that fails or is interrupted leaves the chats as they were.

const SCRUB_KIND = "chat-text";

/**
 * Project path and chat id of messages whose text waits to be overwritten. The rows exist only while
 * a scrub is owed. As long as a generated chat id, so that moving a message does not resize its row.
 */
export const ERASED_OWNER = "erased:00000000000000000000000000000";
/** Chat id, in the same project, of messages whose text is overwritten and that wait for deletion. */
const CLEARED_OWNER = "cleared:0000000000000000000000000000";

/** SQL list of the chats that belong to no person. */
export const ERASED_CHAT_IDS = `('${ERASED_OWNER}', '${CLEARED_OWNER}')`;

/** One background step stays inside both bounds, so the server answers in between. */
const SLICE_MESSAGES = 25;
const SLICE_BYTES = 262_144;

/**
 * Messages overwritten before the indexes are rewritten. A merge step is bounded by the pages it writes
 * but passes over removed terms without writing any, so what one round removes stays bounded too.
 */
const ROUND_MESSAGES = 1_000;
const ROUND_SEARCH_BYTES = 4_194_304;

/** Index pages one background step may write. */
const MERGE_STEP_PAGES = 50;

/** Erasures that follow each other share one scrub. */
const SCRUB_DELAY_MS = 250;
/** Waits before a scrub that a reader or an error stopped is tried again; then the next open does. */
const SCRUB_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000];

const CHAT_TEXT_SCRUB_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "store.chat-text.scrubbed",
  category: "setup",
  owner: "keiko-server",
  emitter: "store.chatErasure.emitScrubLine",
  fields: {
    erasureCount: { type: "integer", dataClass: "count", required: true },
    messageCount: { type: "integer", dataClass: "count", required: true },
    mergeSteps: { type: "integer", dataClass: "count", required: true },
    attempt: { type: "integer", dataClass: "count", required: true },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["complete", "busy", "failed"],
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  // Removed text stays in the store files until a scrub completes; an operator must find that.
  diagnosticWhen: [{ field: "outcome", values: ["busy", "failed"] }],
  analyzerProjection: "timeline",
  failureClasses: ["chat-deletion"],
  proofIds: ["store.chat-text.scrubbed.outcome"],
  releaseImpact: "patch",
});

type ScrubOutcome = "complete" | "busy" | "failed";

interface ScrubState {
  timer: NodeJS.Timeout | undefined;
  running: boolean;
  /** Erasures that arrived during a scrub get their own tries, whatever that scrub ends with. */
  arrivals: number;
  parentCorrelationId: string | undefined;
}

const scrubs = new WeakMap<DatabaseSync, ScrubState>();

// The value is part of the statement: a bound number arrives as a float, which FTS5 refuses.
function configureIndex(db: DatabaseSync, name: string, command: string, value: number): void {
  db.exec(`INSERT INTO ${name}(${name}, rank) VALUES ('${command}', ${String(value)})`);
}

function setIndexSecureDelete(db: DatabaseSync, enabled: boolean): void {
  for (const name of CHAT_HISTORY_SEARCH_INDEXES) {
    configureIndex(db, name, "secure-delete", Number(enabled));
  }
}

interface OwedScrub {
  readonly erasures: number;
  readonly token: number;
}

// `purged_count` counts the erasures a scrub is owed for, and `cleared_invalid_count` holds a random
// token of the latest one. A scrub forgets only the token it started from, so an erasure that lands
// while it runs, also from another process, is never forgotten.
function oweScrub(db: DatabaseSync): void {
  if (!hasPendingScrubsTable(db)) db.exec(PENDING_SCRUBS_TABLE_SQL);
  db.prepare(
    `INSERT INTO store_pending_scrubs (kind, purged_count, cleared_invalid_count) VALUES (?, 1, ?)
     ON CONFLICT(kind) DO UPDATE SET purged_count = purged_count + 1,
       cleared_invalid_count = excluded.cleared_invalid_count`,
  ).run(SCRUB_KIND, randomInt(2 ** 47));
}

function owedScrub(db: DatabaseSync): OwedScrub | undefined {
  if (!hasPendingScrubsTable(db)) return undefined;
  const row = db
    .prepare(
      `SELECT purged_count AS erasures, cleared_invalid_count AS token
         FROM store_pending_scrubs WHERE kind = ?`,
    )
    .get(SCRUB_KIND);
  return row === undefined
    ? undefined
    : { erasures: Number(row.erasures), token: Number(row.token) };
}

interface MessageReference {
  readonly table: string;
  readonly column: string;
  readonly cascades: boolean;
}

// Read from the schema, so a table added later is covered without a second list.
function messageReferences(db: DatabaseSync): readonly MessageReference[] {
  return db
    .prepare(
      `SELECT tables.name AS name, link."from" AS source, link.on_delete AS action
         FROM sqlite_master AS tables JOIN pragma_foreign_key_list(tables.name) AS link
        WHERE tables.type = 'table' AND link."table" = 'chat_messages'`,
    )
    .all()
    .map((row) => ({
      table: String(row.name),
      column: String(row.source),
      cascades: row.action === "CASCADE",
    }));
}

// What the foreign keys would do if the messages went now: their rows elsewhere go as well, and a
// reference that may outlive them is cleared.
function removeMessageReferences(db: DatabaseSync, messages: string, values: string): void {
  for (const { table, column, cascades } of messageReferences(db)) {
    const write = cascades ? `DELETE FROM ${table}` : `UPDATE ${table} SET ${column} = NULL`;
    db.prepare(
      `${write} WHERE ${column} IN (SELECT id FROM chat_messages
        WHERE ${messages} IN (SELECT value FROM json_each(?)))`,
    ).run(values);
  }
}

// A role of no reader takes the messages out of every query that asks for questions or answers
// across chats. The turn id is unique per chat and only has to stay so. Both
// keep their length, except a turn id too short to be drawn at random.
const SQL_MOVE = `
UPDATE chat_messages SET chat_id = ?, role = substr('erased---', 1, length(role)),
  client_turn_id = substr(lower(hex(randomblob(64))), 1, max(32, length(client_turn_id)))
WHERE chat_id IN (SELECT value FROM json_each(?))`;

function moveMessages(db: DatabaseSync, chatIds: readonly string[]): void {
  const chats = JSON.stringify(chatIds);
  removeMessageReferences(db, "chat_id", chats);
  db.prepare(
    `INSERT OR IGNORE INTO projects (path, name, favorite, created_at, last_opened_at)
     VALUES (?, '', 0, 0, 0)`,
  ).run(ERASED_OWNER);
  const addChat = db.prepare(
    `INSERT OR IGNORE INTO chats (id, project_path, title, selected_model, created_at, updated_at)
     VALUES (?, ?, '', '', 0, 0)`,
  );
  for (const id of [ERASED_OWNER, CLEARED_OWNER]) addChat.run(id, ERASED_OWNER);
  db.prepare(SQL_MOVE).run(ERASED_OWNER, chats);
}

/**
 * Runs the write that removes these chats. Every path that deletes chats goes through here. The
 * chats are gone when it returns, however long they are; their text leaves the store files in the
 * background, after a crash on the next open. A write that fails leaves the chats whole.
 */
export function eraseChats<T>(
  db: DatabaseSync,
  chatIds: readonly string[],
  removeChats: () => T,
  correlationId?: string,
): T {
  return withImmediateTransaction(db, () => {
    moveMessages(db, chatIds);
    const result = removeChats();
    oweScrub(db);
    afterCommit(db, () => {
      scheduleScrub(db, SCRUB_DELAY_MS, 1, correlationId);
    });
    return result;
  });
}

// Columns without a person's words: keys, the values the move already replaced, and those that only
// accept a closed set of values.
const SQL_TEXT_COLUMNS = `
SELECT name FROM pragma_table_info('chat_messages') WHERE type = 'TEXT'
  AND name NOT IN ('id', 'chat_id', 'role', 'client_turn_id') AND name NOT LIKE 'memory_learning%'`;

// Read from the schema, so a column added later is covered without a second list.
function textColumns(db: DatabaseSync): readonly string[] {
  return db
    .prepare(SQL_TEXT_COLUMNS)
    .all()
    .map((column) => String(column.name));
}

// As many bytes as before, so SQLite writes the row over itself. The filler has no search term, and
// in a column that holds JSON it stays valid, which the search triggers need.
function filler(column: string): string {
  const bytes = `octet_length(${column})`;
  const text =
    column === "content"
      ? `CAST(zeroblob(${bytes}) AS TEXT)`
      : `substr('0' || printf('%*c', ${bytes}, ' '), 1, ${bytes})`;
  return `${column} = CASE WHEN ${column} IS NULL THEN NULL ELSE ${text} END`;
}

interface Slice {
  /** JSON array, the form in which a statement takes a list. */
  readonly rowIds: string;
  readonly messages: number;
  /** Bytes of the text the search indexes hold. */
  readonly searchBytes: number;
}

// A tool transcript can be far larger than the message itself, so every text column counts.
function nextSlice(db: DatabaseSync, owner: string): Slice | undefined {
  const size = textColumns(db).map((column) => `coalesce(octet_length(${column}), 0)`);
  const rowIds: number[] = [];
  let bytes = 0;
  let searchBytes = 0;
  for (const row of db
    .prepare(
      `SELECT rowid AS id, ${size.join(" + ")} AS bytes,
              octet_length(content) + coalesce(octet_length(document_context_json), 0) AS search
         FROM chat_messages WHERE chat_id = ? LIMIT ${String(SLICE_MESSAGES)}`,
    )
    .all(owner)) {
    bytes += Number(row.bytes);
    // One message is never split, so the first one is taken whatever its size.
    if (rowIds.length > 0 && bytes > SLICE_BYTES) break;
    rowIds.push(Number(row.id));
    searchBytes += Number(row.search);
  }
  return rowIds.length === 0
    ? undefined
    : { rowIds: JSON.stringify(rowIds), messages: rowIds.length, searchBytes };
}

// Without `secure-delete` the indexes only note the removal, which is fast; the rewrite that follows
// drops the terms themselves.
function overwriteSlice(db: DatabaseSync, slice: Slice): void {
  withImmediateTransaction(db, () => {
    setIndexSecureDelete(db, false);
    db.prepare(
      `UPDATE chat_messages SET chat_id = ?, ${textColumns(db).map(filler).join(", ")}
        WHERE rowid IN (SELECT value FROM json_each(?))`,
    ).run(CLEARED_OWNER, slice.rowIds);
    setIndexSecureDelete(db, true);
  });
}

async function overwriteRound(db: DatabaseSync): Promise<number> {
  let messages = 0;
  let searchBytes = 0;
  while (messages < ROUND_MESSAGES && searchBytes < ROUND_SEARCH_BYTES) {
    const slice = nextSlice(db, ERASED_OWNER);
    if (slice === undefined) break;
    overwriteSlice(db, slice);
    messages += slice.messages;
    searchBytes += slice.searchBytes;
    await yieldToEventLoop(); // NOSONAR typescript:S9382 -- the pause between steps is the purpose
  }
  return messages;
}

// SQLite would search every referencing table once per message, most of them without an index. One
// search per slice finds what a late write may have added; then nothing is left to enforce.
function deleteSlice(db: DatabaseSync, slice: Slice): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    withImmediateTransaction(db, () => {
      removeMessageReferences(db, "rowid", slice.rowIds);
      db.prepare("DELETE FROM chat_messages WHERE rowid IN (SELECT value FROM json_each(?))").run(
        slice.rowIds,
      );
    });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

/** False when an erasure arrived whose text has to be overwritten first. */
async function deleteOverwritten(db: DatabaseSync, progress: ScrubProgress): Promise<boolean> {
  for (;;) {
    if (nextSlice(db, ERASED_OWNER) !== undefined) return false;
    const slice = nextSlice(db, CLEARED_OWNER);
    if (slice === undefined) return true;
    deleteSlice(db, slice);
    progress.messageCount += slice.messages;
    await yieldToEventLoop(); // NOSONAR typescript:S9382 -- the pause between steps is the purpose
  }
}

function reportFailure(source: string, error: unknown, correlationId: string): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId,
      operation: "store.chat-text.scrubbed",
      source: `store.chat-erasure.${source}`,
      error,
      redact: (): string => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
    }),
  );
}

/** On open: schedules the scrub the store still owes. A failure never fails the open. */
export function resumeChatTextScrub(db: DatabaseSync): void {
  try {
    if (owedScrub(db) !== undefined) scheduleScrub(db, SCRUB_DELAY_MS, 1);
  } catch (error) {
    reportFailure("resume", error, newCorrelationId());
  }
}

function scheduleScrub(
  db: DatabaseSync,
  delayMs: number,
  attempt: number,
  parentCorrelationId?: string,
): void {
  const state = scrubs.get(db) ?? {
    timer: undefined,
    running: false,
    arrivals: 0,
    parentCorrelationId: undefined,
  };
  scrubs.set(db, state);
  state.parentCorrelationId = parentCorrelationId ?? state.parentCorrelationId;
  if (state.running) {
    state.arrivals += 1;
    return;
  }
  clearTimeout(state.timer);
  // Never keeps the process alive: what is owed is finished by the next open.
  state.timer = setTimeout(() => {
    state.timer = undefined;
    void runScrub(db, state, attempt);
  }, delayMs).unref();
}

async function runScrub(db: DatabaseSync, state: ScrubState, attempt: number): Promise<void> {
  if (!db.isOpen) return;
  const correlationId = newCorrelationId();
  const parentCorrelationId = state.parentCorrelationId;
  state.parentCorrelationId = undefined;
  state.running = true;
  const { arrivals } = state;
  const progress = noProgress();
  let outcome: ScrubOutcome = "failed";
  try {
    outcome = await scrubChatText(db, progress);
  } catch (error) {
    // Closing the store ends the scrub; the next open resumes it.
    if (!storeIsOpen(db)) return;
    reportFailure("scrub", error, correlationId);
  } finally {
    state.running = false;
  }
  emitScrubLine({ ...progress, outcome }, attempt, correlationId, parentCorrelationId);
  if (outcome === "complete") return;
  const retryDelay = SCRUB_RETRY_DELAYS_MS[attempt - 1];
  if (state.arrivals > arrivals) scheduleScrub(db, SCRUB_DELAY_MS, 1, parentCorrelationId);
  else if (retryDelay !== undefined)
    scheduleScrub(db, retryDelay, attempt + 1, parentCorrelationId);
}

function storeIsOpen(db: DatabaseSync): boolean {
  return db.isOpen;
}

function emitScrubLine(
  {
    outcome,
    erasureCount,
    messageCount,
    mergeSteps,
  }: ScrubProgress & { readonly outcome: ScrubOutcome },
  attempt: number,
  correlationId: string,
  parentCorrelationId: string | undefined,
): void {
  const complete = outcome === "complete";
  processServerLogSink().write(
    activityLogEvent(
      CHAT_TEXT_SCRUB_OPERATION,
      {
        correlationId,
        ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
      },
      {
        erasureCount,
        messageCount,
        mergeSteps,
        attempt,
        outcome,
        completeness: complete ? "complete" : "partial",
        loss: "none",
      },
    ),
  );
}

export interface ScrubProgress {
  erasureCount: number;
  messageCount: number;
  mergeSteps: number;
}

function noProgress(): ScrubProgress {
  return { erasureCount: 0, messageCount: 0, mergeSteps: 0 };
}

/**
 * Overwrites the moved messages, rewrites the search indexes without their terms and deletes the
 * rows, in steps that let the server answer in between, then empties the write-ahead log. Starts
 * over while further erasures arrive.
 */
export async function scrubChatText(
  db: DatabaseSync,
  progress: ScrubProgress = noProgress(),
): Promise<Exclude<ScrubOutcome, "failed">> {
  for (;;) {
    const owed = owedScrub(db);
    if (owed === undefined) return "complete";
    progress.erasureCount = owed.erasures;
    let overwritten: number;
    do {
      overwritten = await overwriteRound(db); // NOSONAR typescript:S9382 -- sequential by design
      await mergeIndexes(db, progress); // NOSONAR typescript:S9382 -- sequential by design
    } while (overwritten > 0);
    layMarkers(db);
    await mergeIndexes(db, progress); // NOSONAR typescript:S9382 -- sequential by design
    if (!(await deleteOverwritten(db, progress))) continue;
    if (!truncateLog(db)) return "busy";
    if (forgetScrub(db, owed)) return "complete";
  }
}

// FTS5 keeps the notes of removed rows, with their terms, unless a merge writes the index's deepest
// level. It moves everything there only when it finds segments on more than one level. After the
// merge before this, the index is one segment above the first level; a row that is added and
// removed again puts new segments on the first level, so the merge that follows drops every note.
function layMarkers(db: DatabaseSync): void {
  withImmediateTransaction(db, () => {
    setIndexSecureDelete(db, false);
    for (const name of CHAT_HISTORY_SEARCH_INDEXES) {
      db.exec(`INSERT INTO ${name}(rowid, content) VALUES (-1, 'erased')`);
      db.exec(`INSERT INTO ${name}(${name}, rowid, content) VALUES ('delete', -1, 'erased')`);
    }
    setIndexSecureDelete(db, true);
  });
}

async function mergeIndexes(db: DatabaseSync, progress: ScrubProgress): Promise<void> {
  // Both merges start in this turn, before another write can change the levels.
  for (const name of CHAT_HISTORY_SEARCH_INDEXES)
    configureIndex(db, name, "merge", -MERGE_STEP_PAGES);
  for (const name of CHAT_HISTORY_SEARCH_INDEXES)
    progress.mergeSteps += await finishMerge(db, name); // NOSONAR typescript:S9382 -- sequential by design
}

function totalChanges(db: DatabaseSync): number {
  return Number(db.prepare("SELECT total_changes() AS changes").get()?.changes);
}

// FTS5's incremental optimize: a negative page count started a merge of every segment into one, and
// positive counts continue it. A step that changes fewer than two rows had nothing left to do.
async function finishMerge(db: DatabaseSync, name: string): Promise<number> {
  for (let steps = 1; ; steps += 1) {
    await yieldToEventLoop(); // NOSONAR typescript:S9382 -- the pause between steps is the purpose
    const before = totalChanges(db);
    configureIndex(db, name, "merge", MERGE_STEP_PAGES);
    if (totalChanges(db) - before < 2) return steps;
  }
}

// The checkpoint gives up at once when another connection still reads the log, instead of holding
// the server for the connection's busy timeout.
function truncateLog(db: DatabaseSync): boolean {
  if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") return true;
  const timeout = Number(db.prepare("PRAGMA busy_timeout").get()?.timeout);
  db.exec("PRAGMA busy_timeout = 0");
  try {
    return db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0;
  } finally {
    db.exec(`PRAGMA busy_timeout = ${String(timeout)}`);
  }
}

function forgetScrub(db: DatabaseSync, owed: OwedScrub): boolean {
  return withImmediateTransaction(db, () => {
    const forgotten = db
      .prepare("DELETE FROM store_pending_scrubs WHERE kind = ? AND cleared_invalid_count = ?")
      .run(SCRUB_KIND, owed.token);
    if (forgotten.changes === 0) return false;
    // Its chats go with it. Every erasure renews the token, so no message waits in them.
    db.prepare("DELETE FROM projects WHERE path = ?").run(ERASED_OWNER);
    return true;
  });
}
