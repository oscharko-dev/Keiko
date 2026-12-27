import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  CODING_TASK_EXPORT_SCHEMA,
  CODING_TASK_EXPORT_SCHEMA_VERSION,
  CODING_TASK_IMPORT_MAX_MESSAGES,
  isCodingTaskAutomaticMessageType,
  type CodingHistoryTask,
  type CodingTaskAutomaticMessageType,
  type CodingTaskImportResponse,
  type CodingTaskImportSource,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  redactAbsolutePaths,
  stripUnsafeFormatChars,
} from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import {
  codingHistoryChunkEnd,
  codingHistoryChunkSourceId,
  type CodingHistoryImportedMessage,
} from "../store/codingHistory.js";
import {
  CODING_HISTORY_TRANSFER_FIELDS,
  codingHistoryTransferLine,
  type CodingHistoryTransferInput,
} from "./codingHistoryTransferLog.js";

/**
 * The user-controlled local import of one saved task (#3904 AC4, parity S05): the counterpart of the
 * export, and of OpenCode's `session import`. The human picks a file; it becomes a new task of this
 * operator in the active workspace. Two files are read: Keiko's own task export, and the transcript
 * an earlier OpenCode release wrote with `opencode export`. The file is untrusted historical data:
 * the conversation keeps its text and declared authors. Each string is stripped of invisible format
 * characters and redacted again. The imported task has no file-supplied ids, paths, tools or settings. It has
 * no run of its own, so continuing it starts a fork that carries the conversation as context.
 */

const IMPORT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.history.import",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingTaskImport.recordImport",
  fields: {
    event: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["requested", "completed", "refused"],
    },
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["keiko-task-export", "opencode-session"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "unauthenticated",
        "unavailable",
        "no-workspace",
        "invalid-document",
        "unsupported-version",
        "too-large",
        "empty",
        "failed",
      ],
    },
    skippedMessageCount: { type: "integer", dataClass: "count", required: false },
    ...CODING_HISTORY_TRANSFER_FIELDS,
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-history-persistence"],
  proofIds: ["coding-runtime.history.import.emitted-line"],
  releaseImpact: "minor",
});

/** Why a request ended without a task; closed, and the whole of what the Activity Log says. */
export type CodingTaskImportRefusal =
  | "unauthenticated"
  | "unavailable"
  | "no-workspace"
  | "invalid-document"
  | "unsupported-version"
  | "too-large"
  | "empty"
  | "failed";

const REFUSAL_ERROR_KIND: Readonly<Record<CodingTaskImportRefusal, ActivityLogErrorKind>> = {
  unauthenticated: "authority-denied",
  unavailable: "unavailable",
  "no-workspace": "unavailable",
  "invalid-document": "invalid-request",
  "unsupported-version": "invalid-request",
  "too-large": "invalid-request",
  empty: "invalid-request",
  failed: "internal",
};

interface ImportLogInput extends CodingHistoryTransferInput<CodingTaskImportRefusal> {
  readonly source?: CodingTaskImportSource;
  readonly skippedMessageCount?: number;
}

function recordImport(
  log: ServerLogSink | undefined,
  event: "requested" | "completed" | "refused",
  input: ImportLogInput,
): void {
  const line = codingHistoryTransferLine(
    event,
    input,
    REFUSAL_ERROR_KIND,
    (input.omittedMessageCount ?? 0) > 0,
  );
  log?.write(activityLogEvent(IMPORT_OPERATION, line.envelope, line.fields));
}

/** One message of the file, before it is cleaned; `timestamp` is what the file claims. */
interface FileMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp?: number;
  readonly taskType?: CodingTaskAutomaticMessageType;
}

export type CodingTaskImportParse =
  | {
      readonly kind: "parsed";
      readonly source: CodingTaskImportSource;
      readonly title: string | undefined;
      readonly messages: readonly FileMessage[];
      /** Messages the file holds that carry no conversation text: system lines, tool-only turns. */
      readonly skipped: number;
      readonly omitted?: number;
    }
  | { readonly kind: "refused"; readonly reason: "invalid-document" | "unsupported-version" };

const INVALID = { kind: "refused", reason: "invalid-document" } as const;
// The keys Keiko's own export writes; a file with any other key was not written
// by this export and is refused rather than half-read.
const EXPORT_KEYS: ReadonlySet<string> = new Set([
  "schema",
  "schemaVersion",
  "generator",
  "exportedAt",
  "handling",
  "task",
  "messageCount",
  "omittedMessageCount",
  "truncated",
  "messages",
]);
const EXPORT_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  "index",
  "role",
  "text",
  "timestamp",
  "runId",
  "taskType",
]);
// The latest instant a JavaScript date can hold.
const MAX_INSTANT = 8.64e15;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function closedKeys(value: Readonly<Record<string, unknown>>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key));
}

function instant(value: number): number | undefined {
  // Coding History stores whole milliseconds; a file may carry fractions of one.
  const whole = Math.trunc(value);
  return Number.isFinite(whole) && whole > 0 && whole <= MAX_INSTANT ? whole : undefined;
}

function withTime(
  role: FileMessage["role"],
  text: string,
  timestamp: number | undefined,
): FileMessage {
  return { role, text, ...(timestamp === undefined ? {} : { timestamp }) };
}

// A conversation role, a system line that carries no conversation, or a malformed role.
function exportRole(role: unknown): FileMessage["role"] | "skipped" | undefined {
  if (role === "user" || role === "assistant") return role;
  return role === "system" ? "skipped" : undefined;
}

function exportInstant(timestamp: unknown): number | false | undefined {
  if (timestamp === undefined) return undefined;
  return typeof timestamp === "string" ? instant(Date.parse(timestamp)) : false;
}

function exportAuthor(
  value: unknown,
  role: ReturnType<typeof exportRole>,
  hasAuthors: boolean,
): CodingTaskAutomaticMessageType | "invalid" | undefined {
  if (value === undefined) return undefined;
  return hasAuthors && role === "user" && isCodingTaskAutomaticMessageType(value)
    ? value
    : "invalid";
}

/** One message of Keiko's export; `skipped` for a system line, `undefined` when malformed. */
function exportMessage(entry: unknown, hasAuthors: boolean): FileMessage | "skipped" | undefined {
  if (!isRecord(entry) || !closedKeys(entry, EXPORT_MESSAGE_KEYS)) return undefined;
  const { text } = entry;
  const timestamp = exportInstant(entry.timestamp);
  if (typeof text !== "string" || timestamp === false) return undefined;
  const role = exportRole(entry.role);
  const taskType = exportAuthor(entry.taskType, role, hasAuthors);
  if (role === undefined || taskType === "invalid") return undefined;
  if (role === "skipped" || text.trim().length === 0) return "skipped";
  return {
    ...withTime(role, text, timestamp),
    ...(taskType === undefined ? {} : { taskType }),
  };
}

function parseExport(document: Readonly<Record<string, unknown>>): CodingTaskImportParse {
  const { schemaVersion, omittedMessageCount, task, messages } = document;
  const hasAuthors = schemaVersion === CODING_TASK_EXPORT_SCHEMA_VERSION;
  if (schemaVersion !== 1 && !hasAuthors) return { kind: "refused", reason: "unsupported-version" };
  if (!closedKeys(document, EXPORT_KEYS) || !isRecord(task) || !Array.isArray(messages))
    return INVALID;
  if (typeof task.title !== "string") return INVALID;
  const kept: FileMessage[] = [];
  let skipped = 0;
  for (const entry of messages as readonly unknown[]) {
    const message = exportMessage(entry, hasAuthors);
    if (message === undefined) return INVALID;
    if (message === "skipped") skipped += 1;
    else kept.push(message);
  }
  return {
    kind: "parsed",
    source: "keiko-task-export",
    title: task.title,
    messages: kept,
    skipped,
    omitted: recordedOmissions(omittedMessageCount),
  };
}

function recordedOmissions(count: unknown): number {
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** The visible text of an OpenCode message: its text parts, without synthetic or ignored ones. */
function transcriptText(parts: readonly unknown[]): string | undefined {
  const texts: string[] = [];
  for (const part of parts) {
    if (!isRecord(part) || typeof part.type !== "string") return undefined;
    if (part.type !== "text" || part.synthetic === true || part.ignored === true) continue;
    if (typeof part.text !== "string") return undefined;
    texts.push(part.text);
  }
  return texts.join("\n\n");
}

function transcriptMessage(entry: unknown): FileMessage | "skipped" | undefined {
  if (!isRecord(entry) || !isRecord(entry.info) || !Array.isArray(entry.parts)) return undefined;
  const text = transcriptText(entry.parts as readonly unknown[]);
  if (text === undefined) return undefined;
  const { role, time } = entry.info;
  if ((role !== "user" && role !== "assistant") || text.trim().length === 0) return "skipped";
  return withTime(role, text, transcriptInstant(time));
}

function transcriptInstant(time: unknown): number | undefined {
  return isRecord(time) && typeof time.created === "number" ? instant(time.created) : undefined;
}

function parseTranscript(document: Readonly<Record<string, unknown>>): CodingTaskImportParse {
  const { info, messages } = document;
  if (!isRecord(info) || !Array.isArray(messages)) return INVALID;
  const kept: FileMessage[] = [];
  let skipped = 0;
  for (const entry of messages as readonly unknown[]) {
    const message = transcriptMessage(entry);
    if (message === undefined) return INVALID;
    if (message === "skipped") skipped += 1;
    else kept.push(message);
  }
  const title = typeof info.title === "string" ? info.title : undefined;
  return { kind: "parsed", source: "opencode-session", title, messages: kept, skipped };
}

/** Reads a parsed file as one of the two supported documents, or refuses it whole. */
export function parseCodingTaskImport(value: unknown): CodingTaskImportParse {
  if (!isRecord(value)) return INVALID;
  if ("schema" in value)
    return value.schema === CODING_TASK_EXPORT_SCHEMA ? parseExport(value) : INVALID;
  return parseTranscript(value);
}

/** What is stored: the cleaned title and every message with text, oldest first. */
export interface CodingTaskImportTask {
  readonly title: string;
  readonly messages: readonly CodingHistoryImportedMessage[];
}

interface BuiltImport {
  readonly task: CodingTaskImportTask;
  readonly messageCount: number;
  readonly skippedAfterCleaning: number;
  readonly redacted: number;
}

const TITLE_MAX_CHARS = 100;
const FALLBACK_TITLE = "Imported task";

function cleaner(redactText: (value: string) => string): (value: string) => string {
  return (value) => redactAbsolutePaths(redactText(stripUnsafeFormatChars(value)));
}

/** One display line of at most 100 UTF-16 units that ends on a whole character. */
function importedTitle(title: string | undefined, clean: (value: string) => string): string {
  const line = clean(title ?? "")
    .replaceAll(/\s+/gu, " ")
    .trim();
  let end = Math.min(line.length, TITLE_MAX_CHARS);
  if (end < line.length && (line.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1;
  const bounded = line.slice(0, end).trim();
  return bounded.length > 0 ? bounded : FALLBACK_TITLE;
}

/** A message longer than one stored message is kept whole as consecutive stored messages. */
function chunked(
  message: FileMessage,
  text: string,
  index: number,
): readonly CodingHistoryImportedMessage[] {
  const chunks: CodingHistoryImportedMessage[] = [];
  const sourceId = `imported-${String(index)}`;
  for (let offset = 0; offset < text.length;) {
    const end = codingHistoryChunkEnd(text, offset);
    chunks.push({
      role: message.role,
      sourceId: codingHistoryChunkSourceId(sourceId, offset),
      content: text.slice(offset, end),
      ...(message.taskType === undefined ? {} : { taskType: message.taskType }),
    });
    offset = end;
  }
  return chunks;
}

/**
 * Coding History lists a task's messages by time, so a file's times are kept only as a
 * non-decreasing sequence no later than now; a message without one takes its predecessor's.
 */
function ordered(
  messages: readonly {
    readonly message: FileMessage;
    readonly stored: CodingHistoryImportedMessage;
  }[],
  now: number,
): readonly CodingHistoryImportedMessage[] {
  const first = messages.find(({ message }) => message.timestamp !== undefined)?.message.timestamp;
  if (first === undefined) return messages.map(({ stored }) => stored);
  let running = Math.min(first, now);
  return messages.map(({ message, stored }) => {
    running = Math.min(Math.max(running, message.timestamp ?? running), now);
    return { ...stored, timestamp: running };
  });
}

function buildImport(
  parsed: Extract<CodingTaskImportParse, { kind: "parsed" }>,
  redactText: (value: string) => string,
  now: number,
): BuiltImport {
  const clean = cleaner(redactText);
  let redacted = 0;
  let messageCount = 0;
  const stored = parsed.messages.flatMap((message, index) => {
    const text = clean(message.text);
    if (text !== message.text) redacted += 1;
    if (text.trim().length === 0) return [];
    messageCount += 1;
    return chunked(message, text, index).map((chunk) => ({ message, stored: chunk }));
  });
  return {
    task: { title: importedTitle(parsed.title, clean), messages: ordered(stored, now) },
    messageCount,
    skippedAfterCleaning: parsed.messages.length - messageCount,
    redacted,
  };
}

export type CodingTaskImportBody =
  { readonly kind: "read"; readonly text: string } | { readonly kind: "too-large" };

/** Where the task goes; resolved by the caller before the file is read. */
export type CodingTaskImportTarget =
  ((task: CodingTaskImportTask) => CodingHistoryTask) | "unavailable" | "no-workspace";

export interface CodingTaskImportPorts {
  readonly target: CodingTaskImportTarget;
  readonly readBody: () => Promise<CodingTaskImportBody>;
  /** The product's evidence redactor: built-in secret shapes plus the live configured literals. */
  readonly redactText: (value: string) => string;
  readonly now: () => number;
}

export interface CodingTaskImportRequest {
  readonly correlationId: string;
  /** False when the caller holds no valid app session; the file is then never read. */
  readonly authenticated: boolean;
}

export type CodingTaskImportResult =
  | { readonly kind: "imported"; readonly response: CodingTaskImportResponse }
  | { readonly kind: "refused"; readonly reason: CodingTaskImportRefusal };

function recordRefusal(
  log: ServerLogSink | undefined,
  request: CodingTaskImportRequest,
  reason: CodingTaskImportRefusal,
  extra: Partial<ImportLogInput> = {},
): CodingTaskImportResult {
  recordImport(log, "refused", { correlationId: request.correlationId, reason, ...extra });
  return { kind: "refused", reason };
}

async function importFile(
  log: ServerLogSink | undefined,
  request: CodingTaskImportRequest,
  ports: CodingTaskImportPorts,
  store: (task: CodingTaskImportTask) => CodingHistoryTask,
): Promise<CodingTaskImportResult> {
  const body = await ports.readBody();
  if (body.kind === "too-large") return recordRefusal(log, request, "too-large");
  const byteCount = Buffer.byteLength(body.text);
  let value: unknown;
  try {
    value = JSON.parse(body.text) as unknown;
  } catch {
    // A file that is not JSON is an invalid document.
    return recordRefusal(log, request, INVALID.reason, { byteCount });
  }
  const parsed = parseCodingTaskImport(value);
  if (parsed.kind === "refused") return recordRefusal(log, request, parsed.reason, { byteCount });
  const { source } = parsed;
  // Refused before anything is cleaned or stored.
  if (parsed.messages.length > CODING_TASK_IMPORT_MAX_MESSAGES)
    return recordRefusal(log, request, "too-large", {
      source,
      byteCount,
      messageCount: parsed.messages.length,
    });
  const built = buildImport(parsed, ports.redactText, ports.now());
  const skippedMessageCount = parsed.skipped + built.skippedAfterCleaning;
  if (built.task.messages.length === 0)
    return recordRefusal(log, request, "empty", {
      source,
      byteCount,
      skippedMessageCount,
    });
  const task = store(built.task);
  const counts = {
    messageCount: built.messageCount,
    omittedMessageCount: parsed.omitted ?? 0,
    skippedMessageCount,
  };
  recordImport(log, "completed", {
    correlationId: request.correlationId,
    source,
    conversationId: task.id,
    ...counts,
    redactedMessageCount: built.redacted,
    byteCount,
  });
  return { kind: "imported", response: { task, source, ...counts } };
}

/**
 * Runs one import request end to end and records it: a `requested` line first, then exactly one
 * `completed` or `refused` line under the same correlation id. Nothing is read before the caller
 * proved an app session and a workspace to import into.
 */
export async function runCodingTaskImport(
  log: ServerLogSink | undefined,
  request: CodingTaskImportRequest,
  ports: CodingTaskImportPorts,
): Promise<CodingTaskImportResult> {
  recordImport(log, "requested", { correlationId: request.correlationId });
  if (!request.authenticated) return recordRefusal(log, request, "unauthenticated");
  const { target } = ports;
  if (typeof target === "string") return recordRefusal(log, request, target);
  try {
    return await importFile(log, request, ports, target);
  } catch (error) {
    return recordRefusal(log, request, "failed", { error });
  }
}
