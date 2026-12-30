import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { withImmediateTransaction } from "../store/transaction.js";
import { isCodingSafeActivityIdentifier } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

/** Identity from the run's bound OpenCode process, never from tool arguments. */
export interface WorkbenchAskHumanBoundary {
  readonly sessionId: string;
  readonly messageId: string;
  readonly callId: string;
  readonly wakeMessageId: string;
}

const PHASES = [
  "pending",
  "stopping",
  "parked",
  "waking",
  "sending",
  "delivered",
  "ended",
] as const;
type Phase = (typeof PHASES)[number];

export interface WorkbenchAskHumanCheckpoint extends WorkbenchAskHumanBoundary {
  readonly runId: string;
  readonly requestId: string;
  readonly scopeId: string;
  readonly phase: Phase;
}

type AdvanceCheckpoint = (
  checkpoint: WorkbenchAskHumanCheckpoint,
  isCurrent: () => boolean,
) => boolean;

export interface WorkbenchAskHumanState {
  readonly workbenchCheckpoint: (runId: string) => Promise<WorkbenchAskHumanCheckpoint | undefined>;
  readonly workbenchRequest: (
    runId: string,
    requestId: string,
  ) => Promise<WorkbenchAskHumanCheckpoint | undefined>;
  readonly unfinishedWorkbenchCheckpoints: () => readonly WorkbenchAskHumanCheckpoint[];
  readonly hasRetiredWorkbenchWake: (
    runId: string,
    identity: { readonly requestId: string } | { readonly wakeMessageId: string },
  ) => boolean;
  readonly recordWorkbenchStopping: AdvanceCheckpoint;
  readonly recordWorkbenchParked: AdvanceCheckpoint;
  readonly recordWorkbenchWaking: AdvanceCheckpoint;
  readonly beginWorkbenchDelivery: AdvanceCheckpoint;
  readonly settleWorkbenchDelivery: (
    checkpoint: WorkbenchAskHumanCheckpoint,
    dispatched: boolean,
  ) => boolean;
  readonly retireWorkbenchRequest: (requestId: string) => void;
}

export function insertWorkbenchCheckpoint(
  db: DatabaseSync,
  runId: string,
  requestId: string,
  native: WorkbenchAskHumanBoundary,
): void {
  const { sessionId, messageId, callId, wakeMessageId } = native;
  db.prepare(
    `INSERT INTO ask_human_workbench
     (run_id, request_id, session_id, message_id, call_id, wake_message_id, phase)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
  ).run(runId, requestId, sessionId, messageId, callId, wakeMessageId);
}

function identifier(row: Record<string, SQLOutputValue>, field: string): string {
  const value = row[field];
  if (typeof value !== "string" || !isCodingSafeActivityIdentifier(value))
    throw new Error("An Ask Human checkpoint identifier is invalid.");
  return value;
}

function readCheckpoint(row: Record<string, SQLOutputValue>): WorkbenchAskHumanCheckpoint {
  const phase = PHASES.find((candidate) => candidate === row.phase);
  if (phase === undefined) throw new Error("An Ask Human checkpoint phase is invalid.");
  return {
    runId: identifier(row, "run_id"),
    requestId: identifier(row, "request_id"),
    scopeId: identifier(row, "scope_id"),
    sessionId: identifier(row, "session_id"),
    messageId: identifier(row, "message_id"),
    callId: identifier(row, "call_id"),
    wakeMessageId: identifier(row, "wake_message_id"),
    phase,
  };
}

function checkpointTransition(
  db: DatabaseSync,
): (previous: Phase, next: Phase) => AdvanceCheckpoint {
  const advance = db.prepare(
    `UPDATE ask_human_workbench SET phase = ?
     WHERE run_id = ? AND request_id = ? AND session_id = ? AND message_id = ? AND call_id = ?
       AND wake_message_id = ? AND phase = ?`,
  );
  return (previous: Phase, next: Phase): AdvanceCheckpoint =>
    (checkpoint, isCurrent) =>
      withImmediateTransaction(
        db,
        () =>
          isCurrent() &&
          advance.run(
            next,
            checkpoint.runId,
            checkpoint.requestId,
            checkpoint.sessionId,
            checkpoint.messageId,
            checkpoint.callId,
            checkpoint.wakeMessageId,
            previous,
          ).changes === 1,
      );
}

export function workbenchState(db: DatabaseSync): WorkbenchAskHumanState {
  const records = `SELECT w.*, c.scope_id FROM ask_human_workbench AS w
    JOIN ask_human_context AS c ON c.request_id = w.request_id`;
  const active = `${records} WHERE w.phase NOT IN ('delivered', 'ended')`;
  const request = db.prepare(`${records} WHERE w.run_id = ? AND w.request_id = ?`);
  const byRun = db.prepare(`${active} AND w.run_id = ?`);
  const outstanding = db.prepare(active);
  const retired =
    "SELECT 1 FROM ask_human_workbench WHERE run_id = ? AND phase IN ('delivered', 'ended')";
  const retiredWake = db.prepare(`${retired} AND wake_message_id = ?`);
  const retiredRequest = db.prepare(`${retired} AND request_id = ?`);
  const move = checkpointTransition(db);
  const deliver = move("sending", "delivered");
  const retry = move("sending", "waking");
  return {
    workbenchCheckpoint: (runId) =>
      Promise.resolve().then(() => {
        const row = byRun.get(runId);
        return row === undefined ? undefined : readCheckpoint(row);
      }),
    workbenchRequest: (runId, requestId) =>
      Promise.resolve().then(() => {
        const row = request.get(runId, requestId);
        return row === undefined ? undefined : readCheckpoint(row);
      }),
    unfinishedWorkbenchCheckpoints: () => Array.from(outstanding.iterate(), readCheckpoint),
    hasRetiredWorkbenchWake: (runId, identity) =>
      ("requestId" in identity
        ? retiredRequest.get(runId, identity.requestId)
        : retiredWake.get(runId, identity.wakeMessageId)) !== undefined,
    recordWorkbenchStopping: move("pending", "stopping"),
    recordWorkbenchParked: move("stopping", "parked"),
    recordWorkbenchWaking: move("parked", "waking"),
    beginWorkbenchDelivery: move("waking", "sending"),
    settleWorkbenchDelivery: (checkpoint, dispatched) =>
      (dispatched ? deliver : retry)(checkpoint, () => true),
    retireWorkbenchRequest: (requestId): void => {
      retireWorkbenchRequest(db, requestId);
    },
  };
}

export function retireWorkbenchRun(db: DatabaseSync, runId: string): void {
  db.prepare(
    "UPDATE ask_human_workbench SET phase = 'ended' WHERE run_id = ? AND phase NOT IN ('delivered', 'ended')",
  ).run(runId);
}

export function retireWorkbenchRequest(db: DatabaseSync, requestId: string): void {
  db.prepare(
    "UPDATE ask_human_workbench SET phase = 'ended' WHERE request_id = ? AND phase NOT IN ('delivered', 'ended')",
  ).run(requestId);
}
