import { ERASED_CHAT_IDS } from "./chatErasure.js";
import { CHAT_CUT_ANSWERS_COLUMN } from "./chatCutAnswers.js";
import { decodeStoredDocumentContext, encodeStoredDocumentContext } from "./chatDocumentContext.js";
import { projectChatToolMutationHistory } from "./chatToolMutationProjection.js";
import { decodeChatToolTranscriptForHistory, withChatCutAnswers } from "./chatToolTranscript.js";
import { listedTurnImages } from "./chatTurnImages.js";
// ADR-0013 — chat_messages CRUD. shortResult is redacted+truncated to ≤ MAX_SHORT_RESULT before persist.
// Issue #66 adds:
//   - `cancelled` to the accepted workflow status set (parity with src/ui/runs.ts RunStatus).
//   - `task_type` column read/write so non-workflow runs (verify/explain-plan) can be labelled.
//   - updateMessage(): partial PATCH on the row, re-using the existing redact+truncate path.

import type { DatabaseSync, StatementSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ChatMessageAttachmentWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { validateKnowledgePodRetrievalActivity } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-retrieval-activity";
import { deepRedactStrings } from "@oscharko-dev/keiko-security";
import { contentFreeErrorClass, emitServerDiagnostic } from "../diagnostics-log.js";
import type {
  ChatAssistantResponseVersion,
  ChatMessage,
  ChatRole,
  ChatTurnState,
  GroundedAnswer,
  NewChatMessage,
  StoredPdfCitationPreviewCitation,
  UiStoreFactoryOptions,
  UpdateChatMessagePatch,
  WorkflowStatus,
  GatewayHistoryVisitor,
  ChatMessagePage,
  CutQuestion,
} from "./types.js";
import { invalidRequest, notFound, UiStoreError } from "./errors.js";

const MAX_SHORT_RESULT = 200;
const MAX_TASK_TYPE = 64;
// Constrained to a-z, digits, and a single inner `-` so the label remains URL-safe and survives
// a SQL round-trip. Identical to the rule the BFF descriptors use for taskType identifiers.
const TASK_TYPE_RE = /^[a-z][a-z0-9-]*$/;

const ROLES: ReadonlySet<ChatRole> = new Set(["user", "assistant", "system"]);
const STATUSES: ReadonlySet<WorkflowStatus> = new Set([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

interface MessageRow {
  readonly id: string;
  readonly chat_id: string;
  readonly role: string;
  readonly content: string;
  readonly timestamp: number;
  readonly run_id: string | null;
  readonly workflow_id: string | null;
  readonly workflow_status: string | null;
  readonly short_result: string | null;
  readonly task_type: string | null;
  readonly grounded_answer_json: string | null;
  readonly grounded_preview_citations_json: string | null;
  readonly client_turn_id: string | null;
  readonly client_turn_state: string | null;
  readonly client_turn_content_digest: string | null;
  readonly assistant_response_versions_json: string | null;
  readonly tool_transcript_json: string | null;
  readonly cut_answers_json: string;
  readonly document_context_json: string | null;
  readonly turn_images_json: string | null;
}

const MAX_ASSISTANT_RESPONSE_VERSIONS = 50;

function isResponseVersion(
  value: unknown,
  expectedVersion: number,
): value is ChatAssistantResponseVersion {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const expectedSupersedes = expectedVersion === 1 ? undefined : expectedVersion - 1;
  return (
    candidate.version === expectedVersion &&
    typeof candidate.content === "string" &&
    candidate.content.length > 0 &&
    typeof candidate.timestamp === "number" &&
    Number.isFinite(candidate.timestamp) &&
    candidate.supersedesVersion === expectedSupersedes
  );
}

function isAssistantResponseVersionChain(
  row: MessageRow,
  value: unknown,
): value is ChatAssistantResponseVersion[] {
  return (
    row.role === "assistant" &&
    Array.isArray(value) &&
    value.length >= 2 &&
    value.length <= MAX_ASSISTANT_RESPONSE_VERSIONS &&
    value.every((candidate, index) => isResponseVersion(candidate, index + 1))
  );
}

function parseAssistantResponseVersions(
  row: MessageRow,
): readonly ChatAssistantResponseVersion[] | undefined {
  const raw = row.assistant_response_versions_json;
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new UiStoreError("INTERNAL", "Stored assistant response versions are invalid.", 500);
  }
  if (!isAssistantResponseVersionChain(row, parsed)) {
    throw new UiStoreError("INTERNAL", "Stored assistant response versions are invalid.", 500);
  }
  const current = parsed.at(-1);
  if (current?.content !== row.content || current.timestamp !== row.timestamp) {
    throw new UiStoreError("INTERNAL", "Stored assistant response versions are inconsistent.", 500);
  }
  return parsed;
}

function parseGroundedAnswer(raw: string | null): GroundedAnswer | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new UiStoreError("INTERNAL", "Stored grounded answer metadata is invalid.", 500);
  }
  assertGroundedAnswerRetrievalActivity(
    parsed,
    () =>
      new UiStoreError("INTERNAL", "Stored grounded answer retrieval activity is invalid.", 500),
  );
  return parsed as GroundedAnswer;
}

function parseGroundedPreviewCitations(
  raw: string | null,
): readonly StoredPdfCitationPreviewCitation[] | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as readonly StoredPdfCitationPreviewCitation[];
  } catch (error) {
    // Previously this silently dropped a corrupted stored citation row: the caller got back
    // `undefined` with no trace anywhere that the row was malformed. Log a content-free
    // diagnostic (error CLASS only — never the row itself, which can carry document text) noting
    // the drop, then keep failing open: a stored preview annotation is not worth turning an
    // otherwise-successful message read into a 500.
    emitServerDiagnostic(undefined, {
      correlationId: randomUUID(),
      timestamp: new Date().toISOString(),
      operation: "store.messages.grounded-preview-citations.read",
      source: "store.messages.parse-grounded-preview-citations",
      errorClass: contentFreeErrorClass(error),
      message: "grounded-preview-citations-row-dropped",
    });
    return undefined;
  }
}

// What the person sent with the question. A damaged image row costs its cards, never the reading of
// the conversation; answering the question again still fails closed on it (`readTurnImages`).
function sentAttachments(
  row: MessageRow,
  documents: ChatMessage["documentContext"],
): ChatMessage["attachments"] {
  const images = listedTurnImages(row.turn_images_json);
  if (images === undefined) reportDroppedTurnImages();
  const attachments: readonly ChatMessageAttachmentWire[] = [
    ...(images ?? []),
    ...(documents ?? []).map(
      ({ id, displayName, sizeBytes, truncated }): ChatMessageAttachmentWire => ({
        id,
        kind: "document",
        name: displayName,
        sizeBytes,
        ...(truncated ? { truncated } : {}),
      }),
    ),
  ];
  return attachments.length === 0 ? undefined : attachments;
}

function reportDroppedTurnImages(): void {
  emitServerDiagnostic(undefined, {
    correlationId: randomUUID(),
    timestamp: new Date().toISOString(),
    operation: "store.messages.turn-images.read",
    source: "store.messages.sent-attachments",
    errorClass: "StoredTurnImagesInvalid",
    message: "turn-images-row-dropped",
  });
}

export function checkpointedAnswer(db: DatabaseSync, id: string): string {
  return db
    .prepare(`SELECT content FROM chat_answer_chunks WHERE user_id = ? ORDER BY sequence`)
    .all(id)
    .map((chunk) => chunk.content)
    .join("");
}

// Reuse the admitted question's chunks without growing every primary key.
export const INTERRUPTED_ID_PREFIX = "interrupted-";
function publishedContent(db: DatabaseSync, row: MessageRow): string {
  if (row.role !== "assistant" || row.content !== "…" || !row.id.startsWith(INTERRUPTED_ID_PREFIX))
    return row.content;
  return checkpointedAnswer(db, row.id.slice(INTERRUPTED_ID_PREFIX.length)) || row.content;
}

function rowToMessage(db: DatabaseSync, row: MessageRow): ChatMessage {
  const history = decodeChatToolTranscriptForHistory(row.tool_transcript_json, {
    messageId: row.id,
    chatId: row.chat_id,
  });
  const groundedAnswer = parseGroundedAnswer(row.grounded_answer_json);
  const turnState = parseClientTurnState(row.client_turn_state);
  const responseVersions = parseAssistantResponseVersions(row);
  const currentResponse = responseVersions?.at(-1);
  const documentContext = decodeStoredDocumentContext(row.document_context_json, row.role);
  const message: ChatMessage = {
    id: row.id,
    chatId: row.chat_id,
    role: row.role as ChatRole,
    content: publishedContent(db, row),
    timestamp: row.timestamp,
    canonicalTurnRef: row.client_turn_id ?? undefined,
    turnState,
    responseVersion: currentResponse?.version,
    supersedesResponseVersion: currentResponse?.supersedesVersion,
    responseVersions,
    runId: row.run_id ?? undefined,
    workflowId: row.workflow_id ?? undefined,
    workflowStatus: (row.workflow_status ?? undefined) as WorkflowStatus | undefined,
    shortResult: row.short_result ?? undefined,
    taskType: row.task_type ?? undefined,
    groundedAnswer,
    documentContext,
    attachments: sentAttachments(row, documentContext),
    // Only user turns have cut records, so the column reads as empty on any other row.
    toolTranscript: withChatCutAnswers(row.cut_answers_json, history.transcript),
  };
  return projectChatToolMutationHistory(
    db,
    message,
    history.operationBindings,
    history.sourceDigests,
    history.nativeArgumentsDigests,
  );
}

const COLUMNS =
  "id, chat_id, role, content, timestamp, run_id, workflow_id, workflow_status, short_result, task_type, grounded_answer_json, grounded_preview_citations_json, client_turn_id, client_turn_state, client_turn_content_digest, assistant_response_versions_json, tool_transcript_json, document_context_json, turn_images_json, " +
  CHAT_CUT_ANSWERS_COLUMN;

const SQL_LIST = `SELECT ${COLUMNS} FROM chat_messages WHERE chat_id = ? ORDER BY timestamp ASC, rowid ASC`;
const SQL_LIST_LIMITED = `
SELECT ${COLUMNS}
FROM (
  SELECT rowid AS __rowid, ${COLUMNS}
  FROM chat_messages
  WHERE chat_id = ?
  ORDER BY timestamp DESC, rowid DESC
  LIMIT ?
)
ORDER BY timestamp ASC, __rowid ASC`;
const GATEWAY_SCAN_PAGE_SIZE = 128;
const SQL_LIST_GATEWAY_PAGE = `
SELECT rowid AS __rowid, ${COLUMNS}
FROM chat_messages
WHERE chat_id = ?
ORDER BY timestamp DESC, rowid DESC
LIMIT ?`;
const SQL_LIST_GATEWAY_PAGE_BEFORE = `
SELECT rowid AS __rowid, ${COLUMNS}
FROM chat_messages
WHERE chat_id = ?
  AND (timestamp < ? OR (timestamp = ? AND rowid < ?))
ORDER BY timestamp DESC, rowid DESC
LIMIT ?`;
const SQL_LIST_CUT_QUESTIONS = `
SELECT id, ${CHAT_CUT_ANSWERS_COLUMN}
FROM chat_messages
WHERE chat_id = ? AND role = 'user'
  AND EXISTS (SELECT 1 FROM chat_answer_cuts WHERE message_id = chat_messages.id)
  AND (timestamp, rowid) < (SELECT timestamp, rowid FROM chat_messages WHERE id = ? AND chat_id = ?)
ORDER BY timestamp ASC, rowid ASC`;
const SQL_LIST_PREFIX_LIMITED = `${SQL_LIST} LIMIT ?`;
const SQL_COUNT = "SELECT COUNT(*) AS count FROM chat_messages WHERE chat_id = ?";
const SQL_LATEST_MESSAGE_ID = `
  SELECT id
  FROM chat_messages
  WHERE chat_id = ?
  ORDER BY timestamp DESC, rowid DESC
  LIMIT 1
`;
const SQL_LATEST_DIALOGUE_MESSAGE_ID = `
  SELECT id FROM chat_messages
  WHERE chat_id = ? AND role IN ('user', 'assistant')
  ORDER BY timestamp DESC, rowid DESC
  LIMIT 1
`;
const SQL_FIND_BY_ID = `SELECT ${COLUMNS} FROM chat_messages WHERE id = ? AND chat_id NOT IN ${ERASED_CHAT_IDS} LIMIT 1`;
const SQL_FIND_BY_CLIENT_TURN = `
  SELECT ${COLUMNS}
  FROM chat_messages
  WHERE chat_id = ? AND client_turn_id = ? AND role IN ('user', 'assistant')
  ORDER BY timestamp ASC, rowid ASC
`;
const SQL_CHAT_EXISTS = "SELECT 1 FROM chats WHERE id = ?";
const SQL_VERSION_ASSISTANT_CONTENT = `
  UPDATE chat_messages
  SET content = ?, timestamp = ?, assistant_response_versions_json = ?
  WHERE id = ? AND role = 'assistant'
  RETURNING ${COLUMNS}
`;
const SQL_INSERT = `
INSERT INTO chat_messages
  (id, chat_id, role, content, timestamp, run_id, workflow_id, workflow_status, short_result, task_type, grounded_answer_json, grounded_preview_citations_json, client_turn_id, client_turn_state, client_turn_content_digest, document_context_json)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING ${COLUMNS}
`;

function validateTaskType(value: string): void {
  if (value.length === 0 || value.length > MAX_TASK_TYPE || !TASK_TYPE_RE.test(value)) {
    throw invalidRequest("Invalid taskType.");
  }
}

function hasRunSummaryFields(msg: NewChatMessage): boolean {
  return (
    msg.runId !== undefined ||
    msg.workflowId !== undefined ||
    msg.workflowStatus !== undefined ||
    msg.shortResult !== undefined ||
    msg.taskType !== undefined
  );
}

function validateRunIdentifiers(msg: NewChatMessage): void {
  if (msg.runId?.length === 0) {
    throw invalidRequest("runId is required for run summaries.");
  }
  if (msg.workflowId?.length === 0) {
    throw invalidRequest("workflowId must be non-empty.");
  }
}

function validateRunSummaryScope(msg: NewChatMessage): void {
  if (hasRunSummaryFields(msg) && (msg.role !== "system" || msg.runId === undefined)) {
    throw invalidRequest("Run summary fields require a system message with runId.");
  }
  if (msg.groundedAnswer !== undefined && msg.role !== "assistant") {
    throw invalidRequest("Grounded answer metadata requires an assistant message.");
  }
}

export function validateMessage(msg: NewChatMessage): void {
  if (!ROLES.has(msg.role)) throw invalidRequest("Invalid role.");
  if (msg.content.length === 0) throw invalidRequest("Content is required.");
  validateRunIdentifiers(msg);
  validateRunSummaryScope(msg);
  if (msg.workflowStatus !== undefined && !STATUSES.has(msg.workflowStatus)) {
    throw invalidRequest("Invalid workflowStatus.");
  }
  if (msg.taskType !== undefined) validateTaskType(msg.taskType);
}

export function isLatestChatMessage(
  db: DatabaseSync,
  chatId: string,
  messageId: string,
  scope: "all" | "dialogue" = "all",
): boolean {
  const sql = scope === "dialogue" ? SQL_LATEST_DIALOGUE_MESSAGE_ID : SQL_LATEST_MESSAGE_ID;
  const row = db.prepare(sql).get(chatId) as unknown as { readonly id: string } | undefined;
  return row?.id === messageId;
}

export interface ClientTurnOwner {
  readonly clientTurnId: string;
  readonly state: ClientTurnRecord["state"];
  readonly userMessage: ChatMessage;
}

export function findClientTurnOwner(
  db: DatabaseSync,
  userMessageId: string,
): ClientTurnOwner | undefined {
  const row = db
    .prepare(
      `
        SELECT ${COLUMNS}
        FROM chat_messages
        WHERE id = ? AND role = 'user' AND client_turn_id IS NOT NULL
        LIMIT 1
      `,
    )
    .get(userMessageId) as unknown as MessageRow | undefined;
  if (typeof row?.client_turn_id !== "string") return undefined;
  return {
    clientTurnId: row.client_turn_id,
    state: parseClientTurnState(row.client_turn_state),
    userMessage: rowToMessage(db, row),
  };
}

function processShortResult(
  raw: string | undefined,
  redactString: (s: string) => string,
): string | null {
  if (raw === undefined) return null;
  const redacted = redactString(raw);
  return redacted.length > MAX_SHORT_RESULT ? redacted.slice(0, MAX_SHORT_RESULT) : redacted;
}

function processGroundedAnswer(
  raw: GroundedAnswer | undefined,
  redactString: (s: string) => string,
): string | null {
  if (raw === undefined) return null;
  assertGroundedAnswerRetrievalActivity(raw, () =>
    invalidRequest("Grounded answer retrieval activity is invalid."),
  );
  // The memory result of the turn holds memory text. It belongs to the live response only: a
  // memory the person deletes must leave no copy in a chat row (#4215).
  const { memory: _liveMemoryResult, ...storable } = raw;
  const redacted = JSON.stringify(
    deepRedactStrings(storable, redactString, { keepFixedValues: true }),
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(redacted) as unknown;
  } catch {
    throw invalidRequest("Grounded answer metadata is invalid.");
  }
  assertGroundedAnswerRetrievalActivity(parsed, () =>
    invalidRequest("Grounded answer retrieval activity is invalid."),
  );
  return redacted;
}

function assertGroundedAnswerRetrievalActivity(
  value: unknown,
  errorFactory: () => UiStoreError,
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw errorFactory();
  }
  const activity = (value as { readonly retrievalActivity?: unknown }).retrievalActivity;
  if (activity === undefined) return;
  const validation = validateKnowledgePodRetrievalActivity(activity);
  if (!validation.ok) throw errorFactory();
}

function processGroundedPreviewCitations(
  raw: readonly StoredPdfCitationPreviewCitation[] | undefined,
): string | null {
  if (raw === undefined) return null;
  const json = JSON.stringify(raw);
  try {
    JSON.parse(json);
  } catch {
    throw invalidRequest("Grounded preview citation metadata is invalid.");
  }
  return json;
}

export function listMessages(db: DatabaseSync, chatId: string): readonly ChatMessage[] {
  return (db.prepare(SQL_LIST).all(chatId) as unknown as MessageRow[]).map((row) =>
    rowToMessage(db, row),
  );
}

function requireMessageLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw invalidRequest("limit must be a positive integer.");
  }
}

export function listMessagesLimited(
  db: DatabaseSync,
  chatId: string,
  limit: number,
): readonly ChatMessage[] {
  requireMessageLimit(limit);
  return (db.prepare(SQL_LIST_LIMITED).all(chatId, limit) as unknown as MessageRow[]).map((row) =>
    rowToMessage(db, row),
  );
}

/** The newest rows before an optional message in this conversation, in chronological order. */
export function listRecentMessageRows(
  db: DatabaseSync,
  chatId: string,
  limit: number,
  beforeMessageId: string | undefined,
): readonly ChatMessage[] | undefined {
  if (beforeMessageId === undefined) {
    return listMessagesLimited(db, chatId, limit);
  }
  requireMessageLimit(limit);
  const anchor = db
    .prepare("SELECT timestamp, rowid FROM chat_messages WHERE id = ? AND chat_id = ?")
    .get(beforeMessageId, chatId);
  if (typeof anchor?.timestamp !== "number" || typeof anchor.rowid !== "number") return undefined;
  const rows = db
    .prepare(SQL_LIST_GATEWAY_PAGE_BEFORE)
    .all(
      chatId,
      anchor.timestamp,
      anchor.timestamp,
      anchor.rowid,
      limit,
    ) as unknown as MessageRow[];
  rows.reverse();
  return rows.map((row) => rowToMessage(db, row));
}

/** The questions before a row that record an answer of theirs as cut, oldest first. */
export function listCutQuestions(
  db: DatabaseSync,
  chatId: string,
  beforeId: string,
): readonly CutQuestion[] {
  const rows = db.prepare(SQL_LIST_CUT_QUESTIONS).all(chatId, beforeId, chatId);
  return (rows as unknown as Pick<MessageRow, "id" | "cut_answers_json">[]).map((row) => ({
    id: row.id,
    cutAnswers: withChatCutAnswers(row.cut_answers_json, undefined)?.cutAnswers ?? [],
  }));
}

/**
 * One page of a conversation, oldest row first: the newest rows, or those before `beforeId`.
 * `earlierCursor` names the oldest row read whenever the conversation goes back further. The page is
 * absent when `beforeId` names no row of this chat.
 */
export function listMessagePage(
  db: DatabaseSync,
  chatId: string,
  limit: number,
  beforeId?: string,
): ChatMessagePage | undefined {
  if (beforeId === undefined) {
    return messagePage(listMessagesLimited(db, chatId, limit + 1), limit);
  }
  const rows = listRecentMessageRows(db, chatId, limit + 1, beforeId);
  return rows === undefined ? undefined : messagePage(rows, limit);
}

/** The one extra row that was read only shows whether anything lies before the page. */
function messagePage(rows: readonly ChatMessage[], limit: number): ChatMessagePage {
  if (rows.length <= limit) return { messages: rows };
  const messages = rows.slice(-limit);
  const oldest = messages[0];
  return { messages, ...(oldest === undefined ? {} : { earlierCursor: oldest.id }) };
}

export function listMessagesPrefixLimited(
  db: DatabaseSync,
  chatId: string,
  limit: number,
): readonly ChatMessage[] {
  requireMessageLimit(limit);
  return (db.prepare(SQL_LIST_PREFIX_LIMITED).all(chatId, limit) as unknown as MessageRow[]).map(
    (row) => rowToMessage(db, row),
  );
}

export function countMessages(db: DatabaseSync, chatId: string): number {
  const row = db.prepare(SQL_COUNT).get(chatId) as { count?: unknown } | undefined;
  return typeof row?.count === "number" ? row.count : 0;
}

export function findMessageById(db: DatabaseSync, id: string): ChatMessage | undefined {
  const row = db.prepare(SQL_FIND_BY_ID).get(id) as unknown as MessageRow | undefined;
  return row === undefined ? undefined : rowToMessage(db, row);
}

/** The legacy transcript groups an assistant under the nearest preceding user in its Chat. */
export function precedingUserForChatResponse(
  db: DatabaseSync,
  chatId: string,
  assistantId: string,
  originalTimestamp: number,
): string | undefined {
  const row = db
    .prepare(
      `
    SELECT id FROM chat_messages
    WHERE chat_id = ? AND role = 'user'
      AND (timestamp, rowid) < (?, (SELECT rowid FROM chat_messages WHERE id = ? AND chat_id = ?))
    ORDER BY timestamp DESC, rowid DESC
    LIMIT 1
  `,
    )
    .get(chatId, originalTimestamp, assistantId, chatId);
  return typeof row?.id === "string" ? row.id : undefined;
}

export interface ClientTurnRecord {
  readonly userMessage?: ChatMessage | undefined;
  readonly assistantMessage?: ChatMessage | undefined;
  readonly state?: ChatTurnState | undefined;
  readonly contentDigest?: string | undefined;
}

function parseClientTurnState(value: string | null): ClientTurnRecord["state"] {
  if (value === null) return undefined;
  if (value === "pending" || value === "completed" || value === "failed" || value === "cancelled") {
    return value;
  }
  throw new UiStoreError("INTERNAL", "Stored client turn state is invalid.", 500);
}

export function findClientTurn(
  db: DatabaseSync,
  chatId: string,
  clientTurnId: string,
): ClientTurnRecord {
  const rows = db
    .prepare(SQL_FIND_BY_CLIENT_TURN)
    .all(chatId, clientTurnId) as unknown as MessageRow[];
  const userRow = rows.find((row) => row.role === "user");
  const assistantRow = rows.find((row) => row.role === "assistant");
  return {
    ...(userRow === undefined ? {} : { userMessage: rowToMessage(db, userRow) }),
    ...(assistantRow === undefined ? {} : { assistantMessage: rowToMessage(db, assistantRow) }),
    ...(userRow === undefined ? {} : { state: parseClientTurnState(userRow.client_turn_state) }),
    ...(userRow?.client_turn_content_digest === null || userRow === undefined
      ? {}
      : { contentDigest: userRow.client_turn_content_digest }),
  };
}

export function linkAssistantToClientTurn(
  db: DatabaseSync,
  chatId: string,
  assistantMessageId: string,
  clientTurnId: string,
): void {
  const linked = db
    .prepare(
      `
        UPDATE chat_messages
        SET client_turn_id = ?
        WHERE id = ? AND chat_id = ? AND role = 'assistant' AND client_turn_id IS NULL
      `,
    )
    .run(clientTurnId, assistantMessageId, chatId);
  if (linked.changes !== 1) throw notFound("Message");
  const completed = db
    .prepare(
      `
        UPDATE chat_messages
        SET client_turn_state = 'completed'
        WHERE chat_id = ? AND client_turn_id = ? AND role = 'user'
          AND client_turn_state = 'pending'
      `,
    )
    .run(chatId, clientTurnId);
  if (completed.changes !== 1) throw notFound("Message");
}

export function markClientTurnState(
  db: DatabaseSync,
  chatId: string,
  clientTurnId: string,
  from: ChatTurnState,
  to: ChatTurnState,
): boolean {
  const result = db
    .prepare(
      `
        UPDATE chat_messages
        SET client_turn_state = ?
        WHERE chat_id = ? AND client_turn_id = ? AND role = 'user'
          AND client_turn_state = ?
      `,
    )
    .run(to, chatId, clientTurnId, from);
  return result.changes === 1;
}

interface GatewayMessageRow extends MessageRow {
  readonly __rowid: number;
}

interface GatewayScanCursor {
  readonly timestamp: number;
  readonly rowid: number;
}

interface GatewayScanState {
  legacyAssistant: GatewayMessageRow | undefined;
}

function listGatewayScanPage(
  db: DatabaseSync,
  chatId: string,
  cursor: GatewayScanCursor | undefined,
): readonly GatewayMessageRow[] {
  if (cursor === undefined) {
    return db
      .prepare(SQL_LIST_GATEWAY_PAGE)
      .all(chatId, GATEWAY_SCAN_PAGE_SIZE) as unknown as GatewayMessageRow[];
  }
  return db
    .prepare(SQL_LIST_GATEWAY_PAGE_BEFORE)
    .all(
      chatId,
      cursor.timestamp,
      cursor.timestamp,
      cursor.rowid,
      GATEWAY_SCAN_PAGE_SIZE,
    ) as unknown as GatewayMessageRow[];
}

function canonicalGatewayUnit(
  assistantStatement: StatementSync,
  row: GatewayMessageRow,
  currentUserMessageId: string,
): readonly GatewayMessageRow[] {
  if (row.role !== "user") return [];
  if (row.client_turn_state !== "completed") return row.id === currentUserMessageId ? [row] : [];
  const assistant = assistantStatement.get(row.chat_id, row.client_turn_id) as unknown as
    GatewayMessageRow | undefined;
  return assistant === undefined ? [] : [row, assistant];
}

function legacyGatewayUnit(
  state: GatewayScanState,
  row: GatewayMessageRow,
  currentUserMessageId: string,
): readonly GatewayMessageRow[] {
  if (row.role === "assistant") {
    state.legacyAssistant = row.client_turn_state === null ? row : undefined;
    return [];
  }
  if (row.role !== "user") return [];
  const assistant = state.legacyAssistant;
  state.legacyAssistant = undefined;
  if (assistant !== undefined) return [row, assistant];
  return row.id === currentUserMessageId ? [row] : [];
}

function gatewayAssistantStatement(db: DatabaseSync): StatementSync {
  return db.prepare(`SELECT ${COLUMNS}, rowid AS __rowid FROM chat_messages
    WHERE chat_id = ? AND client_turn_id = ? AND role = 'assistant'
      AND client_turn_state IS NULL LIMIT 1`);
}

// Visit by the user row's stable chronological anchor. Looking up canonical partners by their
// indexed turn id avoids retaining unbounded orphan maps and handles regenerated/skewed timestamps.
function visitGatewayRows(
  db: DatabaseSync,
  chatId: string,
  currentUserMessageId: string,
  visit: (unit: readonly GatewayMessageRow[]) => boolean | undefined,
): void {
  const state: GatewayScanState = { legacyAssistant: undefined };
  const assistant = gatewayAssistantStatement(db);
  let cursor: GatewayScanCursor | undefined;
  for (;;) {
    const page = listGatewayScanPage(db, chatId, cursor);
    for (const row of page) {
      const unit =
        row.client_turn_id === null
          ? legacyGatewayUnit(state, row, currentUserMessageId)
          : canonicalGatewayUnit(assistant, row, currentUserMessageId);
      if (unit.length > 0 && visit(unit) === false) return;
    }
    const oldest = page.at(-1);
    if (oldest === undefined || page.length < GATEWAY_SCAN_PAGE_SIZE) return;
    cursor = { timestamp: oldest.timestamp, rowid: oldest.__rowid };
  }
}

function compareGatewayRows(left: GatewayMessageRow, right: GatewayMessageRow): number {
  return left.timestamp - right.timestamp || left.__rowid - right.__rowid;
}

function compareGatewayUnits(
  left: readonly GatewayMessageRow[],
  right: readonly GatewayMessageRow[],
): number {
  const leftAnchor = left.at(0);
  const rightAnchor = right.at(0);
  if (leftAnchor === undefined || rightAnchor === undefined) return left.length - right.length;
  return compareGatewayRows(leftAnchor, rightAnchor);
}

function selectGatewayUnits(
  units: readonly (readonly GatewayMessageRow[])[],
  limit: number,
  currentUserMessageId: string,
): readonly GatewayMessageRow[] {
  const newestFirst = [...units];
  newestFirst.sort((left, right): number => -compareGatewayUnits(left, right));
  const selected: GatewayMessageRow[][] = [];
  const mandatory = newestFirst.find((unit): boolean =>
    unit.some((row): boolean => row.id === currentUserMessageId),
  );
  let selectedCount = 0;
  if (mandatory !== undefined && mandatory.length <= limit) {
    selected.push([...mandatory]);
    selectedCount = mandatory.length;
  }
  for (const unit of newestFirst) {
    if (unit === mandatory) continue;
    if (unit.length > limit - selectedCount) break;
    selected.push([...unit]);
    selectedCount += unit.length;
    if (selectedCount === limit) break;
  }
  selected.sort(compareGatewayUnits);
  return selected.flat();
}

function collectGatewayRows(
  db: DatabaseSync,
  chatId: string,
  currentUserMessageId: string,
  limit: number,
): readonly GatewayMessageRow[] {
  const units: (readonly GatewayMessageRow[])[] = [];
  let count = 0;
  let currentFound = currentUserMessageId.length === 0;
  visitGatewayRows(db, chatId, currentUserMessageId, (unit) => {
    const mandatory = unit.some((row) => row.id === currentUserMessageId);
    if (count < limit || mandatory) units.push(unit);
    count += unit.length;
    currentFound ||= mandatory;
    return count < limit || !currentFound;
  });
  return selectGatewayUnits(units, limit, currentUserMessageId);
}

export function listGatewayMessagesLimited(
  db: DatabaseSync,
  chatId: string,
  currentUserMessageId: string,
  limit: number,
): readonly ChatMessage[] {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw invalidRequest("limit must be a positive integer.");
  }
  return collectGatewayRows(db, chatId, currentUserMessageId, limit).map((row) =>
    rowToMessage(db, row),
  );
}

export function visitGatewayMessageUnits(
  db: DatabaseSync,
  chatId: string,
  currentUserMessageId: string,
  visit: GatewayHistoryVisitor,
): void {
  visitGatewayRows(db, chatId, currentUserMessageId, (unit) => {
    const anchor = unit.at(0);
    return anchor === undefined
      ? undefined
      : visit(
          unit.map((row) => rowToMessage(db, row)),
          {
            timestamp: anchor.timestamp,
            rowid: anchor.__rowid,
          },
        );
  });
}

function legacyNeighborQuery(
  columns: string,
  anchor: readonly [string, string, string],
  direction: "ASC" | "DESC",
): string {
  const comparison = direction === "ASC" ? ">" : "<";
  return `SELECT ${columns} FROM chat_messages n
    WHERE n.chat_id = ${anchor[0]} AND n.client_turn_id IS NULL AND n.role IN ('user', 'assistant')
      AND (n.timestamp ${comparison} ${anchor[1]} OR (n.timestamp = ${anchor[1]} AND n.rowid ${comparison} ${anchor[2]}))
    ORDER BY n.timestamp ${direction}, n.rowid ${direction} LIMIT 1`;
}

/** Admission prefilter keeps ineligible rows from spending the bounded index-candidate budget. */
export function gatewaySearchAdmissionSql(): string {
  const anchor = ["m.chat_id", "m.timestamp", "m.rowid"] as const;
  return `((m.client_turn_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM chat_messages u WHERE u.chat_id = m.chat_id AND u.client_turn_id = m.client_turn_id
      AND u.role = 'user' AND u.client_turn_state = 'completed'
      AND EXISTS (SELECT 1 FROM chat_messages a WHERE a.chat_id = u.chat_id
        AND a.client_turn_id = u.client_turn_id AND a.role = 'assistant'
        AND a.client_turn_state IS NULL)))
    OR (m.client_turn_id IS NULL AND m.client_turn_state IS NULL AND (
      (m.role = 'user' AND 'assistant' = (${legacyNeighborQuery("CASE WHEN n.client_turn_state IS NULL THEN n.role END", anchor, "ASC")}))
      OR (m.role = 'assistant' AND 'user' = (${legacyNeighborQuery("role", anchor, "DESC")})))))`;
}

function legacySearchUnit(db: DatabaseSync, row: GatewayMessageRow): readonly GatewayMessageRow[] {
  if (row.client_turn_state !== null) return [];
  const following = row.role === "user";
  const neighbor = db
    .prepare(
      legacyNeighborQuery(
        `${COLUMNS}, rowid AS __rowid`,
        [":chatId", ":at", ":rowid"],
        following ? "ASC" : "DESC",
      ),
    )
    .get({ ":chatId": row.chat_id, ":at": row.timestamp, ":rowid": row.__rowid }) as unknown as
    GatewayMessageRow | undefined;
  if (following && neighbor?.role === "assistant" && neighbor.client_turn_state === null)
    return [row, neighbor];
  return !following && neighbor?.role === "user" ? [neighbor, row] : [];
}

function searchUnit(db: DatabaseSync, row: GatewayMessageRow): readonly GatewayMessageRow[] {
  if (row.role !== "user" && row.role !== "assistant") return [];
  if (row.client_turn_id === null) return legacySearchUnit(db, row);
  const user =
    row.role === "user"
      ? row
      : (db
          .prepare(
            `SELECT ${COLUMNS}, rowid AS __rowid
    FROM chat_messages WHERE chat_id = ? AND client_turn_id = ? AND role = 'user' LIMIT 1`,
          )
          .get(row.chat_id, row.client_turn_id) as unknown as GatewayMessageRow | undefined);
  if (user === undefined) return [];
  return canonicalGatewayUnit(gatewayAssistantStatement(db), user, "");
}

/** Resolve bounded index hits through the same completed-turn admission as ordinary history. */
export function visitGatewaySearchCandidates(
  db: DatabaseSync,
  chatId: string,
  rowids: readonly number[],
  visit: GatewayHistoryVisitor,
): { readonly eligibleUnits: number; readonly visitStopped: boolean } {
  const find = db.prepare(`SELECT ${COLUMNS}, rowid AS __rowid FROM chat_messages
    WHERE chat_id = ? AND rowid = ?`);
  const seen = new Set<number>();
  let eligibleUnits = 0;
  for (const rowid of rowids) {
    const row = find.get(chatId, rowid) as unknown as GatewayMessageRow | undefined;
    const unit = row === undefined ? [] : searchUnit(db, row);
    const anchor = unit.at(0);
    if (anchor === undefined || seen.has(anchor.__rowid)) continue;
    seen.add(anchor.__rowid);
    eligibleUnits++;
    if (
      visit(
        unit.map((message) => rowToMessage(db, message)),
        {
          timestamp: anchor.timestamp,
          rowid: anchor.__rowid,
        },
      ) === false
    )
      return { eligibleUnits, visitStopped: true };
  }
  return { eligibleUnits, visitStopped: false };
}

export function chatHistoryRevision(db: DatabaseSync, chatId: string): number {
  const row = db.prepare("SELECT history_revision FROM chats WHERE id = ?").get(chatId);
  if (typeof row?.history_revision !== "number") throw notFound("Chat");
  return row.history_revision;
}

export function recoverInterruptedClientTurns(db: DatabaseSync): void {
  db.prepare(
    `
      UPDATE chat_messages
      SET client_turn_state = 'failed'
      WHERE role = 'user' AND client_turn_id IS NOT NULL AND client_turn_state = 'pending'
    `,
  ).run();
}

type MessageRedactors = Required<
  Pick<UiStoreFactoryOptions, "redactString" | "redactContentString">
>;

type InsertMessage = (
  id: string,
  msg: NewChatMessage,
  clientTurnId?: string,
  clientTurnState?: ChatTurnState,
  clientTurnContentDigest?: string,
) => ChatMessage;

/** Inserts messages one after another with statements prepared once, for a batch of any length. */
export function messageInserter(db: DatabaseSync, redactors: MessageRedactors): InsertMessage {
  const chatExists = db.prepare(SQL_CHAT_EXISTS);
  const insert = db.prepare(SQL_INSERT);
  return (id, msg, clientTurnId, clientTurnState, clientTurnContentDigest) => {
    validateMessage(msg);
    if (chatExists.get(msg.chatId) === undefined) throw notFound("Chat");
    const shortResult = processShortResult(msg.shortResult, redactors.redactString);
    const groundedAnswer = processGroundedAnswer(msg.groundedAnswer, redactors.redactContentString);
    const groundedPreviewCitations = null;
    const row = insert.get(
      id,
      msg.chatId,
      msg.role,
      msg.content,
      msg.timestamp,
      msg.runId ?? null,
      msg.workflowId ?? null,
      msg.workflowStatus ?? null,
      shortResult,
      msg.taskType ?? null,
      groundedAnswer,
      groundedPreviewCitations,
      clientTurnId ?? null,
      clientTurnState ?? null,
      clientTurnContentDigest ?? null,
      encodeStoredDocumentContext(msg.documentContext, msg.role, redactors.redactContentString),
    ) as unknown as MessageRow;
    return rowToMessage(db, row);
  };
}

export function insertMessage(
  db: DatabaseSync,
  id: string,
  msg: NewChatMessage,
  redactors: MessageRedactors,
  clientTurnId?: string,
  clientTurnState?: ChatTurnState,
  clientTurnContentDigest?: string,
): ChatMessage {
  return messageInserter(db, redactors)(
    id,
    msg,
    clientTurnId,
    clientTurnState,
    clientTurnContentDigest,
  );
}

export function attachGroundedAnswer(
  db: DatabaseSync,
  id: string,
  answer: GroundedAnswer,
  previewCitations: readonly StoredPdfCitationPreviewCitation[] | undefined,
  redactString: (s: string) => string,
): ChatMessage {
  const groundedAnswer = processGroundedAnswer(answer, redactString);
  const groundedPreviewCitations = processGroundedPreviewCitations(previewCitations);
  const row = db
    .prepare(
      `
        UPDATE chat_messages
        SET grounded_answer_json = ?, grounded_preview_citations_json = ?
        WHERE id = ? AND role = 'assistant'
        RETURNING ${COLUMNS}
      `,
    )
    .get(groundedAnswer, groundedPreviewCitations, id) as unknown as MessageRow | undefined;
  if (row === undefined) throw notFound("Message");
  return rowToMessage(db, row);
}

export function findGroundedPreviewCitations(
  db: DatabaseSync,
  id: string,
): readonly StoredPdfCitationPreviewCitation[] | undefined {
  const row = db.prepare(SQL_FIND_BY_ID).get(id) as unknown as MessageRow | undefined;
  return row === undefined
    ? undefined
    : parseGroundedPreviewCitations(row.grounded_preview_citations_json);
}

// Issue #66 — Partial PATCH on a system run-summary message. Builds a dynamic SET clause from the
// supplied fields so absent fields are not overwritten. shortResult goes through the existing
// redact+truncate pipeline. workflowStatus and taskType are validated before SQL is built. An
// empty patch is an invalid_request — the route surface guards this earlier, but the store layer
// also fails-closed.
// A legacy turn (no clientTurnId) rejected AFTER admission has no settle surface: the ledger
// no-ops without a turn id, so the just-admitted user row must be discarded or every rejected
// request leaves an orphaned message and a retry duplicates it. The WHERE clause fails closed:
// ledger rows (client_turn_id set) and non-user rows are never deletable through this path.
const SQL_DISCARD_LEGACY_TURN_USER = `
DELETE FROM chat_messages
WHERE id = ? AND chat_id = ? AND role = 'user' AND client_turn_id IS NULL
`;

// createMessage touched chats.updated_at, and listChatsLimited orders by it — without this
// restore a REJECTED legacy request still promotes its chat to the top of history and can
// become the session-resume candidate. The restored value is the pre-admission updatedAt or
// any newer surviving message activity, whichever is later. The compare-and-set on the
// admission-time touch value makes the rollback OWNED: a concurrent accepted update (for
// example a rename while retrieval was in flight) advanced updated_at past our touch, the
// CAS misses, and that newer recency survives. Runs only when the delete actually removed
// the admitted row.
const SQL_RESTORE_CHAT_RECENCY = `
UPDATE chats
SET updated_at = MAX(?, COALESCE((SELECT MAX(timestamp) FROM chat_messages WHERE chat_id = ?), 0))
WHERE id = ? AND updated_at = ?
`;

export function discardLegacyTurnUserMessage(
  db: DatabaseSync,
  chatId: string,
  id: string,
  restoreUpdatedAtMs: number,
  expectedTouchedUpdatedAtMs: number | undefined,
): void {
  const info = db.prepare(SQL_DISCARD_LEGACY_TURN_USER).run(id, chatId);
  if (info.changes === 0 || expectedTouchedUpdatedAtMs === undefined) return;
  db.prepare(SQL_RESTORE_CHAT_RECENCY).run(
    restoreUpdatedAtMs,
    chatId,
    chatId,
    expectedTouchedUpdatedAtMs,
  );
}

export function updateMessage(
  db: DatabaseSync,
  id: string,
  patch: UpdateChatMessagePatch,
  redactString: (s: string) => string,
): ChatMessage {
  const sets: string[] = [];
  const args: (string | null)[] = [];
  if (patch.workflowStatus !== undefined) {
    if (!STATUSES.has(patch.workflowStatus)) throw invalidRequest("Invalid workflowStatus.");
    sets.push("workflow_status = ?");
    args.push(patch.workflowStatus);
  }
  if (patch.shortResult !== undefined) {
    sets.push("short_result = ?");
    args.push(processShortResult(patch.shortResult, redactString));
  }
  if (patch.taskType !== undefined) {
    validateTaskType(patch.taskType);
    sets.push("task_type = ?");
    args.push(patch.taskType);
  }
  if (sets.length === 0) {
    throw invalidRequest("PATCH body must include at least one updatable field.");
  }
  const sql = `
    UPDATE chat_messages
    SET ${sets.join(", ")}
    WHERE id = ? AND role = 'system' AND run_id IS NOT NULL AND length(run_id) > 0
    RETURNING ${COLUMNS}
  `;
  const row = db.prepare(sql).get(...args, id) as unknown as MessageRow | undefined;
  if (row === undefined) throw notFound("Message");
  return rowToMessage(db, row);
}

function initialAssistantResponseVersion(row: MessageRow): ChatAssistantResponseVersion {
  return { version: 1, content: row.content, timestamp: row.timestamp };
}

export function createAssistantResponseVersion(
  db: DatabaseSync,
  id: string,
  content: string,
  timestamp: number,
): ChatMessage {
  if (content.length === 0) throw invalidRequest("Content is required.");
  const current = db.prepare(SQL_FIND_BY_ID).get(id) as unknown as MessageRow | undefined;
  if (current?.role !== "assistant") throw notFound("Message");
  if (current.grounded_answer_json !== null) {
    throw invalidRequest("Grounded assistant responses cannot be regenerated.");
  }
  const existing = parseAssistantResponseVersions(current) ?? [
    initialAssistantResponseVersion(current),
  ];
  if (existing.length >= MAX_ASSISTANT_RESPONSE_VERSIONS) {
    throw invalidRequest("Assistant response version limit reached.");
  }
  const previous = existing.at(-1);
  if (previous === undefined) {
    throw new UiStoreError("INTERNAL", "Stored assistant response versions are invalid.", 500);
  }
  const next: ChatAssistantResponseVersion = {
    version: previous.version + 1,
    content,
    timestamp,
    supersedesVersion: previous.version,
  };
  const versions = [...existing, next];
  const updated = db
    .prepare(SQL_VERSION_ASSISTANT_CONTENT)
    .get(content, timestamp, JSON.stringify(versions), id) as unknown as MessageRow | undefined;
  if (updated === undefined) throw notFound("Message");
  return rowToMessage(db, updated);
}
