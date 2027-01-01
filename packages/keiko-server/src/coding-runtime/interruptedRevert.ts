import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
import {
  beginNativeRunRevert,
  nativePeerOwnsFiles,
  runNativeWorkspaceWrite,
} from "./nativeWriteGate.js";
import { READ_ATTEMPTS, READ_RETRY_MS, readSettled, signatures } from "./opencodeRevertGuard.js";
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
// What a damaged record leaves: set aside, and once the person has read of it, dismissed.
const DAMAGED_NAME = /^([A-Za-z0-9_-]{1,128})\.json(?:\.corrupt|(?:\.corrupt)?\.dismissed)$/u;
const STAGING_NAME = /^\.open-revert\..+\.tmp$/u;
const SETTLED_RECORD = JSON.stringify({ version: RECORD_VERSION, settled: true });
const FINGERPRINT = /^(?:absent|sha256:[0-9a-f]{64})$/u;

const INTERRUPTED_REVERT_STAGES = [
  "found",
  "complete",
  "finished",
  "dismissed",
  "damage-acknowledged",
  "dropped",
] as const;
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
      required: false,
      values: ["undo", "restore"],
    },
    // `found` at a start, `complete` when the files show a whole write, `finished` or
    // `dismissed` by the person, `dropped` with a run that is no longer known.
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: INTERRUPTED_REVERT_STAGES,
    },
    fileCount: { type: "integer", dataClass: "count", required: false },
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
  readonly state: (
    runId: string,
  ) => Promise<CodingWorkbenchRuntimeInterruptedRevert | "damaged" | undefined>;
  readonly finish: (
    runId: string,
    action: CodingWorkbenchRuntimeRevertAction,
    correlationId?: string,
  ) => Promise<CodingRuntimeRevertResult>;
  /** The person looked at what is left and wants to hear no more of it. */
  readonly dismiss: (runId: string, correlationId?: string) => CodingRuntimeRevertResult;
}

export interface OpenRevertRecords extends InterruptedRevertPort {
  readonly blocksStart: (owns: (runId: string) => boolean) => Promise<boolean>;
  /**
   * Durable once it returns. The write must not begin when it throws. The returned end of the record
   * says whether it is really gone.
   */
  readonly open: (record: OpenRevertRecord) => () => boolean;
  /** At a start: names what an earlier process left and drops what no known run owns. */
  readonly reconcile: (known: (runId: string) => boolean) => void;
  /** With a removed project: a record holds paths and contents, and does not outlive its run. */
  readonly prune: (known: (runId: string) => boolean) => void;
}

/** The folder a run works in, from Keiko's own records. */
type WorkspaceRootOf = (runId: string) => string | undefined;

interface RecordContext {
  readonly workspaceRootOf: WorkspaceRootOf;
  readonly directory: () => string;
  readonly activityLog: ServerLogSink | undefined;
}

export function createOpenRevertRecords(
  stateRoot: string,
  activityLog: ServerLogSink | undefined,
  workspaceRootOf: WorkspaceRootOf,
): OpenRevertRecords {
  const context: RecordContext = {
    workspaceRootOf,
    directory: (): string => {
      mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      return join(realpathSync(stateRoot), "coding-runtime", DIRECTORY);
    },
    activityLog,
  };
  return {
    blocksStart: (owns) => blocksStart(context, owns),
    open: (record) => openRecord(context, record),
    state: (runId) => interruptedState(context, runId),
    finish: (runId, action, correlationId) =>
      finishInterrupted(context, runId, action, correlationId),
    dismiss: (runId, correlationId) => dismissInterrupted(context, runId, correlationId),
    reconcile: (known): void => {
      reconcileRecords(context, known);
    },
    prune: (known): void => {
      pruneRecords(context, known);
    },
  };
}

function recordPath(context: RecordContext, runId: string): string {
  const name = `${runId}.json`;
  if (!RECORD_NAME.test(name)) throw new TypeError("open-revert-run-id-invalid");
  return join(context.directory(), name);
}

function openRecord(context: RecordContext, record: OpenRevertRecord): () => boolean {
  savePrivateJson(
    recordPath(context, record.runId),
    { version: RECORD_VERSION, ...record },
    (unique) => `.open-revert.${unique}.tmp`,
  );
  return () => removeRecord(context, record.runId);
}

/**
 * True once the record can no longer be taken for an open one. A file another program holds open may
 * refuse its removal (Windows) but still take a new content: then it says itself that it is settled.
 * Left as it was, it would call work the person kept an unfinished undo as soon as the files move on.
 */
function removeRecord(context: RecordContext, runId: string): boolean {
  try {
    rmSync(recordPath(context, runId), { force: true });
    return true;
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "remove", error);
  }
  try {
    writeFileSync(recordPath(context, runId), SETTLED_RECORD);
    return true;
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "remove", error);
    return false;
  }
}

function readRecord(
  context: RecordContext,
  runId: string,
  correlationId?: string,
  attempt = READ_ATTEMPTS,
): OpenRevertRecord | "damaged" | undefined {
  try {
    const path = recordPath(context, runId);
    if (statSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
    const text = readFileSync(path, "utf8");
    if (text === SETTLED_RECORD) {
      removeRecord(context, runId);
      return undefined;
    }
    return parsedRecord(text, runId) ?? setAside(path);
  } catch (error) {
    const named = RECORD_NAME.test(`${runId}.json`);
    // One line for one look: a read that is tried again has not failed yet.
    if (!named || attempt >= READ_ATTEMPTS || damaged(context, runId))
      recordInterruptedRevertFailure(context.activityLog, runId, "read", error, correlationId);
    return named ? "damaged" : undefined;
  }
}

function parsedRecord(text: string, runId: string): OpenRevertRecord | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isOpenRevertRecord(value) && value.runId === runId ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** A damaged record is kept under another name, so it is reported once and nothing is lost. */
function setAside(path: string): never {
  renameSync(path, `${path}.corrupt`);
  throw new TypeError("open-revert-record-invalid");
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

type FinishableFile = OpenRevertFile & { readonly after: string; readonly patch: string };

function isFinishable(file: OpenRevertFile): file is FinishableFile {
  return file.after !== undefined && file.patch !== undefined;
}

interface ComparedFiles {
  /** The write reached these. */
  readonly written: readonly OpenRevertFile[];
  /** These still show the state before the write, and Keiko can write them. */
  readonly outstanding: readonly FinishableFile[];
  /** These do too, but nothing proves that Keiko would write them right. */
  readonly byHand: readonly OpenRevertFile[];
  /** These show neither: half written, or changed since by somebody. */
  readonly unclear: readonly OpenRevertFile[];
}

/** A record is read from disk: only the folder Keiko itself knows for the run is ever written. */
function isOwnRoot(context: RecordContext, { runId, workspaceRoot }: OpenRevertRecord): boolean {
  const own = context.workspaceRootOf(runId);
  return own !== undefined && realpathSync(own) === realpathSync(workspaceRoot);
}

/**
 * What the files hold now. One that another program keeps from being read says nothing about the
 * record: it stands without a fingerprint, so it is named as unclear and everything else goes on.
 */
async function readableSignatures(
  context: RecordContext,
  { runId, workspaceRoot, files }: OpenRevertRecord,
  correlationId?: string,
): Promise<readonly (string | undefined)[]> {
  const paths = files.map(({ path }) => path);
  const read = await readSettled(workspaceRoot, paths);
  if ("landed" in read) return read.landed;
  const found: (string | undefined)[] = [];
  for (const path of paths) {
    try {
      found.push(...(await signatures(workspaceRoot, [path]))); // NOSONAR typescript:S9382 -- one file at a time
    } catch (error) {
      recordInterruptedRevertFailure(context.activityLog, runId, "read", error, correlationId);
      found.push(undefined);
    }
  }
  return found;
}

async function compareFiles(
  context: RecordContext,
  record: OpenRevertRecord,
  correlationId?: string,
): Promise<ComparedFiles> {
  const own = isOwnRoot(context, record);
  const now = await readableSignatures(context, record, correlationId);
  const written: OpenRevertFile[] = [];
  const outstanding: FinishableFile[] = [];
  const byHand: OpenRevertFile[] = [];
  const unclear: OpenRevertFile[] = [];
  record.files.forEach((file, index) => {
    const signature = now[index];
    if (signature !== undefined && signature === file.after) written.push(file);
    else if (signature !== file.before) unclear.push(file);
    else if (own && isFinishable(file)) outstanding.push(file);
    else byHand.push(file);
  });
  return { written, outstanding, byHand, unclear };
}

/** Nothing for the person to do or to look at. What was staged in Git is not read, only named. */
function isSettled({ staged }: OpenRevertRecord, compared: ComparedFiles): boolean {
  const { outstanding, byHand, unclear } = compared;
  return !staged && outstanding.length + byHand.length + unclear.length === 0;
}

function named(files: readonly OpenRevertFile[]): {
  readonly count: number;
  readonly paths: readonly string[];
} {
  return { count: files.length, paths: listedPaths(files.map(({ path }) => path)) };
}

/** The filename belongs to the run even when none of the file can be trusted. */
function damaged(context: RecordContext, runId: string): boolean {
  return statSync(recordPath(context, runId) + ".corrupt", { throwIfNoEntry: false }) !== undefined;
}

/**
 * Use the ledger for membership. The JSON is never an authority for the checkout. A record
 * that an undo still writes is left to its owner.
 */
async function blocksStart(
  context: RecordContext,
  owns: (runId: string) => boolean,
): Promise<boolean> {
  try {
    for (const name of directoryEntries(context, true)) {
      const runId = RECORD_NAME.exec(name.replace(/\.corrupt$/u, ""))?.[1];
      if (runId === undefined || !owns(runId)) continue;
      const state = await interruptedState(context, runId, "admission");
      if (holdsCheckout(state)) return true;
    }
    return false;
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, "admission", "read", error);
    return true;
  }
}

function holdsCheckout(state: Awaited<ReturnType<InterruptedRevertPort["state"]>>): boolean {
  if (state === "damaged") return true;
  if (state === undefined) return false;
  return state.outstanding.count + state.byHand.count + state.unclear.count > 0;
}

function canInspectRecord(
  context: RecordContext,
  record: OpenRevertRecord,
  admittedRoot: boolean,
): boolean {
  const { runId } = record;
  // A project folder that is away now (an external drive) says nothing about its files.
  if (statSync(record.workspaceRoot, { throwIfNoEntry: false })?.isDirectory() !== true) {
    const own = context.workspaceRootOf(runId);
    if (
      !admittedRoot &&
      (own === undefined || statSync(own, { throwIfNoEntry: false })?.isDirectory() !== true)
    )
      return false;
    setAside(recordPath(context, runId));
  }
  return true;
}

/** A record another program holds open for a moment is read again before it counts as damaged. */
async function settledRecord(
  context: RecordContext,
  runId: string,
  correlationId?: string,
): Promise<OpenRevertRecord | "damaged" | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const record = readRecord(context, runId, correlationId, attempt);
    if (record !== "damaged" || attempt >= READ_ATTEMPTS || damaged(context, runId)) return record;
    await new Promise<void>((resolve) => setTimeout(resolve, READ_RETRY_MS)); // NOSONAR typescript:S9382 -- the pause separates two attempts
  }
}

function endSettledRecord(context: RecordContext, record: OpenRevertRecord): void {
  removeRecord(context, record.runId);
  recordInterrupted(context.activityLog, record, "complete");
}

type InterruptedState = CodingWorkbenchRuntimeInterruptedRevert | "damaged" | undefined;

/**
 * A start that finds every file written ends what a crash left, or the next edit would turn it into
 * an unfinished undo. While an undo of the folder runs, its owner holds the gate and ends its record.
 * What the record says behind the gate is the answer: another, unfinished one still holds the start.
 */
async function endLeftoverRecord(
  context: RecordContext,
  seen: OpenRevertRecord,
): Promise<InterruptedState> {
  const release = beginNativeRunRevert(seen);
  if (release === undefined) return undefined;
  try {
    // Read again behind the gate: an undo that just ended took its record along or left another.
    const record = readRecord(context, seen.runId);
    if (record === undefined || record === "damaged") return record;
    const compared = await compareFiles(context, record);
    if (!isSettled(record, compared)) return describedState(record, compared);
    endSettledRecord(context, record);
    return undefined;
  } finally {
    release();
  }
}

function describedState(
  { action, staged }: OpenRevertRecord,
  compared: ComparedFiles,
): CodingWorkbenchRuntimeInterruptedRevert {
  return {
    action,
    written: named(compared.written),
    outstanding: named(compared.outstanding),
    byHand: named(compared.byHand),
    unclear: named(compared.unclear),
    ...(staged ? { staged: true as const } : {}),
  };
}

async function interruptedState(
  context: RecordContext,
  runId: string,
  look: "person" | "admission" = "person",
): Promise<InterruptedState> {
  try {
    const record = await settledRecord(context, runId);
    if (record === "damaged") return record;
    if (record === undefined)
      return RECORD_NAME.test(`${runId}.json`) && damaged(context, runId) ? "damaged" : undefined;
    if (!canInspectRecord(context, record, look === "admission")) return undefined;
    const compared = await compareFiles(context, record);
    if (isSettled(record, compared)) {
      if (look === "admission") return await endLeftoverRecord(context, record);
      endSettledRecord(context, record);
      return undefined;
    }
    return describedState(record, compared);
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "read", error);
    return "damaged";
  }
}

async function recordToFinish(
  context: RecordContext,
  runId: string,
  correlationId: string | undefined,
): Promise<OpenRevertRecord | undefined> {
  try {
    const record = await settledRecord(context, runId, correlationId);
    return record === "damaged" ? undefined : record;
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "read", error, correlationId);
    return undefined;
  }
}

async function finishInterrupted(
  context: RecordContext,
  runId: string,
  action: CodingWorkbenchRuntimeRevertAction,
  correlationId?: string,
): Promise<CodingRuntimeRevertResult> {
  const record = await recordToFinish(context, runId, correlationId);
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
  const { outstanding, unclear } = await compareFiles(context, record, correlationId);
  const paths = outstanding.map(({ path }) => path);
  // Another run may be writing one of these files in the same folder.
  if (paths.length === 0 || nativePeerOwnsFiles(record, paths))
    return { ok: false, reason: "workspace-changed" };
  for (const { path, before, after, patch } of outstanding) {
    writeSelection(
      record.workspaceRoot,
      patch,
      new Map([[path, before]]),
      new Map([[path, after]]),
    );
    // Every write is synchronous: let the rest of Keiko answer between two files.
    await new Promise((resolve) => setImmediate(resolve)); // NOSONAR typescript:S9382 -- one file at a time
  }
  const left = await compareFiles(context, record, correlationId);
  const unclearBefore = new Set(unclear.map(({ path }) => path));
  if (left.outstanding.length > 0 || left.unclear.some(({ path }) => !unclearBefore.has(path)))
    throw new Error("open-revert-outcome-unproven");
  // What the person still has to look at, the record goes on naming.
  if (isSettled(record, left)) removeRecord(context, record.runId);
  recordInterrupted(
    context.activityLog,
    { ...record, files: outstanding },
    "finished",
    correlationId,
  );
  return { ok: true, fileCount: outstanding.length, additions: 0, deletions: 0 };
}

function dismissDamaged(
  context: RecordContext,
  runId: string,
  correlationId: string | undefined,
): CodingRuntimeRevertResult {
  try {
    if (!RECORD_NAME.test(`${runId}.json`)) return { ok: false, reason: "nothing-to-undo" };
    const marker = recordPath(context, runId) + (damaged(context, runId) ? ".corrupt" : "");
    if (!statSync(marker).isFile()) return { ok: false, reason: "revert-failed" };
    renameSync(marker, `${marker}.dismissed`);
    recordInterrupted(context.activityLog, { runId }, "damage-acknowledged", correlationId);
    return { ok: true, fileCount: 0, additions: 0, deletions: 0 };
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "remove", error, correlationId);
    return { ok: false, reason: "revert-failed" };
  }
}

function dismissInterrupted(
  context: RecordContext,
  runId: string,
  correlationId: string | undefined,
): CodingRuntimeRevertResult {
  const record = readRecord(context, runId, correlationId);
  if (
    record === "damaged" ||
    (record === undefined && RECORD_NAME.test(`${runId}.json`) && damaged(context, runId))
  )
    return dismissDamaged(context, runId, correlationId);
  if (record === undefined) return { ok: false, reason: "nothing-to-undo" };
  if (!removeRecord(context, runId)) return { ok: false, reason: "revert-failed" };
  recordInterrupted(context.activityLog, record, "dismissed", correlationId);
  return { ok: true, fileCount: 0, additions: 0, deletions: 0 };
}

/** Drops what no known run owns, a damaged record included, and returns what is still open. */
function pruneRecords(
  context: RecordContext,
  known: (runId: string) => boolean,
): readonly OpenRevertRecord[] {
  const open: OpenRevertRecord[] = [];
  for (const name of directoryEntries(context)) {
    const runId = RECORD_NAME.exec(name)?.[1];
    if (runId === undefined) continue;
    const record = readRecord(context, runId);
    if (record === undefined || record === "damaged") continue;
    if (isKnown(context, runId, known)) open.push(record);
    else {
      removeRecord(context, runId);
      recordInterrupted(context.activityLog, record, "dropped");
    }
  }
  // Listed again: a record found damaged just now was set aside under this name.
  pruneDamaged(context, known);
  return open;
}

function pruneDamaged(context: RecordContext, known: (runId: string) => boolean): void {
  for (const name of directoryEntries(context)) {
    const runId = DAMAGED_NAME.exec(name)?.[1];
    if (runId !== undefined && !isKnown(context, runId, known)) removeLeftover(context, name);
  }
}

function reconcileRecords(context: RecordContext, known: (runId: string) => boolean): void {
  for (const record of pruneRecords(context, known))
    recordInterrupted(context.activityLog, record, "found");
  // A crash while a record was being written: its write never began, so it tells nothing.
  for (const name of directoryEntries(context).filter((entry) => STAGING_NAME.test(entry)))
    removeLeftover(context, name);
}

/** A run whose own record cannot be read is no unknown run: its open write stays told. */
function isKnown(
  context: RecordContext,
  runId: string,
  known: (runId: string) => boolean,
): boolean {
  try {
    return known(runId);
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, runId, "read", error);
    return true;
  }
}

function removeLeftover(context: RecordContext, name: string): void {
  try {
    rmSync(join(context.directory(), name), { force: true });
  } catch (error) {
    recordInterruptedRevertFailure(context.activityLog, "startup", "remove", error);
  }
}

function directoryEntries(context: RecordContext, admission = false): readonly string[] {
  try {
    const directory = context.directory();
    return statSync(directory, { throwIfNoEntry: false }) === undefined
      ? []
      : readdirSync(directory);
  } catch (error) {
    if (admission) throw error;
    recordInterruptedRevertFailure(context.activityLog, "startup", "read", error);
    return [];
  }
}

function recordInterrupted(
  activityLog: ServerLogSink | undefined,
  record: Pick<OpenRevertRecord, "runId" | "action" | "files"> | Pick<OpenRevertRecord, "runId">,
  stage: (typeof INTERRUPTED_REVERT_STAGES)[number],
  correlationId: string = record.runId,
): void {
  (activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      INTERRUPTED_REVERT_OPERATION,
      { level: "info", correlationId: correlationIdOrUnknown(correlationId) },
      {
        runId: record.runId,
        stage,
        ...("action" in record ? { action: record.action, fileCount: record.files.length } : {}),
      },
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
