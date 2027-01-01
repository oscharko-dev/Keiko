import { explicitStatementKind } from "@oscharko-dev/keiko-memory-capture";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import { isCodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type { ConversationMemoryCaptureSurfaceWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  MEMORY_LEARNING_SURFACES,
  type MemoryProvenance,
} from "@oscharko-dev/keiko-contracts/runtime/memory";
import { ERASED_CHAT_IDS } from "./chatErasure.js";
import { invalidRequest } from "./errors.js";

// #4213: Keiko learns from a Chat later, in passes. The text stays where it is, in the Chat's own
// messages; this store keeps only what a pass needs besides it: whether memory was on when the
// person wrote a message, and how far the Chat has been learned.

/** Where the person's words came from, and the autonomy mode they asked for, when memory was on. */
export interface MemoryLearningMark {
  readonly surface: ConversationMemoryCaptureSurfaceWire;
  readonly mode?: CodingWorkbenchMode | undefined;
  readonly sourceSurface?: MemoryProvenance["sourceSurface"];
}

/** The order of a Chat's messages: by timestamp, then by insertion. */
export interface MemoryLearningPosition {
  readonly timestamp: number;
  readonly rowid: number;
}

/** A message after a Chat's learned position, in Chat order. */
export interface PendingLearningMessage {
  readonly id: string;
  readonly role: string;
  readonly content: string;
  readonly position: MemoryLearningPosition;
  /** Present only when memory was on when the message was written. */
  readonly mark?: MemoryLearningMark | undefined;
  /** The switch blocked learning from this mark. Explicit forget replay still acts on it. */
  readonly learningSuppressed?: true;
}

/** How a message waits: for learning, for a person's named erasure, or both. */
export interface MemoryLearningUse {
  /** The message may be learned. False keeps it out of learning (memory off, invalid, opted out). */
  readonly learning: boolean;
  /** The person's Forget statement, which a pass applies whatever the switch said (#4698). */
  readonly erasure: boolean;
}

/** A pending Forget statement after a position, in Chat order. */
export interface PendingLearningErasure {
  readonly id: string;
  readonly content: string;
  readonly position: MemoryLearningPosition;
}

export interface PendingLearningChat {
  readonly chatId: string;
  readonly firstPendingTimestamp: number;
}

/** A bounded snapshot for a person's explicit reference to their preceding statement. */
export interface PreviousUserStatement {
  readonly id: string;
  readonly content: string;
  readonly timestamp: number;
}

export interface ChatMemoryLearningStore {
  /**
   * Records that memory was on for this message, or that it is a named erasure the pass applies.
   * A message once kept out of learning, or once an erasure, stays so. False for no such message.
   */
  readonly markMessage: (
    messageId: string,
    mark: MemoryLearningMark,
    use?: MemoryLearningUse,
  ) => boolean;
  /** Changes with local writes and with commits from another connection. */
  readonly learningRevision: () => string;
  /**
   * The pending erasures written after this position, in Chat order. Returns at most `limit` rows;
   * a caller that receives `limit` rows cannot tell that none follow.
   */
  readonly listPendingErasures: (
    chatId: string,
    after: MemoryLearningPosition,
    limit: number,
  ) => readonly PendingLearningErasure[];
  /** Recheck a buffered source after a learner call or the preceding turn's write. */
  readonly mayStillLearn: (messageId: string) => boolean;
  readonly suppressPendingLearning: () => void;
  readonly readPosition: (chatId: string) => MemoryLearningPosition | undefined;
  /** All waiting user turns, including those beyond the processing page. */
  readonly pendingBacklog: (chatId: string) => {
    readonly turns: number;
    readonly oldest: number | null;
  };
  readonly listPending: (chatId: string, limit: number) => readonly PendingLearningMessage[];
  /** Whether marked user work remains after this Chat's durable position; reads metadata only. */
  readonly hasPendingMarkedUser: (chatId: string) => boolean;
  /** Reads only the immediate preceding user message, and only if it was marked for learning. */
  readonly readPreviousUserText: (chatId: string, messageId: string) => string | undefined;
  /** Explicit erasure also covers unmarked text. Skip a matching latest row of this current turn. */
  readonly readPreviousUserMessage: (
    chatId: string,
    currentContent: string,
  ) => PreviousUserStatement | undefined;
  /** Moves the position forward only; an older position leaves it unchanged. */
  readonly advance: (chatId: string, position: MemoryLearningPosition) => void;
  /** Chats holding a message written with memory on after their position, oldest work first. */
  readonly listChatsWithPending: (limit: number) => readonly string[];
  readonly listPendingChats: (
    limit: number,
    after?: PendingLearningChat,
  ) => readonly PendingLearningChat[];
}

interface PendingRow {
  readonly id: string;
  readonly role: string;
  readonly content: string;
  readonly timestamp: number;
  readonly position_rowid: number;
  readonly memory_learning: string | null;
  readonly memory_learning_mode: string | null;
  readonly memory_learning_source: string | null;
  readonly memory_learning_suppressed: number;
}

const SQL_MARK = `UPDATE chat_messages SET memory_learning = ?, memory_learning_mode = ?,
  memory_learning_source = COALESCE(memory_learning_source, ?),
  memory_learning_suppressed = MAX(memory_learning_suppressed, ?),
  memory_learning_erasure = MAX(memory_learning_erasure, ?)
  WHERE id = ? AND chat_id NOT IN ${ERASED_CHAT_IDS}`;
// Only rows after the given position are pending for a turn at that position. Every such row is
// after the Chat's learned position too, because the turn itself is still pending.
const SQL_LIST_PENDING_ERASURES = `SELECT id, content, timestamp, rowid AS position_rowid
FROM chat_messages
WHERE chat_id = ?1 AND role = 'user' AND memory_learning_erasure = 1
  AND (timestamp, rowid) > (?2, ?3)
ORDER BY timestamp, rowid LIMIT ?4`;
// V101 left the explicit erasure flag clear for every older message. Only previously admitted,
// still-pending user messages can contribute an erasure. The matching branch is the production
// classifier and shares the normal erasure flag with the live write path.
const SQL_BACKFILL_PENDING_ERASURES = `
UPDATE chat_messages AS m SET memory_learning_erasure = 1
WHERE m.memory_learning IS NOT NULL AND m.role = 'user' AND m.memory_learning_erasure = 0
  AND CASE WHEN NOT EXISTS (
    SELECT 1 FROM chat_memory_learning l WHERE l.chat_id = m.chat_id
      AND (m.timestamp, m.rowid) <= (l.learned_timestamp, l.learned_rowid)
  ) THEN keiko_legacy_memory_forget(m.content) ELSE 0 END = 1
`;

export function backfillPendingMemoryLearningErasures(db: DatabaseSync): void {
  // A scalar predicate keeps the migration inside the existing database transaction and avoids a
  // separate collection of Chat bodies. The private function cannot run through a view or trigger.
  db.function("keiko_legacy_memory_forget", { deterministic: true, directOnly: true }, (content) =>
    typeof content === "string" && explicitStatementKind(content) === "forget" ? 1 : 0,
  );
  db.exec(SQL_BACKFILL_PENDING_ERASURES);
}

const SQL_SUPPRESS_PENDING = `
UPDATE chat_messages AS m SET memory_learning_suppressed = 1
WHERE m.memory_learning IS NOT NULL AND m.role = 'user' AND m.memory_learning_suppressed = 0
  AND NOT EXISTS (
    SELECT 1 FROM chat_memory_learning l WHERE l.chat_id = m.chat_id
      AND (m.timestamp, m.rowid) <= (l.learned_timestamp, l.learned_rowid)
  )`;
const SQL_READ_POSITION = `SELECT learned_timestamp, learned_rowid FROM chat_memory_learning WHERE chat_id = ?`;
// Seek directly to each pending range in the Chat's (timestamp, rowid) order. Keeping equal
// timestamps separate also bounds work when an import gave every message the same timestamp.
const SQL_LIST_PENDING = `
WITH cursor AS (
  SELECT learned_timestamp, learned_rowid FROM chat_memory_learning WHERE chat_id = ?1
), page AS (
  SELECT rowid AS position_rowid, timestamp FROM chat_messages
  WHERE chat_id = (SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM cursor))
  UNION ALL
  SELECT rowid, timestamp FROM chat_messages
  WHERE chat_id = ?1 AND timestamp = (SELECT learned_timestamp FROM cursor)
    AND rowid > (SELECT learned_rowid FROM cursor)
  UNION ALL
  SELECT rowid, timestamp FROM chat_messages
  WHERE chat_id = ?1 AND timestamp > (SELECT learned_timestamp FROM cursor)
  ORDER BY timestamp, position_rowid LIMIT ?2
)
SELECT page.position_rowid, m.id, m.role, m.content, page.timestamp, m.memory_learning,
  m.memory_learning_mode, m.memory_learning_source, m.memory_learning_suppressed
FROM page JOIN chat_messages m ON m.rowid = page.position_rowid
ORDER BY page.timestamp, page.position_rowid`;
const SQL_PENDING_BACKLOG = `
WITH cursor AS (
  SELECT learned_timestamp, learned_rowid FROM chat_memory_learning WHERE chat_id = ?1
)
SELECT COUNT(*) AS turns, MIN(timestamp) AS oldest FROM (
  SELECT timestamp FROM chat_messages
  WHERE chat_id = (SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM cursor)) AND role = 'user'
  UNION ALL
  SELECT timestamp FROM chat_messages
  WHERE chat_id = ?1 AND role = 'user' AND timestamp = (SELECT learned_timestamp FROM cursor)
    AND rowid > (SELECT learned_rowid FROM cursor)
  UNION ALL
  SELECT timestamp FROM chat_messages
  WHERE chat_id = ?1 AND role = 'user' AND timestamp > (SELECT learned_timestamp FROM cursor)
)`;
const SQL_HAS_PENDING_MARKED_USER = `
WITH cursor AS (
  SELECT learned_timestamp, learned_rowid FROM chat_memory_learning WHERE chat_id = ?1
)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM cursor) THEN EXISTS (
  SELECT 1 FROM chat_messages m WHERE m.chat_id = ?1
    AND m.memory_learning IS NOT NULL AND m.role = 'user'
) ELSE EXISTS (
  SELECT 1 FROM chat_messages m WHERE m.chat_id = ?1
    AND m.memory_learning IS NOT NULL AND m.role = 'user'
    AND m.timestamp = (SELECT learned_timestamp FROM cursor)
    AND m.rowid > (SELECT learned_rowid FROM cursor)
) OR EXISTS (
  SELECT 1 FROM chat_messages m WHERE m.chat_id = ?1
    AND m.memory_learning IS NOT NULL AND m.role = 'user'
    AND m.timestamp > (SELECT learned_timestamp FROM cursor)
) END AS pending`;
// Find the immediately preceding user by rowid within this timestamp, then by earlier timestamp.
// Inspect the mark on that row only: an unmarked user turn is a consent barrier.
const SQL_READ_PREVIOUS_USER_TEXT = `
SELECT CASE WHEN previous.memory_learning IS NOT NULL AND previous.memory_learning_suppressed = 0
  THEN previous.content END AS content
FROM chat_messages current
JOIN chat_messages previous ON previous.rowid = COALESCE(
  (SELECT p.rowid FROM chat_messages p
   WHERE p.chat_id = current.chat_id AND p.role = 'user'
     AND p.timestamp = current.timestamp AND p.rowid < current.rowid
   ORDER BY p.rowid DESC LIMIT 1),
  (SELECT p.rowid FROM chat_messages p
   WHERE p.chat_id = current.chat_id AND p.role = 'user' AND p.timestamp < current.timestamp
   ORDER BY p.timestamp DESC, p.rowid DESC LIMIT 1))
WHERE current.chat_id = ? AND current.id = ? AND current.role = 'user'`;
const SQL_READ_LAST_USER_MESSAGES = `SELECT id, content, timestamp FROM chat_messages
WHERE chat_id = ? AND role = 'user' ORDER BY timestamp DESC, rowid DESC LIMIT 2`;
// The position never moves back: a pass that finishes after a later one leaves the later position.
const SQL_ADVANCE = `
INSERT INTO chat_memory_learning (chat_id, learned_timestamp, learned_rowid)
SELECT id, ?, ? FROM chats WHERE id = ?
ON CONFLICT(chat_id) DO UPDATE SET learned_timestamp = excluded.learned_timestamp,
  learned_rowid = excluded.learned_rowid
WHERE excluded.learned_timestamp > chat_memory_learning.learned_timestamp
  OR (excluded.learned_timestamp = chat_memory_learning.learned_timestamp
    AND excluded.learned_rowid > chat_memory_learning.learned_rowid)`;
const SQL_LIST_CHATS = `
SELECT m.chat_id, MIN(m.timestamp) AS first_pending
FROM chat_messages m
LEFT JOIN chat_memory_learning l ON l.chat_id = m.chat_id
WHERE m.memory_learning IS NOT NULL AND m.role = 'user'
  AND (l.chat_id IS NULL OR m.timestamp > l.learned_timestamp
    OR (m.timestamp = l.learned_timestamp AND m.rowid > l.learned_rowid))
GROUP BY m.chat_id
HAVING ?1 IS NULL OR (MIN(m.timestamp), m.chat_id) > (?1, ?2)
ORDER BY first_pending ASC, m.chat_id ASC
LIMIT ?3`;

// Probe at most one more marked chat than the seek path admits. A wider queue keeps the
// existing grouped scan; small queues seek past each durable position without reading history.
const PENDING_CHAT_SEEK_LIMIT = 256;
const SQL_PENDING_CHAT_KEY_COUNT = `WITH RECURSIVE keys(chat_id) AS (
 SELECT MIN(chat_id) FROM chat_messages WHERE memory_learning IS NOT NULL
 UNION ALL SELECT (SELECT MIN(m.chat_id) FROM chat_messages m
 WHERE m.memory_learning IS NOT NULL AND m.chat_id>keys.chat_id)
 FROM keys WHERE chat_id IS NOT NULL LIMIT ${String(PENDING_CHAT_SEEK_LIMIT + 1)}
) SELECT CASE WHEN EXISTS(SELECT 1 FROM chat_memory_learning)
 THEN (SELECT COUNT(*) FROM keys WHERE chat_id IS NOT NULL) ELSE 0 END AS chat_count`;
const SQL_LIST_CHATS_SEEK = `WITH RECURSIVE keys(chat_id) AS (
 SELECT MIN(chat_id) FROM chat_messages WHERE memory_learning IS NOT NULL
 UNION ALL SELECT (SELECT MIN(m.chat_id) FROM chat_messages m
 WHERE m.memory_learning IS NOT NULL AND m.chat_id>keys.chat_id)
 FROM keys WHERE chat_id IS NOT NULL
), pending AS MATERIALIZED (
 SELECT c.chat_id,CASE WHEN l.chat_id IS NULL THEN (
 SELECT m.timestamp FROM chat_messages m WHERE m.chat_id=c.chat_id
 AND m.memory_learning IS NOT NULL AND m.role='user'
 ORDER BY m.timestamp,m.rowid LIMIT 1
 ) ELSE (
 SELECT m.timestamp FROM chat_messages m WHERE m.chat_id=c.chat_id
 AND m.memory_learning IS NOT NULL AND m.role='user'
 AND (m.timestamp,m.rowid)>(l.learned_timestamp,l.learned_rowid)
 ORDER BY m.timestamp,m.rowid LIMIT 1
 ) END AS first_pending FROM keys c
 LEFT JOIN chat_memory_learning l ON l.chat_id=c.chat_id WHERE c.chat_id IS NOT NULL
) SELECT chat_id,first_pending FROM pending WHERE first_pending IS NOT NULL
 AND (?1 IS NULL OR (first_pending,chat_id)>(?1,?2))
 ORDER BY first_pending,chat_id LIMIT ?3`;

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw invalidRequest("limit must be a positive integer.");
  }
}

function storedMark(row: PendingRow): MemoryLearningMark | undefined {
  if (row.memory_learning !== "desktop" && row.memory_learning !== "voice") return undefined;
  const mode =
    row.memory_learning_mode !== null && isCodingWorkbenchMode(row.memory_learning_mode)
      ? row.memory_learning_mode
      : undefined;
  const sourceSurface = MEMORY_LEARNING_SURFACES.find(
    (surface) => surface === row.memory_learning_source,
  );
  return {
    surface: row.memory_learning,
    ...(mode === undefined ? {} : { mode }),
    ...(sourceSurface === undefined ? {} : { sourceSurface }),
  };
}

function pendingMessage(row: PendingRow): PendingLearningMessage {
  const mark = storedMark(row);
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    position: { timestamp: row.timestamp, rowid: row.position_rowid },
    ...(mark === undefined ? {} : { mark }),
    ...(row.memory_learning_suppressed === 1 && { learningSuppressed: true }),
  };
}

function listPendingErasures(
  statement: StatementSync,
  chatId: string,
  after: MemoryLearningPosition,
  limit: number,
): readonly PendingLearningErasure[] {
  assertLimit(limit);
  const rows = statement.all(chatId, after.timestamp, after.rowid, limit) as unknown as {
    readonly id: string;
    readonly content: string;
    readonly timestamp: number;
    readonly position_rowid: number;
  }[];
  return rows.map((row) => ({
    id: row.id,
    content: row.content,
    position: { timestamp: row.timestamp, rowid: row.position_rowid },
  }));
}

function readPosition(db: DatabaseSync, chatId: string): MemoryLearningPosition | undefined {
  const row = db.prepare(SQL_READ_POSITION).get(chatId) as
    { readonly learned_timestamp: number; readonly learned_rowid: number } | undefined;
  return row === undefined
    ? undefined
    : { timestamp: row.learned_timestamp, rowid: row.learned_rowid };
}

function listPendingChats(
  statement: () => StatementSync,
  limit: number,
  after?: PendingLearningChat,
): readonly PendingLearningChat[] {
  assertLimit(limit);
  const rows = statement().all(
    after?.firstPendingTimestamp ?? null,
    after?.chatId ?? null,
    limit,
  ) as {
    readonly chat_id: string;
    readonly first_pending: number;
  }[];
  return rows.map((row) => ({ chatId: row.chat_id, firstPendingTimestamp: row.first_pending }));
}

function readPreviousStatement(
  statement: StatementSync,
  chatId: string,
  currentContent: string,
): PreviousUserStatement | undefined {
  const rows = statement.all(chatId) as unknown as PreviousUserStatement[];
  const newest = rows[0];
  return newest?.content === currentContent ? rows[1] : newest;
}

const ORDINARY_MARK: MemoryLearningUse = { learning: true, erasure: false };

function markLearningSource(
  db: DatabaseSync,
  messageId: string,
  mark: MemoryLearningMark,
  use: MemoryLearningUse = ORDINARY_MARK,
): boolean {
  const result = db
    .prepare(SQL_MARK)
    .run(
      mark.surface,
      mark.mode ?? null,
      mark.sourceSurface ?? null,
      use.learning ? 0 : 1,
      use.erasure ? 1 : 0,
      messageId,
    );
  return Number(result.changes) > 0;
}

function lazyStatement(db: DatabaseSync, sql: string): () => StatementSync {
  let statement: StatementSync | undefined;
  return () => (statement ??= db.prepare(sql));
}

function revisionReader(db: DatabaseSync): () => string {
  const revision = lazyStatement(
    db,
    "SELECT total_changes() || ':' || data_version AS revision FROM pragma_data_version",
  );
  return (): string => {
    const current = revision().get()?.revision;
    if (typeof current !== "string") throw new Error("Cannot read the chat learning revision.");
    return current;
  };
}

function pendingChatReader(db: DatabaseSync): () => StatementSync {
  let pendingChats: StatementSync | undefined;
  let pendingChatSeeks: StatementSync | undefined;
  let pendingChatKeys: StatementSync | undefined;
  return (): StatementSync => {
    pendingChatKeys ??= db.prepare(SQL_PENDING_CHAT_KEY_COUNT);
    const { chat_count: count } = pendingChatKeys.get() as { readonly chat_count: number };
    if (count > 0 && count <= PENDING_CHAT_SEEK_LIMIT) {
      pendingChatSeeks ??= db.prepare(SQL_LIST_CHATS_SEEK);
      return pendingChatSeeks;
    }
    pendingChats ??= db.prepare(SQL_LIST_CHATS);
    return pendingChats;
  };
}

export function createChatMemoryLearningStore(db: DatabaseSync): ChatMemoryLearningStore {
  let pendingPage: StatementSync | undefined;
  const backlog = lazyStatement(db, SQL_PENDING_BACKLOG);
  const learnable = lazyStatement(
    db,
    `SELECT 1 FROM chat_messages WHERE id = ? AND role = 'user'
      AND memory_learning IS NOT NULL AND memory_learning_suppressed = 0`,
  );
  const pendingMarkedUser = lazyStatement(db, SQL_HAS_PENDING_MARKED_USER);
  let previousUser: StatementSync | undefined;
  let lastUserMessages: StatementSync | undefined;
  const pendingErasures = lazyStatement(db, SQL_LIST_PENDING_ERASURES);
  const pendingChatsStatement = pendingChatReader(db);
  return {
    markMessage: (messageId, mark, use) => markLearningSource(db, messageId, mark, use),
    learningRevision: revisionReader(db),
    listPendingErasures: (chatId, after, limit): readonly PendingLearningErasure[] =>
      listPendingErasures(pendingErasures(), chatId, after, limit),
    mayStillLearn: (messageId) => learnable().get(messageId) !== undefined,
    suppressPendingLearning: suppressPendingLearning.bind(undefined, db),
    readPosition: (chatId) => readPosition(db, chatId),
    listPending: (chatId, limit): readonly PendingLearningMessage[] => {
      assertLimit(limit);
      pendingPage ??= db.prepare(SQL_LIST_PENDING);
      return (pendingPage.all(chatId, limit) as unknown as PendingRow[]).map(pendingMessage);
    },
    pendingBacklog: (chatId) => backlog().get(chatId) as { turns: number; oldest: number | null },
    hasPendingMarkedUser: (chatId): boolean =>
      (pendingMarkedUser().get(chatId) as { readonly pending: number }).pending === 1,
    readPreviousUserText: (chatId, messageId): string | undefined => {
      previousUser ??= db.prepare(SQL_READ_PREVIOUS_USER_TEXT);
      const row = previousUser.get(chatId, messageId) as
        { readonly content: string | null } | undefined;
      return row?.content ?? undefined;
    },
    readPreviousUserMessage: (chatId, currentContent): PreviousUserStatement | undefined => {
      lastUserMessages ??= db.prepare(SQL_READ_LAST_USER_MESSAGES);
      return readPreviousStatement(lastUserMessages, chatId, currentContent);
    },
    advance: (chatId, position): void => {
      db.prepare(SQL_ADVANCE).run(position.timestamp, position.rowid, chatId);
    },
    listChatsWithPending: (limit): readonly string[] =>
      listPendingChats(pendingChatsStatement, limit).map(({ chatId }) => chatId),
    listPendingChats: (limit, after) => listPendingChats(pendingChatsStatement, limit, after),
  };
}

export function suppressPendingLearning(db: DatabaseSync): void {
  db.exec(SQL_SUPPRESS_PENDING);
}
