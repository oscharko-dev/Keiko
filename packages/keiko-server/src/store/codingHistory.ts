import { createHash, randomUUID } from "node:crypto";
import { withImmediateTransaction } from "./transaction.js";
import type { DatabaseSync } from "node:sqlite";
import type {
  CodingHistoryTask,
  CodingHistoryDetail,
  ChatMessage,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { UiStore } from "./types.js";
import { invalidRequest, notFound } from "./errors.js";
import {
  chatToolTranscriptOccupancy,
  type ChatToolTranscriptUpdate,
} from "./chatToolTranscript.js";

export interface CodingNativeTurn {
  readonly chatId: string;
  readonly userMessageId: string;
  readonly turnRef: string;
}
export interface CodingNativeToolTranscript {
  readonly occupancy: () => { readonly bytes: number; readonly exchangeCount: number };
  readonly capture: (
    update: Extract<ChatToolTranscriptUpdate, { kind: "captured" }>,
    correlationId: string,
  ) => void;
  /** Public pending input metadata on the actual native call; no secret value or result. */
  readonly humanInput: (
    started: Extract<ChatToolTranscriptUpdate, { kind: "started" }>,
    view: import("@oscharko-dev/keiko-contracts/runtime/atlassian-connectors").JiraHumanInputView,
    correlationId: string,
  ) => void;
}

export interface CodingHistoryCreateInput {
  readonly projectPath: string;
  readonly title: string;
  readonly modelId: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly branch: string;
  readonly operatorDigest: string;
  /** The operation's correlation id, so a registration this records joins its timeline. */
  readonly correlationId?: string | undefined;
}

export interface CodingHistoryBeginInput extends CodingHistoryCreateInput {
  readonly conversationId?: string;
  readonly runId: string;
  readonly intent: string;
  /**
   * `scheduled`: the run is a scheduled wake (#4271), and its intent is the prompt the task's model
   * scheduled, never a message the human wrote. The message is marked so it is shown as such.
   */
  readonly intentKind?: "scheduled" | undefined;
}

/** Where a fork ends in its source, as Coding History counts the source's user turns. */
export type CodingHistoryForkBoundary =
  | { readonly kind: "end" }
  | {
      readonly kind: "turn";
      /** Zero-based position of the user turn among the source's user turns. */
      readonly ordinal: number;
      /** How many user turns the source holds; a runtime holding another number cannot be aligned. */
      readonly userTurnCount: number;
    };

/** What a fork would inherit, decided before anything is created. */
export interface CodingHistoryForkPlan {
  readonly boundary: CodingHistoryForkBoundary;
  /** The source's conversation ahead of the fork point, which the new task shows as its own. */
  readonly inheritedCount: number;
  /** The conversation the source shows. */
  readonly sourceCount: number;
}

/** The workspace fields a Coding History task is scoped by. */
export interface CodingHistoryTaskScope {
  readonly projectPath: string;
  readonly workspaceId: string;
  readonly taskId: string;
  readonly branch: string;
}

export interface CodingHistoryForkSource extends CodingHistoryCreateInput {
  /** The task to fork. It must belong to the same operator, workspace, task workspace and branch. */
  readonly sourceId: string;
  /**
   * The task workspace the new task's own one was provisioned from (#3903 AC4, #3902 AC3): the
   * source may belong to it instead. Absent, the source belongs to the new task's workspace.
   */
  readonly sourceScope?: CodingHistoryTaskScope | undefined;
  /** A user message of the source to fork just before; absent forks the source as it ended. */
  readonly beforeMessageId?: string;
}

export interface CodingHistoryForkInput extends CodingHistoryForkSource {
  readonly runId: string;
  readonly intent: string;
}

export interface CodingHistoryFork extends CodingHistoryForkPlan {
  readonly task: CodingHistoryTask;
}

/** One message of an imported file, already sanitized and within the message bound. */
export interface CodingHistoryImportedMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
  /** The time the file says it was written; absent stamps it at import. */
  readonly timestamp?: number | undefined;
}

export interface CodingHistoryImportInput extends CodingHistoryCreateInput {
  readonly messages: readonly CodingHistoryImportedMessage[];
}

export interface CodingHistoryStore {
  readonly begin: (input: CodingHistoryBeginInput) => CodingHistoryTask;
  /** What a fork of the source would inherit, or `undefined` when it cannot be made. */
  readonly planFork: (input: CodingHistoryForkSource) => CodingHistoryForkPlan | undefined;
  /**
   * Begins a new task from a copy of the source's conversation ahead of the fork point, bound to a
   * run of its own that holds only the copies, then begins the given run with its intent. The
   * source is untouched.
   */
  readonly fork: (input: CodingHistoryForkInput) => CodingHistoryFork;
  readonly create: (input: CodingHistoryCreateInput) => CodingHistoryTask;
  /**
   * Creates a task from an imported file (#3904 AC4): its messages are bound to a run of its own,
   * which no runtime ever executed, so the task reads as `imported` and is continued by a fork.
   */
  readonly importTask: (input: CodingHistoryImportInput) => CodingHistoryTask;
  readonly get: (id: string, operatorDigest?: string) => CodingHistoryTask | undefined;
  readonly list: (operatorDigest: string) => readonly CodingHistoryTask[];
  readonly messagesBeforeRun: (id: string, runId: string) => readonly ChatMessage[];
  readonly detail: (id: string, operatorDigest: string) => CodingHistoryDetail | undefined;
  readonly forRun: (runId: string) => CodingHistoryTask | undefined;
  /**
   * The chats of the Coding tasks registered under the repository path: a repository's removal
   * guard, and the task chats it removes besides its ordinary chats (#4667).
   */
  readonly taskChatIdsForProject: (projectPath: string) => readonly string[];
  /**
   * The user message that carries the run's task intent: created when the run began, it holds the
   * conversation's skill selection of that moment as its immutable turn binding (#4025).
   */
  readonly intentMessageId: (runId: string) => string | undefined;
  /** Bind an accepted human turn before its native prompt is sent; retries keep the same row. */
  readonly bindNativeTurn: (runId: string, nativeMessageId: string, text: string) => string;
  readonly nativeTurn: (
    runId: string,
  ) =>
    | { readonly chatId: string; readonly userMessageId: string; readonly turnRef: string }
    | undefined;
  readonly currentNativeUserText: (runId: string) => string | undefined;
  /** Private run/turn-bound access; generic Chat methods remain unable to reach Coding rows. */
  readonly nativeToolTranscript: (
    runId: string,
    expected: CodingNativeTurn,
  ) => CodingNativeToolTranscript;
  readonly bindRun: (id: string, runId: string) => void;
  readonly update: (
    id: string,
    patch: {
      readonly title?: string;
      readonly status?: "active" | "completed";
      /** The branch the task's next message is admitted on (a governed task branch moved it). */
      readonly branch?: string;
    },
  ) => CodingHistoryTask;
  readonly upsert: (
    id: string,
    runId: string,
    sourceId: string,
    role: "user" | "assistant",
    content: string,
    origin?: CodingHistoryMessageOrigin,
  ) => boolean;
  readonly append: (
    id: string,
    runId: string,
    sourceId: string,
    role: "user" | "assistant",
    content: string,
    origin?: CodingHistoryMessageOrigin,
  ) => void;
}

/** A user message Keiko dispatched itself, kept apart from the person's own words (#4491). */
export type CodingHistoryMessageOrigin = "keiko";

interface HistoryRow {
  readonly chat_id: string;
  readonly workspace_id: string;
  readonly task_id: string;
  readonly operator_digest: string;
  readonly status: "active" | "completed";
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
/** Run ids that hold an imported file's messages; no runtime run is ever given one. */
const IMPORT_RUN_PREFIX = "import-";
export const CODING_HISTORY_MESSAGE_MAX_CHARS = 65_536;

/**
 * Where the stored message that starts at `offset` ends: at most one message's length, and never
 * between the two halves of a UTF-16 surrogate pair, so a long text splits into whole characters.
 */
export function codingHistoryChunkEnd(content: string, offset: number): number {
  const end = Math.min(content.length, offset + CODING_HISTORY_MESSAGE_MAX_CHARS);
  return (content.codePointAt(end - 1) ?? 0) > 0xffff ? end - 1 : end;
}

/**
 * The source id of the stored chunk at `offset` of one long message: the first keeps the message's
 * own id, every later one a digest of it and its offset, so offsets stay stable while it streams.
 */
export function codingHistoryChunkSourceId(messageId: string, offset: number): string {
  return offset === 0
    ? messageId
    : `${createHash("sha256").update(messageId).digest("hex")}:${String(offset)}`;
}

const CHUNK_CONTINUATION_SOURCE_ID = /^([0-9a-f]{64}):([1-9]\d*)$/u;

/** Which message a continuation chunk continues, and where; undefined for any other source id. */
interface ChunkContinuation {
  /** SHA-256 of the source id of the message's first chunk. */
  readonly sourceDigest: string;
  readonly offset: number;
}

function chunkContinuation(sourceId: unknown): ChunkContinuation | undefined {
  if (typeof sourceId !== "string") return undefined;
  const match = CHUNK_CONTINUATION_SOURCE_ID.exec(sourceId);
  const sourceDigest = match?.[1];
  const offset = match?.[2];
  return sourceDigest === undefined || offset === undefined
    ? undefined
    : { sourceDigest, offset: Number(offset) };
}

function assertId(value: string): void {
  if (!SAFE_ID.test(value)) throw invalidRequest("Invalid Coding History identity.");
}

function readTask(
  db: DatabaseSync,
  store: UiStore,
  id: string,
  operator?: string,
): CodingHistoryTask | undefined {
  const row = db
    .prepare("SELECT * FROM coding_history_tasks WHERE chat_id = ?")
    .get(id) as unknown as HistoryRow | undefined;
  if (row === undefined || (operator !== undefined && row.operator_digest !== operator))
    return undefined;
  const chat = store.findChatById(id);
  if (chat === undefined) return undefined;
  return {
    id,
    title: chat.title,
    projectPath: chat.projectPath,
    modelId: chat.selectedModel,
    branch: chat.branchLabel ?? "",
    workspaceId: row.workspace_id,
    taskId: row.task_id,
    status: row.status,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    ...latestRun(db, id),
  };
}

/**
 * The task's newest run. An imported task's only run is the synthetic one its import bound, which
 * is no run to continue, so it is named only as the task's origin (#3904 AC4).
 */
function latestRun(
  db: DatabaseSync,
  id: string,
): Pick<CodingHistoryTask, "latestRunId" | "origin" | "rollbackIncomplete"> {
  const latest = db
    .prepare(
      `SELECT r.run_id, s.rollback_incomplete FROM coding_history_runs r
       LEFT JOIN coding_runtime_snapshots s ON s.run_id = r.run_id
       WHERE r.chat_id = ? ORDER BY r.sequence DESC LIMIT 1`,
    )
    .get(id);
  if (typeof latest?.run_id !== "string") return {};
  return latest.run_id.startsWith(IMPORT_RUN_PREFIX)
    ? { origin: "imported" }
    : {
        latestRunId: latest.run_id,
        ...(latest.rollback_incomplete === 1 ? { rollbackIncomplete: true } : {}),
      };
}

function requireTask(db: DatabaseSync, store: UiStore, id: string): CodingHistoryTask {
  const task = readTask(db, store, id);
  if (task === undefined) throw notFound("Coding task");
  return task;
}

function createTask(
  db: DatabaseSync,
  store: UiStore,
  input: CodingHistoryCreateInput,
): CodingHistoryTask {
  assertId(input.workspaceId);
  assertId(input.taskId);
  if (!/^[a-f0-9]{64}$/u.test(input.operatorDigest))
    throw invalidRequest("Invalid operator identity.");
  return withImmediateTransaction(db, () => {
    // A repository registered under another spelling of its path (a symlinked parent, another
    // letter case) is the same registration: the chat belongs to the path it is registered under.
    const registered =
      store.listProjects().find((project) => project.path === input.projectPath) ??
      store.createProject(input.projectPath, undefined, input.correlationId);
    const chat = store.createChat(registered.path, input.title.trim(), input.modelId, {
      branchLabel: input.branch,
    });
    db.prepare("INSERT INTO coding_history_tasks VALUES (?, ?, ?, ?, 'active')").run(
      chat.id,
      input.workspaceId,
      input.taskId,
      input.operatorDigest,
    );
    return requireTask(db, store, chat.id);
  });
}

/** The source id of the user message a run's task intent is stored as. */
const INTENT_SOURCE_ID = "intent";
/**
 * How Coding History shows a scheduled wake's intent message (#4271): its words are the prompt the
 * task's model scheduled, not a message the operator wrote. The message is bound to its run a second
 * time under `SCHEDULED_SOURCE_ID`, and the detail reads it with this `taskType`.
 */
export const CODING_HISTORY_SCHEDULED_TASK_TYPE = "scheduled-continuation";
const SCHEDULED_SOURCE_ID = "scheduled-intent";
/**
 * How Coding History shows a turn Keiko dispatched itself (#4491): its words are Keiko's request to
 * continue the person's task, not a message the person wrote. The message is bound a second time
 * under `KEIKO_NOTE_SOURCE_PREFIX` plus its own source id, and the detail reads it with this
 * `taskType`.
 */
export const CODING_HISTORY_KEIKO_TASK_TYPE = "keiko-continuation";
const KEIKO_NOTE_SOURCE_PREFIX = "keiko-note:";

function markKeikoNote(db: DatabaseSync, runId: string, sourceId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO coding_history_message_bindings (run_id, source_id, message_id)
       SELECT run_id, ?, message_id FROM coding_history_message_bindings WHERE run_id = ? AND source_id = ?`,
  ).run(`${KEIKO_NOTE_SOURCE_PREFIX}${sourceId}`, runId, sourceId);
}

function keikoNoteMessageIds(db: DatabaseSync, chatId: string): ReadonlySet<string> {
  const rows = db
    .prepare(
      `SELECT b.message_id FROM coding_history_message_bindings b
         JOIN coding_history_runs r ON r.run_id = b.run_id
        WHERE r.chat_id = ? AND b.source_id LIKE ?`,
    )
    .all(chatId, `${KEIKO_NOTE_SOURCE_PREFIX}%`);
  return new Set(rows.map((row) => String(row.message_id)));
}

function markScheduledIntent(db: DatabaseSync, runId: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO coding_history_message_bindings (run_id, source_id, message_id)
       SELECT run_id, ?, message_id FROM coding_history_message_bindings WHERE run_id = ? AND source_id = ?`,
  ).run(SCHEDULED_SOURCE_ID, runId, INTENT_SOURCE_ID);
}

function beginTask(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  input: CodingHistoryBeginInput,
): CodingHistoryTask {
  return withImmediateTransaction(db, () => {
    const task =
      input.conversationId === undefined
        ? createTask(db, store, input)
        : readTask(db, store, input.conversationId, input.operatorDigest);
    if (task === undefined) throw notFound("Coding task");
    bindRun(db, store, task.id, input.runId, now);
    appendMessage(db, store, now, {
      id: task.id,
      runId: input.runId,
      sourceId: INTENT_SOURCE_ID,
      role: "user",
      content: input.intent,
    });
    if (input.intentKind === "scheduled") markScheduledIntent(db, input.runId);
    return requireTask(db, store, task.id);
  });
}

interface ForkSelection {
  readonly plan: CodingHistoryForkPlan;
  readonly inherited: readonly ChatMessage[];
}

function forkBoundary(
  shown: readonly ChatMessage[],
  beforeMessageId: string | undefined,
): { readonly index: number; readonly boundary: CodingHistoryForkBoundary } | undefined {
  if (beforeMessageId === undefined) return { index: shown.length, boundary: { kind: "end" } };
  const index = shown.findIndex((message) => message.id === beforeMessageId);
  if (shown[index]?.role !== "user") return undefined;
  const turns = (messages: readonly ChatMessage[]): number =>
    messages.filter((message) => message.role === "user").length;
  return {
    index,
    boundary: {
      kind: "turn",
      ordinal: turns(shown.slice(0, index)),
      userTurnCount: turns(shown),
    },
  };
}

/**
 * Decides what a fork inherits. A boundary inside the conversation needs all of it: a source whose
 * earlier messages Coding History no longer lists cannot have its user turns counted, and no turn is
 * guessed. A source of another workspace, task workspace, branch or operator is not forked.
 */
function inTaskScope(task: CodingHistoryTaskScope, scope: CodingHistoryTaskScope): boolean {
  return (
    task.workspaceId === scope.workspaceId &&
    task.taskId === scope.taskId &&
    task.branch === scope.branch &&
    task.projectPath === scope.projectPath
  );
}

function selectFork(
  db: DatabaseSync,
  store: UiStore,
  input: CodingHistoryForkSource,
): ForkSelection | undefined {
  const source = readTask(db, store, input.sourceId, input.operatorDigest);
  if (
    source === undefined ||
    !(
      inTaskScope(source, input) ||
      (input.sourceScope !== undefined && inTaskScope(source, input.sourceScope))
    )
  ) {
    return undefined;
  }
  // The conversation Coding History shows for the source: user and assistant messages, no echoes.
  const listed = store.listMessages(input.sourceId, 200);
  const echoes = repeatedIntentMessageIds(db, input.sourceId);
  const shown = listed.filter((message) => !echoes.has(message.id) && message.role !== "system");
  const truncated = store.countMessages(input.sourceId) > listed.length;
  if (truncated && input.beforeMessageId !== undefined) return undefined;
  const point = forkBoundary(shown, input.beforeMessageId);
  if (point === undefined) return undefined;
  const inherited = shown.slice(0, point.index);
  return {
    inherited,
    plan: {
      boundary: point.boundary,
      inheritedCount: inherited.length,
      sourceCount: shown.length,
    },
  };
}

/** Run id of the synthetic run that holds a fork's copied conversation, ahead of its own run. */
function inheritedRunId(runId: string): string {
  return `inherit-${runId}`;
}

function forkTask(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  input: CodingHistoryForkInput,
): CodingHistoryFork {
  return withImmediateTransaction(db, () => {
    const selection = selectFork(db, store, input);
    if (selection === undefined) throw invalidRequest("Coding task cannot be forked.");
    const task = createTask(db, store, input);
    const inheritedRun = inheritedRunId(input.runId);
    bindRun(db, store, task.id, inheritedRun, now);
    selection.inherited.forEach((message, index) => {
      appendMessage(db, store, now, {
        id: task.id,
        runId: inheritedRun,
        sourceId: `inherited-${String(index)}`,
        role: message.role === "assistant" ? "assistant" : "user",
        content: message.content,
        timestamp: message.timestamp,
      });
    });
    bindRun(db, store, task.id, input.runId, now);
    appendMessage(db, store, now, {
      id: task.id,
      runId: input.runId,
      sourceId: INTENT_SOURCE_ID,
      role: "user",
      content: input.intent,
    });
    return { task: requireTask(db, store, task.id), ...selection.plan };
  });
}

function importTask(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  input: CodingHistoryImportInput,
): CodingHistoryTask {
  return withImmediateTransaction(db, () => {
    const task = createTask(db, store, input);
    const runId = `${IMPORT_RUN_PREFIX}${randomUUID()}`;
    bindRun(db, store, task.id, runId, now);
    input.messages.forEach((message, index) => {
      appendMessage(db, store, now, {
        id: task.id,
        runId,
        sourceId: `imported-${String(index)}`,
        role: message.role,
        content: message.content,
        ...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
      });
    });
    return requireTask(db, store, task.id);
  });
}

function bindRun(
  db: DatabaseSync,
  store: UiStore,
  id: string,
  runId: string,
  now: () => number,
): void {
  assertId(runId);
  requireTask(db, store, id);
  const existing = db
    .prepare("SELECT chat_id FROM coding_history_runs WHERE run_id = ?")
    .get(runId);
  if (existing?.chat_id === id) return;
  if (existing !== undefined) throw invalidRequest("Run already belongs to another coding task.");
  withImmediateTransaction(db, () => {
    db.prepare(
      "INSERT INTO coding_history_runs (run_id, chat_id, sequence) SELECT ?, ?, COALESCE(MAX(sequence), 0) + 1 FROM coding_history_runs WHERE chat_id = ?",
    ).run(runId, id, id);
    db.prepare("UPDATE coding_history_tasks SET status = 'active' WHERE chat_id = ?").run(id);
    db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(now(), id);
  });
}

function appendMessage(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  input: {
    readonly id: string;
    readonly runId: string;
    readonly sourceId: string;
    readonly role: "user" | "assistant";
    readonly content: string;
    /** A copied message keeps the time it was written; absent stamps it now. */
    readonly timestamp?: number;
  },
): void {
  const { id, runId, sourceId, role, content } = input;
  assertId(sourceId);
  if (content.length === 0 || content.length > CODING_HISTORY_MESSAGE_MAX_CHARS)
    throw invalidRequest("Invalid coding message size.");
  const binding = db.prepare("SELECT chat_id FROM coding_history_runs WHERE run_id = ?").get(runId);
  if (binding?.chat_id !== id) throw invalidRequest("Coding task run binding mismatch.");
  withImmediateTransaction(db, () => {
    if (
      db
        .prepare("SELECT 1 FROM coding_history_message_bindings WHERE run_id = ? AND source_id = ?")
        .get(runId, sourceId) !== undefined
    )
      return;
    const message = store.createMessage({
      chatId: id,
      role,
      content,
      timestamp: input.timestamp ?? now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    db.prepare("INSERT INTO coding_history_message_bindings VALUES (?, ?, ?)").run(
      runId,
      sourceId,
      message.id,
    );
  });
}

function upsertMessage(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  input: Parameters<typeof appendMessage>[3],
): boolean {
  return withImmediateTransaction(db, () => {
    const binding = db
      .prepare(
        "SELECT message_id FROM coding_history_message_bindings WHERE run_id = ? AND source_id = ?",
      )
      .get(input.runId, input.sourceId);
    if (typeof binding?.message_id !== "string") {
      appendMessage(db, store, now, input);
      return true;
    }
    const message = store.findMessageById(binding.message_id);
    if (message?.chatId !== input.id || message.role !== input.role)
      throw invalidRequest("Coding message binding mismatch.");
    if (message.content === input.content) return false;
    if (
      !input.content.startsWith(message.content) ||
      input.content.length > CODING_HISTORY_MESSAGE_MAX_CHARS
    )
      throw invalidRequest("Coding message prefix changed.");
    db.prepare("UPDATE chat_messages SET content = ? WHERE id = ?").run(input.content, message.id);
    db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(now(), input.id);
    return true;
  });
}

/**
 * Message ids of the one user row per run that 1.1.x stored as an echo of the run's intent (#3610):
 * through 1.1.7 both capture paths stored the task prompt once more next to the intent `begin` had
 * already written. The echo is the first user row of the run, other than the intent itself, that
 * repeats the intent word for word before the model answered in that run. Reading it out keeps
 * existing histories and continuation context correct without rewriting stored rows. The same
 * words sent again after an answer, or in another run, are the operator's own message and stay.
 * Decided over every stored row of the chat, never only the newest listed window, so an answer
 * older than that window still marks its run as answered (review on #3611).
 */
function repeatedIntentMessageIds(db: DatabaseSync, id: string): ReadonlySet<string> {
  const rows = db
    .prepare(
      `SELECT echo.message_id AS message_id
         FROM coding_history_message_bindings echo
         JOIN coding_history_runs run ON run.run_id = echo.run_id
         JOIN coding_history_message_bindings intent
           ON intent.run_id = echo.run_id AND intent.source_id = 'intent'
         JOIN chat_messages echoed ON echoed.id = echo.message_id
         JOIN chat_messages stored ON stored.id = intent.message_id
        WHERE run.chat_id = ?
          AND echo.source_id NOT IN ('intent', 'scheduled-intent')
          AND echo.source_id NOT LIKE 'keiko-note:%'
          AND echo.message_id NOT IN (
            SELECT note.message_id FROM coding_history_message_bindings note
             WHERE note.source_id LIKE 'keiko-note:%'
          )
          AND echo.message_id <> intent.message_id
          AND echoed.role = 'user'
          AND stored.role = 'user'
          AND echoed.content = stored.content
          AND NOT EXISTS (
            SELECT 1
              FROM coding_history_message_bindings earlier
              JOIN chat_messages prior ON prior.id = earlier.message_id
             WHERE earlier.run_id = echo.run_id
               AND earlier.source_id NOT IN ('intent', 'scheduled-intent')
               AND earlier.source_id NOT LIKE 'keiko-note:%'
               AND (prior.timestamp < echoed.timestamp
                    OR (prior.timestamp = echoed.timestamp AND prior.rowid < echoed.rowid))
               AND ((prior.role = 'user' AND prior.content = stored.content)
                    OR (prior.role = 'assistant'
                        AND length(trim(prior.content, ' ' || char(9) || char(10) || char(13))) > 0))
          )`,
    )
    .all(id);
  return new Set(rows.map((row) => String(row.message_id)));
}

function scheduledIntentMessageIds(db: DatabaseSync, chatId: string): ReadonlySet<string> {
  const rows = db
    .prepare(
      `SELECT b.message_id FROM coding_history_message_bindings b
         JOIN coding_history_runs r ON r.run_id = b.run_id
        WHERE r.chat_id = ? AND b.source_id = ?`,
    )
    .all(chatId, SCHEDULED_SOURCE_ID);
  return new Set(rows.map((row) => String(row.message_id)));
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// A Keiko note's type wins over a scheduled continuation's, as the stored bindings name it.
function messageTaskType(
  messageId: string,
  scheduled: ReadonlySet<string>,
  keikoNotes: ReadonlySet<string>,
): { readonly taskType?: string } {
  if (keikoNotes.has(messageId)) return { taskType: CODING_HISTORY_KEIKO_TASK_TYPE };
  if (scheduled.has(messageId)) return { taskType: CODING_HISTORY_SCHEDULED_TASK_TYPE };
  return {};
}

function readDetail(
  db: DatabaseSync,
  store: UiStore,
  id: string,
  operator: string,
): CodingHistoryDetail | undefined {
  const task = readTask(db, store, id, operator);
  if (task === undefined) return undefined;
  const binding = db.prepare(
    "SELECT run_id, source_id FROM coding_history_message_bindings WHERE message_id = ?",
  );
  const listed = store.listMessages(id, 200);
  const repeated = repeatedIntentMessageIds(db, id);
  const scheduled = scheduledIntentMessageIds(db, id);
  const keikoNotes = keikoNoteMessageIds(db, id);
  const messages: CodingHistoryDetail["messages"][number][] = [];
  // The source id of the message last shown, which a continuation chunk must name as its start.
  let lastSourceId: string | undefined;
  for (const message of listed) {
    if (repeated.has(message.id)) continue;
    const row = binding.get(message.id);
    const runId = optionalString(row?.run_id);
    const continuation = chunkContinuation(row?.source_id);
    if (joinContinuation(messages, message, { runId, continuation, lastSourceId })) continue;
    lastSourceId = optionalString(row?.source_id);
    messages.push({
      ...message,
      ...(runId === undefined ? {} : { runId }),
      ...messageTaskType(message.id, scheduled, keikoNotes),
    });
  }
  return { task, messages, truncated: store.countMessages(id) > listed.length };
}

/**
 * A long message is stored as consecutive chunks (`codingHistoryChunkEnd`); the conversation shows
 * it as the one message the model wrote. A chunk joins the message before it only when that message
 * is the start the chunk's own source id names (by digest), of the same run and role, and ends
 * exactly where the chunk's offset says it starts, so a chunk whose start the listed window no
 * longer holds stays a message of its own and no chunk ever joins another message.
 */
function joinContinuation(
  messages: CodingHistoryDetail["messages"][number][],
  chunk: CodingHistoryDetail["messages"][number],
  binding: {
    readonly runId: string | undefined;
    readonly continuation: ChunkContinuation | undefined;
    readonly lastSourceId: string | undefined;
  },
): boolean {
  const previous = messages.at(-1);
  const { continuation, lastSourceId } = binding;
  if (
    continuation === undefined ||
    lastSourceId === undefined ||
    previous === undefined ||
    previous.runId !== binding.runId ||
    previous.role !== chunk.role ||
    previous.content.length !== continuation.offset ||
    createHash("sha256").update(lastSourceId).digest("hex") !== continuation.sourceDigest
  ) {
    return false;
  }
  messages[messages.length - 1] = { ...previous, content: previous.content + chunk.content };
  return true;
}

function updateTask(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  id: string,
  patch: Parameters<CodingHistoryStore["update"]>[1],
): CodingHistoryTask {
  return withImmediateTransaction(db, () => {
    requireTask(db, store, id);
    if (patch.title !== undefined) store.updateChat(id, { title: patch.title });
    if (patch.branch !== undefined) store.updateChat(id, { branchLabel: patch.branch });
    if (patch.status !== undefined)
      db.prepare("UPDATE coding_history_tasks SET status = ? WHERE chat_id = ?").run(
        patch.status,
        id,
      );
    db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(now(), id);
    return requireTask(db, store, id);
  });
}

function readIntentMessageId(db: DatabaseSync, runId: string): string | undefined {
  const row = db
    .prepare(
      "SELECT message_id FROM coding_history_message_bindings WHERE run_id = ? AND source_id = ?",
    )
    .get(runId, INTENT_SOURCE_ID);
  return typeof row?.message_id === "string" ? row.message_id : undefined;
}

function nativeTurn(db: DatabaseSync, runId: string): ReturnType<CodingHistoryStore["nativeTurn"]> {
  const row = db
    .prepare(
      "SELECT chat_id, active_user_message_id, active_native_turn_ref FROM coding_history_runs WHERE run_id=?",
    )
    .get(runId);
  return typeof row?.chat_id === "string" &&
    typeof row.active_user_message_id === "string" &&
    typeof row.active_native_turn_ref === "string"
    ? {
        chatId: row.chat_id,
        userMessageId: row.active_user_message_id,
        turnRef: row.active_native_turn_ref,
      }
    : undefined;
}

function currentNativeUserText(db: DatabaseSync, runId: string): string | undefined {
  const row = db
    .prepare(
      `SELECT message.content FROM coding_history_runs run
    JOIN chat_messages message ON message.id=run.active_user_message_id AND message.chat_id=run.chat_id
    WHERE run.run_id=? AND run.active_native_turn_ref IS NOT NULL AND message.role='user'`,
    )
    .get(runId);
  return typeof row?.content === "string" ? row.content : undefined;
}

function bindNativeTurn(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  runId: string,
  nativeMessageId: string,
  text: string,
): string {
  assertId(runId);
  assertId(nativeMessageId);
  if (!/^msg_[A-Za-z0-9_-]+$/u.test(nativeMessageId))
    throw invalidRequest("Invalid native turn identity.");
  return withImmediateTransaction(db, () => {
    const current = nativeTurn(db, runId);
    if (current?.turnRef === nativeMessageId) return current.userMessageId;
    const run = db.prepare("SELECT chat_id FROM coding_history_runs WHERE run_id=?").get(runId);
    if (typeof run?.chat_id !== "string") throw invalidRequest("Coding turn owner unavailable.");
    const prior = db
      .prepare(
        "SELECT message_id FROM coding_history_message_bindings WHERE run_id=? AND source_id=?",
      )
      .get(runId, nativeMessageId);
    if (prior !== undefined) throw invalidRequest("Coding turn already superseded.");
    const messageId = bindNativeTurnMessage(db, store, now, {
      runId,
      nativeMessageId,
      text,
      chatId: run.chat_id,
      initial: current === undefined,
    });
    db.prepare(
      "UPDATE coding_history_runs SET active_native_turn_ref=?, active_user_message_id=? WHERE run_id=?",
    ).run(nativeMessageId, messageId, runId);
    return messageId;
  });
}

function bindNativeTurnMessage(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
  input: {
    readonly runId: string;
    readonly nativeMessageId: string;
    readonly text: string;
    readonly chatId: string;
    readonly initial: boolean;
  },
): string {
  const { runId, nativeMessageId } = input;
  if (input.initial) {
    const messageId = readIntentMessageId(db, runId);
    if (messageId === undefined) throw invalidRequest("Coding intent unavailable.");
    db.prepare("INSERT INTO coding_history_message_bindings VALUES (?,?,?)").run(
      runId,
      nativeMessageId,
      messageId,
    );
    return messageId;
  }
  appendMessage(db, store, now, {
    id: input.chatId,
    runId,
    sourceId: nativeMessageId,
    role: "user",
    content: input.text,
  });
  const row = db
    .prepare(
      "SELECT message_id FROM coding_history_message_bindings WHERE run_id=? AND source_id=?",
    )
    .get(runId, nativeMessageId);
  if (typeof row?.message_id !== "string") throw invalidRequest("Coding turn message unavailable.");
  return row.message_id;
}

function nativeToolTranscript(
  db: DatabaseSync,
  store: UiStore,
  runId: string,
  expected: CodingNativeTurn,
): CodingNativeToolTranscript {
  const bound = Object.freeze({ ...expected });
  const requireBound = (): void => {
    const current = nativeTurn(db, runId);
    if (
      current?.chatId !== bound.chatId ||
      current.userMessageId !== bound.userMessageId ||
      current.turnRef !== bound.turnRef
    )
      throw invalidRequest("Coding tool result owner changed.");
    const message = db
      .prepare("SELECT 1 FROM chat_messages WHERE id=? AND chat_id=? AND role='user'")
      .get(bound.userMessageId, bound.chatId);
    if (message === undefined) throw invalidRequest("Coding tool result owner changed.");
  };
  requireBound();
  return {
    occupancy: (): ReturnType<typeof chatToolTranscriptOccupancy> => {
      requireBound();
      return chatToolTranscriptOccupancy(db, bound.userMessageId);
    },
    capture: (update, correlationId): void => {
      withImmediateTransaction(db, () => {
        requireBound();
        store.updateChatToolTranscript(bound.userMessageId, update, correlationId);
      });
    },
    humanInput: (started, view, correlationId): void => {
      withImmediateTransaction(db, () => {
        requireBound();
        if (!started.call.id.startsWith("mcp-"))
          throw invalidRequest("Invalid pending native call.");
        store.updateChatToolTranscript(bound.userMessageId, started, correlationId);
        store.updateChatToolTranscript(
          bound.userMessageId,
          { kind: "human-input", callId: started.call.id, view },
          correlationId,
        );
      });
    },
  };
}

function messagesBeforeRun(
  db: DatabaseSync,
  store: UiStore,
  id: string,
  runId: string,
): readonly ChatMessage[] {
  const ids = new Set(
    db
      .prepare("SELECT message_id FROM coding_history_message_bindings WHERE run_id = ?")
      .all(runId)
      .map((row) => row.message_id),
  );
  const repeated = repeatedIntentMessageIds(db, id);
  const listed = store.listMessages(id, 200);
  return listed.filter((message) => !ids.has(message.id) && !repeated.has(message.id));
}
function taskChatIdsForProject(db: DatabaseSync, projectPath: string): readonly string[] {
  return db
    .prepare(
      "SELECT t.chat_id AS chat_id FROM coding_history_tasks t JOIN chats c ON c.id = t.chat_id WHERE c.project_path = ? ORDER BY c.created_at",
    )
    .all(projectPath)
    .map((row) => String(row.chat_id));
}

export function createCodingHistoryStore(
  db: DatabaseSync,
  store: UiStore,
  now: () => number,
): CodingHistoryStore {
  return {
    begin: (input) => beginTask(db, store, now, input),
    planFork: (input) => selectFork(db, store, input)?.plan,
    fork: (input) => forkTask(db, store, now, input),
    create: (input) => createTask(db, store, input),
    importTask: (input) => importTask(db, store, now, input),
    get: (id, operator) => readTask(db, store, id, operator),
    list: (operator) =>
      db
        .prepare(
          "SELECT t.chat_id FROM coding_history_tasks t JOIN chats c ON c.id = t.chat_id WHERE t.operator_digest = ? ORDER BY c.updated_at DESC, c.rowid DESC LIMIT 200",
        )
        .all(operator)
        .map((row) => requireTask(db, store, String(row.chat_id))),
    messagesBeforeRun: (id, runId) => messagesBeforeRun(db, store, id, runId),
    detail: (id, operator) => readDetail(db, store, id, operator),
    forRun: (runId): CodingHistoryTask | undefined => {
      const row = db.prepare("SELECT chat_id FROM coding_history_runs WHERE run_id = ?").get(runId);
      return typeof row?.chat_id === "string" ? readTask(db, store, row.chat_id) : undefined;
    },
    taskChatIdsForProject: (projectPath) => taskChatIdsForProject(db, projectPath),
    intentMessageId: (runId) => readIntentMessageId(db, runId),
    bindNativeTurn: (runId, nativeMessageId, text) =>
      bindNativeTurn(db, store, now, runId, nativeMessageId, text),
    nativeTurn: (runId) => nativeTurn(db, runId),
    currentNativeUserText: (runId) => currentNativeUserText(db, runId),
    nativeToolTranscript: (runId, expected) => nativeToolTranscript(db, store, runId, expected),
    bindRun: (id, runId): void => {
      bindRun(db, store, id, runId, now);
    },
    update: (id, patch) => updateTask(db, store, now, id, patch),
    upsert: (id, runId, sourceId, role, content, origin): boolean => {
      const written = upsertMessage(db, store, now, { id, runId, sourceId, role, content });
      if (origin === "keiko") markKeikoNote(db, runId, sourceId);
      return written;
    },
    append: (id, runId, sourceId, role, content, origin): void => {
      appendMessage(db, store, now, { id, runId, sourceId, role, content });
      if (origin === "keiko") markKeikoNote(db, runId, sourceId);
    },
  };
}
