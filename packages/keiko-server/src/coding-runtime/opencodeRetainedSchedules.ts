import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";

import {
  RETAINED_SCHEDULE_MAX,
  UNADMITTED_AUTOMATION_PREDICATE,
} from "./opencodeAutomationRows.js";

import {
  retainedUnderRuntime,
  type EditEntryResult,
  type RetainedSessionManifest,
  type RetainedSessionStore,
} from "./opencodeSessionRetention.js";

/**
 * The scheduled wakes a retained native session holds (#4271, ADR-0137 D10): since 2.3.1 the rows
 * of the producer's `automation` table, read and changed only through the retention store's
 * whole-entry, digest-verified `readEntry` and `editEntry`. The retention audit already admits only
 * rows of the retained session that prompt that session on a time, an interval or a cron
 * (`opencodeAutomationRows.ts`), so what is read here is what the runtime will fire at a wake.
 *
 * A change is the producer's own: pause makes an active row `paused`, delete removes the row, and
 * resume makes a paused row `active` again with its failures and retry cleared. A resumed one-shot
 * whose time has passed, and a repeating automation whose next slot has passed, fire once at the
 * next wake; the runtime then moves a repeating one to its following slot. An automation whose
 * expiry has passed is `done` instead.
 */

export type RetainedScheduleStatus = RetainedScheduleRowStatus | "removed";
/** A status the runtime's own row carries; `removed` is Keiko's, for a retired runtime's ledger. */
export type RetainedScheduleRowStatus = "active" | "paused" | "done";
export type RetainedScheduleCadence = "at" | "every" | "cron" | "other";
export type RetainedScheduleAction = "pause" | "resume" | "delete";

export const RETAINED_SCHEDULE_ACTIONS: readonly RetainedScheduleAction[] = [
  "pause",
  "resume",
  "delete",
];

/** The longest cadence text and name shown; the audit bounds the stored values already. */
const CADENCE_MAX_CHARS = 128;
const NAME_MAX_CHARS = 256;
const SCHEDULE_COLUMNS =
  "id, name, status, trigger, action, next_due_at, retry_at, run_count, failures";
// The live read is synchronous on a request, so it never waits for the runtime's write lock: any
// wait would stall every request and stream of the server. A locked read fails at once and the
// listing shows the retained copy instead.
const LIVE_READ_BUSY_TIMEOUT_MS = 0;

export interface RetainedSchedule {
  readonly id: string;
  readonly name?: string | undefined;
  readonly status: RetainedScheduleStatus;
  readonly cadence: RetainedScheduleCadence;
  /** The cadence as the model wrote it (`30 minutes`, a cron line, a time); absent when unknown. */
  readonly cadenceText?: string | undefined;
  /** When the runtime fires it next: its due time, or its retry time when that is later. */
  readonly dueAtMs?: number | undefined;
  readonly runCount: number;
  readonly failures: number;
  /** The prompt the runtime posts when it fires; server-side only, it never leaves for the UI. */
  readonly prompt?: string | undefined;
  /** The narrowest mode a run that held the schedule was in; a wake never exceeds it. */
  readonly consentMode: CodingWorkbenchMode;
}

export interface RetainedTaskSchedules {
  readonly taskId: string;
  readonly sessionId: string;
  readonly retainedAtMs: number;
  readonly retainedByRunId?: string | undefined;
  readonly schedules: readonly RetainedSchedule[];
}

interface ScheduleRow {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly status?: unknown;
  readonly trigger?: unknown;
  readonly action?: unknown;
  readonly next_due_at?: unknown;
  readonly retry_at?: unknown;
  readonly run_count?: unknown;
  readonly failures?: unknown;
}

function hasScheduleTable(database: DatabaseSync): boolean {
  return (
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'automation'")
      .get() !== undefined
  );
}

function integer(value: unknown): number | undefined {
  const number = typeof value === "bigint" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) ? number : undefined;
}

/** The largest distance from the epoch a JavaScript date can hold, in milliseconds. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** A time column as a date can hold it; any other value is no time at all, never a throw. */
function timeOf(value: unknown): number | undefined {
  const time = integer(value);
  return time !== undefined && Math.abs(time) <= MAX_DATE_MS ? time : undefined;
}

function parsedObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const CADENCES = new Set<RetainedScheduleCadence>(["at", "every", "cron"]);

function cadenceOf(trigger: Record<string, unknown> | undefined): {
  readonly cadence: RetainedScheduleCadence;
  readonly cadenceText?: string;
} {
  const type = trigger?.type;
  if (typeof type !== "string" || !CADENCES.has(type as RetainedScheduleCadence)) {
    return { cadence: "other" };
  }
  const text = cadenceTextOf(trigger?.[type]);
  return {
    cadence: type as RetainedScheduleCadence,
    ...(text === undefined ? {} : { cadenceText: text.slice(0, CADENCE_MAX_CHARS) }),
  };
}

/**
 * The cadence as the runtime stored it. A number is a time; one outside the range a date can hold
 * (the column is model and runtime data) has no text rather than throwing `RangeError`, which would
 * otherwise stop every listing and every wake (#4271 audit).
 */
function cadenceTextOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function statusOf(value: unknown): RetainedScheduleRowStatus | undefined {
  return value === "active" || value === "paused" || value === "done" ? value : undefined;
}

function dueAt(row: ScheduleRow): number | undefined {
  // A due time a date cannot hold never wakes the task: it fails closed instead of throwing.
  const due = timeOf(row.next_due_at);
  if (due === undefined) return undefined;
  const retry = timeOf(row.retry_at);
  return retry !== undefined && retry > due ? retry : due;
}

function nameField(row: ScheduleRow): Pick<RetainedSchedule, "name"> {
  return typeof row.name === "string" && row.name.trim() !== ""
    ? { name: row.name.slice(0, NAME_MAX_CHARS) }
    : {};
}

function promptField(row: ScheduleRow): Pick<RetainedSchedule, "prompt"> {
  const action = parsedObject(row.action);
  const prompt = action?.type === "prompt" ? action.prompt : undefined;
  return typeof prompt === "string" && prompt.trim() !== "" ? { prompt } : {};
}

// A schedule the ledger does not name was never consented to in any mode but the narrowest.
function consentOf(
  id: string,
  manifest: Pick<RetainedSessionManifest, "scheduleModes">,
): CodingWorkbenchMode {
  const modes = manifest.scheduleModes;
  return (
    (modes !== undefined && Object.hasOwn(modes, id) ? modes[id] : undefined) ?? "governed-assist"
  );
}

function scheduleOf(
  row: ScheduleRow,
  manifest: Pick<RetainedSessionManifest, "scheduleModes">,
): RetainedSchedule | undefined {
  const status = statusOf(row.status);
  if (typeof row.id !== "string" || status === undefined) return undefined;
  const due = dueAt(row);
  return {
    id: row.id,
    ...nameField(row),
    status,
    ...cadenceOf(parsedObject(row.trigger)),
    ...(status === "active" && due !== undefined ? { dueAtMs: due } : {}),
    runCount: integer(row.run_count) ?? 0,
    failures: integer(row.failures) ?? 0,
    ...promptField(row),
    consentMode: consentOf(row.id, manifest),
  };
}

function readSchedules(
  database: DatabaseSync,
  manifest: RetainedSessionManifest,
): readonly RetainedSchedule[] {
  if (!hasScheduleTable(database)) return [];
  const rows = database
    .prepare(
      `SELECT ${SCHEDULE_COLUMNS} FROM automation WHERE session_id = ? ORDER BY time_created, id`,
    )
    .all(manifest.sessionId) as readonly ScheduleRow[];
  const schedules: RetainedSchedule[] = [];
  for (const row of rows) {
    const schedule = scheduleOf(row, manifest);
    if (schedule !== undefined) schedules.push(schedule);
  }
  return schedules;
}

/**
 * The schedules in the live database of a run that holds its task's session: running, or held for
 * undo after it settled. The task's retained copy is then the one from before that run, so a
 * listing reads these rows instead; they reach the retained entry when the run leaves it. Only rows
 * the retention audit would admit are read (`UNADMITTED_AUTOMATION_PREDICATE`), at most as many as
 * a retained copy may carry. No consent ledger names them yet, so each carries the narrowest mode;
 * a wake never starts from this read. Read-only: the runtime may be writing the database.
 * `undefined` when the run has no database.
 */
export function listLiveSchedules(
  path: string,
  sessionId: string,
): readonly RetainedSchedule[] | undefined {
  // No database is no live state (a run being disposed has just retained it): the entry is current.
  // A file removed between this check and the open fails the read, which shows the entry as well.
  if (!existsSync(path)) return undefined;
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec(`PRAGMA busy_timeout = ${String(LIVE_READ_BUSY_TIMEOUT_MS)}`);
    if (!hasScheduleTable(database)) return [];
    const rows = database
      .prepare(
        `SELECT ${SCHEDULE_COLUMNS} FROM automation WHERE NOT (${UNADMITTED_AUTOMATION_PREDICATE}) ORDER BY time_created, id LIMIT ${String(RETAINED_SCHEDULE_MAX)}`,
      )
      .all(sessionId, sessionId) as readonly ScheduleRow[];
    return rows.flatMap((row) => scheduleOf(row, {}) ?? []);
  } finally {
    database.close();
  }
}

/**
 * An entry retained under another OpenCode version ({@link retainedUnderRuntime}: the exact
 * activated version, so a signed update from A to B counts as another version) is refused at the
 * task's next run (`version-changed`) and its database is never opened by the runtime Keiko runs
 * now (#4546). Its schedules can therefore never wake the task, and a wake never reaches the
 * checkout that would remove the entry (#4698 review): each one the consent ledger names is listed as
 * removed, without its prompt, name or cadence, and no wake is ever due for it.
 */
function removedSchedules(manifest: RetainedSessionManifest): readonly RetainedSchedule[] {
  const modes = manifest.scheduleModes ?? {};
  return Object.keys(modes)
    .sort(compareIds)
    .map((id) => ({
      id,
      status: "removed",
      cadence: "other",
      runCount: 0,
      failures: 0,
      consentMode: consentOf(id, manifest),
    }));
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function schedulesOf(
  database: DatabaseSync,
  manifest: RetainedSessionManifest,
  runtimeVersion: string | undefined,
): readonly RetainedSchedule[] {
  if (manifest.scheduleModes === undefined) return [];
  if (!retainedUnderRuntime(manifest, runtimeVersion)) return removedSchedules(manifest);
  return readSchedules(database, manifest);
}

/**
 * The task's retained schedules; `undefined` when the task has no whole entry. An entry whose
 * manifest names no schedule is not opened.
 */
export function listRetainedSchedules(
  store: Pick<RetainedSessionStore, "readEntry">,
  taskId: string,
  runtimeVersion: string | undefined,
): RetainedTaskSchedules | undefined {
  return store.readEntry(taskId, (database, manifest) => ({
    taskId,
    sessionId: manifest.sessionId,
    retainedAtMs: manifest.retainedAtMs,
    ...(manifest.retainedByRunId === undefined
      ? {}
      : { retainedByRunId: manifest.retainedByRunId }),
    schedules: schedulesOf(database, manifest, runtimeVersion),
  }));
}

/** Whether a task's manifest says it holds schedules, without opening its database. */
export function retainedScheduleCount(
  store: Pick<RetainedSessionStore, "readEntry">,
  taskId: string,
): number {
  return (
    store.readEntry(taskId, (_database, manifest) =>
      manifest.scheduleModes === undefined ? 0 : Object.keys(manifest.scheduleModes).length,
    ) ?? 0
  );
}

/** Moving a task does not move its active schedules' consent to another branch. */
export function hasActiveRetainedSchedule(
  store: Pick<RetainedSessionStore, "readEntry">,
  taskId: string,
): boolean {
  return (
    store.readEntry(
      taskId,
      (database, manifest) =>
        hasScheduleTable(database) &&
        database
          .prepare("SELECT 1 FROM automation WHERE session_id = ? AND status = 'active' LIMIT 1")
          .get(manifest.sessionId) !== undefined,
      true,
    ) === true
  );
}

export type RetainedScheduleControlResult =
  | { readonly ok: true; readonly status: RetainedScheduleRowStatus | "deleted" }
  | {
      readonly ok: false;
      readonly reason:
        | "not-found"
        | "not-applicable"
        | "no-retained-state"
        | "integrity-failed"
        | "schema-unknown";
    };

type EditOutcome =
  | { readonly kind: "changed"; readonly status: RetainedScheduleRowStatus | "deleted" }
  | { readonly kind: "not-found" }
  | { readonly kind: "not-applicable" };

interface ControlRow {
  readonly status?: unknown;
  readonly expires_at?: unknown;
}

function finished(row: ControlRow, nowMs: number): boolean {
  const expiresAt = integer(row.expires_at);
  return expiresAt !== undefined && expiresAt <= nowMs;
}

function applyControl(
  database: DatabaseSync,
  sessionId: string,
  scheduleId: string,
  action: RetainedScheduleAction,
  nowMs: number,
): EditOutcome {
  database.exec("PRAGMA busy_timeout = 5000");
  if (!hasScheduleTable(database)) return { kind: "not-found" };
  const row = database
    .prepare("SELECT status, expires_at FROM automation WHERE id = ? AND session_id = ?")
    .get(scheduleId, sessionId) as ControlRow | undefined;
  if (row === undefined) return { kind: "not-found" };
  if (action === "delete") {
    database
      .prepare("DELETE FROM automation WHERE id = ? AND session_id = ?")
      .run(scheduleId, sessionId);
    return { kind: "changed", status: "deleted" };
  }
  if (action === "pause") {
    if (row.status !== "active") return { kind: "not-applicable" };
    database
      .prepare("UPDATE automation SET status = 'paused', time_updated = ? WHERE id = ?")
      .run(nowMs, scheduleId);
    return { kind: "changed", status: "paused" };
  }
  if (row.status !== "paused") return { kind: "not-applicable" };
  const status: RetainedScheduleRowStatus = finished(row, nowMs) ? "done" : "active";
  database
    .prepare(
      "UPDATE automation SET status = ?, failures = 0, retry_at = NULL, time_updated = ? WHERE id = ?",
    )
    .run(status, nowMs, scheduleId);
  return { kind: "changed", status };
}

function controlRefusal(
  status: unknown,
  action: RetainedScheduleAction,
): "not-found" | "not-applicable" | undefined {
  if (status === undefined) return "not-found";
  if (action === "pause" && status !== "active") return "not-applicable";
  if (action === "resume" && status !== "paused") return "not-applicable";
  return undefined;
}

/**
 * Pauses, resumes or deletes one schedule of the task's retained session. A change the row does not
 * admit is refused before the entry is touched; the edit itself checks the row again.
 */
export function controlRetainedSchedule(
  store: Pick<RetainedSessionStore, "readEntry" | "editEntry">,
  taskId: string,
  scheduleId: string,
  action: RetainedScheduleAction,
  nowMs: number,
  runtimeVersion: string | undefined,
): RetainedScheduleControlResult {
  // An entry of another runtime lists its schedules as removed, so none of them can be changed.
  const current = store.readEntry(taskId, (database, manifest) => ({
    sessionId: manifest.sessionId,
    status:
      retainedUnderRuntime(manifest, runtimeVersion) && hasScheduleTable(database)
        ? (
            database
              .prepare("SELECT status FROM automation WHERE id = ? AND session_id = ?")
              .get(scheduleId, manifest.sessionId) as { readonly status?: unknown } | undefined
          )?.status
        : undefined,
  }));
  if (current === undefined) return { ok: false, reason: "no-retained-state" };
  const refusal = controlRefusal(current.status, action);
  if (refusal !== undefined) return { ok: false, reason: refusal };
  const edited: EditEntryResult<EditOutcome> = store.editEntry(taskId, (database) =>
    applyControl(database, current.sessionId, scheduleId, action, nowMs),
  );
  if (!edited.ok) return edited;
  const outcome = edited.value;
  if (outcome.kind === "changed") return { ok: true, status: outcome.status };
  return { ok: false, reason: outcome.kind };
}
