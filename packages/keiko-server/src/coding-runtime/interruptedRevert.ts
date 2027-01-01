import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { errorKindOf, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type {
  CodingWorkbenchRuntimeInterruptedRevert,
  CodingWorkbenchRuntimeRevertAction,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  activityLogErrorKindOr,
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { correlationIdOrUnknown } from "../correlation.js";
import { describeError } from "../diagnostics-log.js";
import { processServerLogSink } from "../process-log-sink.js";
import { savePrivateJson } from "../private-json.js";

import { listedPaths, type CodingRuntimeRevertResult } from "./codingRuntimeRevert.js";
import { beginNativeRunRevert, runNativeWorkspaceWrite } from "./nativeWriteGate.js";
import { signatures } from "./opencodeRevertGuard.js";
import { writeSelection } from "./opencodeSelectiveRevert.js";

/**
 * What is left of an Undo or Restore that Keiko's own end cut off. Everything else about a revert
 * lives in memory, so without this record a crash in the middle left a project half undone and
 * nobody was told. Before the first file is written the record goes to disk, and it goes away once
 * the files settle the write. The next start reads it, compares every file with the two states the
 * record names and never guesses: a file in neither state is only named.
 *
 * The record stands beside the runs' private folders, not inside one: the disposal of a run and the
 * sweep of the next start remove those folders, and a deep Windows state keeps them elsewhere.
 */
const DIRECTORY = "open-reverts";
const RECORD_VERSION = 1;
const RECORD_NAME = /^([A-Za-z0-9_-]{1,128})\.json$/u;
const FINGERPRINT = /^(?:absent|sha256:[0-9a-f]{64})$/u;

const INTERRUPTED_REVERT_STAGES = ["found", "complete", "finished", "dropped"] as const;
const INTERRUPTED_REVERT_STEPS = ["plan", "read", "remove", "finish"] as const;
type InterruptedRevertStep = (typeof INTERRUPTED_REVERT_STEPS)[number];

const INTERRUPTED_REVERT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.revert.interrupted",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.interruptedRevert.recordInterrupted",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["undo", "restore"],
    },
    // `found` at a start, `complete` when the files show a whole write, `finished` by the person,
    // `dropped` with a run that is no longer known.
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: INTERRUPTED_REVERT_STAGES,
    },
    fileCount: { type: "integer", dataClass: "count", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-revert"],
  proofIds: ["coding-runtime.revert.interrupted.emitted-line"],
  releaseImpact: "patch",
});

const INTERRUPTED_REVERT_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.revert.interrupted-failed",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.interruptedRevert.recordInterruptedRevertFailure",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    step: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: INTERRUPTED_REVERT_STEPS,
    },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-revert"],
  proofIds: ["coding-runtime.revert.interrupted-failed.emitted-line"],
  releaseImpact: "patch",
});

/** One file of the write: its content before it, after it, and the patch between the two. */
export interface OpenRevertFile {
  readonly path: string;
  readonly before: string;
  /** Absent when nothing told what the write must leave; such a file is only ever named. */
  readonly after?: string | undefined;
  /** Takes the file from `before` to `after`; absent when Keiko could not prove one. */
  readonly patch?: string | undefined;
}

export interface OpenRevertRecord {
  readonly runId: string;
  readonly workspaceRoot: string;
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly files: readonly OpenRevertFile[];
  /** The turn staged Git paths that this write would have put back after the files. */
  readonly staged: boolean;
}

/** What a retained run needs of the records: its state, and the one way to finish. */
export interface InterruptedRevertPort {
  readonly state: (runId: string) => Promise<CodingWorkbenchRuntimeInterruptedRevert | undefined>;
  readonly finish: (
    runId: string,
    action: CodingWorkbenchRuntimeRevertAction,
    correlationId?: string,
  ) => Promise<CodingRuntimeRevertResult>;
}

export interface OpenRevertRecords extends InterruptedRevertPort {
  /** Durable once it returns. The write must not begin when it throws. */
  readonly open: (record: OpenRevertRecord) => () => void;
  /** At a start: names what an earlier process left and drops what no known run owns. */
  readonly reconcile: (known: (runId: string) => boolean) => void;
}

interface RecordContext {
  readonly directory: () => string;
  readonly activityLog: ServerLogSink | undefined;
}

export function createOpenRevertRecords(
  stateRoot: string,
  activityLog?: ServerLogSink,
): OpenRevertRecords {
  const context: RecordContext = {
    directory: (): string => {
      mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      return join(realpathSync(stateRoot), "coding-runtime", DIRECTORY);
    },
    activityLog,
  };
  return {
    open: (record) => openRecord(context, record),
    state: (runId) => interruptedState(context, runId),
    finish: (runId, action, correlationId) =>
      finishInterrupted(context, runId, action, correlationId),
    reconcile: (known): void => {
      reconcileRecords(context, known);
    },
  };
}

function recordPath(context: RecordContext, runId: string): string {
  const name = `${runId}.json`;
  if (!RECORD_NAME.test(name)) throw new TypeError("open-revert-run-id-invalid");
  return join(context.directory(), name);
}

function openRecord(context: RecordContext, record: OpenRevertRecord): () => void {
  savePrivateJson(
    recordPath(context, record.runId),
    { version: RECORD_VERSION, ...record },
    (unique) => `.open-revert.${unique}.tmp`,
  );
  return () => {
    removeRecord(context, record.runId);
  };
}

/** A record that cannot be removed only costs one more comparison: it then reads as complete. */
function removeRecord(context: RecordContext, runId: string): void {
  try {
    rmSync(recordPath(context, runId), { force: true });
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "remove", error);
  }
}

function readRecord(
  context: RecordContext,
  runId: string,
  correlationId?: string,
): OpenRevertRecord | undefined {
  try {
    const path = recordPath(context, runId);
    if (statSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isOpenRevertRecord(value) || value.runId !== runId)
      throw new TypeError("open-revert-record-invalid");
    return value;
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "read", error, correlationId);
    return undefined;
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function isOpenRevertRecord(value: unknown): value is OpenRevertRecord {
  return (
    isRecord(value) &&
    value.version === RECORD_VERSION &&
    typeof value.runId === "string" &&
    typeof value.workspaceRoot === "string" &&
    (value.action === "undo" || value.action === "restore") &&
    typeof value.staged === "boolean" &&
    Array.isArray(value.files) &&
    value.files.every(isOpenRevertFile)
  );
}

function isOpenRevertFile(value: unknown): value is OpenRevertFile {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    isFingerprint(value.before) &&
    (value.after === undefined || isFingerprint(value.after)) &&
    (value.patch === undefined || typeof value.patch === "string")
  );
}

function isFingerprint(value: unknown): boolean {
  return typeof value === "string" && FINGERPRINT.test(value);
}

interface ComparedFiles {
  /** The write reached these. */
  readonly written: readonly OpenRevertFile[];
  /** These still show the state before the write. */
  readonly outstanding: readonly OpenRevertFile[];
  /** These show neither: half written, or changed since by somebody. */
  readonly unclear: readonly OpenRevertFile[];
}

async function compareFiles(record: OpenRevertRecord): Promise<ComparedFiles> {
  const now = await signatures(
    record.workspaceRoot,
    record.files.map(({ path }) => path),
  );
  const written: OpenRevertFile[] = [];
  const outstanding: OpenRevertFile[] = [];
  const unclear: OpenRevertFile[] = [];
  record.files.forEach((file, index) => {
    const signature = now[index];
    if (signature !== undefined && signature === file.after) written.push(file);
    else if (signature === file.before) outstanding.push(file);
    else unclear.push(file);
  });
  return { written, outstanding, unclear };
}

/** Every outstanding file has a proven patch, so finishing leaves none of them behind. */
function canFinish({ outstanding }: ComparedFiles): boolean {
  return (
    outstanding.length > 0 &&
    outstanding.every(({ after, patch }) => after !== undefined && patch !== undefined)
  );
}

function named(files: readonly OpenRevertFile[]): {
  readonly count: number;
  readonly paths: readonly string[];
} {
  return { count: files.length, paths: listedPaths(files.map(({ path }) => path)) };
}

async function interruptedState(
  context: RecordContext,
  runId: string,
): Promise<CodingWorkbenchRuntimeInterruptedRevert | undefined> {
  const record = readRecord(context, runId);
  if (record === undefined) return undefined;
  try {
    // A project folder that is away now (an external drive) says nothing about its files.
    if (statSync(record.workspaceRoot, { throwIfNoEntry: false })?.isDirectory() !== true)
      return undefined;
    const compared = await compareFiles(record);
    if (compared.outstanding.length === 0 && compared.unclear.length === 0) {
      removeRecord(context, runId);
      recordInterrupted(context.activityLog, record, "complete");
      return undefined;
    }
    return {
      action: record.action,
      written: named(compared.written),
      outstanding: named(compared.outstanding),
      unclear: named(compared.unclear),
      canFinish: canFinish(compared),
      ...(record.staged ? { staged: true as const } : {}),
    };
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "read", error);
    return undefined;
  }
}

async function finishInterrupted(
  context: RecordContext,
  runId: string,
  action: CodingWorkbenchRuntimeRevertAction,
  correlationId?: string,
): Promise<CodingRuntimeRevertResult> {
  const record = readRecord(context, runId, correlationId);
  if (record?.action !== action) return { ok: false, reason: "nothing-to-undo" };
  const release = beginNativeRunRevert(record);
  if (release === undefined) return { ok: false, reason: "workspace-changed" };
  try {
    return await runNativeWorkspaceWrite(record.workspaceRoot, () =>
      writeOutstanding(context, record, correlationId),
    );
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "finish", error, correlationId);
    return { ok: false, reason: "revert-failed" };
  } finally {
    release();
  }
}

/**
 * One file at a time, each proven again right before it is written and read back after it. A
 * failure leaves the record, so the next look names what is still outstanding.
 */
async function writeOutstanding(
  context: RecordContext,
  record: OpenRevertRecord,
  correlationId: string | undefined,
): Promise<CodingRuntimeRevertResult> {
  const compared = await compareFiles(record);
  if (!canFinish(compared)) return { ok: false, reason: "workspace-changed" };
  for (const { path, before, patch } of compared.outstanding)
    writeSelection(record.workspaceRoot, patch ?? "", new Map([[path, before]]));
  const after = await compareFiles(record);
  if (after.outstanding.length > 0 || after.unclear.length > compared.unclear.length)
    throw new Error("open-revert-outcome-unproven");
  // A file in neither state may be half written, so the record goes on naming it.
  if (after.unclear.length === 0) removeRecord(context, record.runId);
  recordInterrupted(
    context.activityLog,
    { ...record, files: compared.outstanding },
    "finished",
    correlationId,
  );
  return { ok: true, fileCount: compared.outstanding.length, additions: 0, deletions: 0 };
}

function reconcileRecords(context: RecordContext, known: (runId: string) => boolean): void {
  for (const runId of recordedRuns(context)) {
    const record = readRecord(context, runId);
    if (!known(runId)) removeRecord(context, runId);
    if (record !== undefined)
      recordInterrupted(context.activityLog, record, known(runId) ? "found" : "dropped");
  }
}

function recordedRuns(context: RecordContext): readonly string[] {
  try {
    const directory = context.directory();
    if (statSync(directory, { throwIfNoEntry: false }) === undefined) return [];
    return readdirSync(directory).flatMap((name) => RECORD_NAME.exec(name)?.[1] ?? []);
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, "startup", "read", error);
    return [];
  }
}

function recordInterrupted(
  activityLog: ServerLogSink | undefined,
  record: Pick<OpenRevertRecord, "runId" | "action" | "files">,
  stage: (typeof INTERRUPTED_REVERT_STAGES)[number],
  correlationId: string = record.runId,
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      INTERRUPTED_REVERT_OPERATION,
      { level: "info", correlationId: correlationIdOrUnknown(correlationId) },
      { runId: record.runId, action: record.action, stage, fileCount: record.files.length },
    ),
  );
}

export function recordInterruptedRevertFailure(
  activityLog: ServerLogSink | undefined,
  runId: string,
  step: InterruptedRevertStep,
  error: unknown,
  correlationId: string = runId,
): void {
  const { frames, causeChain } = describeError(error);
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      INTERRUPTED_REVERT_FAILED_OPERATION,
      {
        level: "warn",
        correlationId: correlationIdOrUnknown(correlationId),
        errorKind: activityLogErrorKindOr(errorKindOf(error), "internal"),
      },
      {
        runId,
        step,
        ...(frames === undefined ? {} : { frames }),
        ...(causeChain === undefined ? {} : { causeChain }),
      },
    ),
  );
}
