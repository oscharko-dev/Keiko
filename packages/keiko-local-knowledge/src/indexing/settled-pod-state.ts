// The state a pod is left in by a run that succeeded, and by one that was cut off. A run can succeed
// and leave nothing to answer from: it dropped the index for another search model without reading the
// documents again, or it read nothing in a pod that had no index before, or the only documents with
// text could not be indexed. Such a pod is not "ready" (FU-1223-04.75). The indexing run, an applied
// connector sync and the recovery of interrupted runs all take the state from here.

import type { DatabaseSync } from "node:sqlite";

import type { CapsuleLifecycleState, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { writeCapsuleState } from "../capsule-lifecycle.js";
import { logDigest } from "../knowledge-log.js";
import type { KnowledgeStore } from "../store.js";
import { emitIndexingActivity } from "./orchestrator-activity-log.js";
import {
  hasPendingWithdrawal,
  holdCheckpoint,
  putBackCheckpoint,
  readRunningIndexRecord,
  recordedIndexIsComplete,
  restorableHeldCheckpoint,
  writeRunningIndexRecord,
} from "./running-index-record.js";
import { inTransaction } from "../embedding-migration-record.js";
import { selectRunningJobByCapsule } from "./job-persist.js";
import { PUBLISHED_INDEX_EXISTS_SQL } from "../capsule-answerability.js";

export type SettledPodState = "ready" | "stale" | "error";

type PodSettlementLogState = SettledPodState | "draft";

interface InterruptedPodSettlement<State extends PodSettlementLogState = SettledPodState> {
  readonly jobId: string;
  readonly podState: State;
  readonly sourceInspectionPending: boolean;
}

export interface SucceededPodRun {
  /** The pod's state before the run. */
  readonly before: CapsuleLifecycleState;
  /** The run read no document, so it cannot have repaired a pod that had no index. */
  readonly readNothing: boolean;
  /** A sync-backed pod needs searchable items before it is ready. */
  readonly requireVectors?: boolean;
}

function documentStatuses(db: DatabaseSync, capsuleId: KnowledgeCapsuleId): ReadonlySet<string> {
  const rows = db
    .prepare("SELECT DISTINCT status FROM documents WHERE capsule_id = :c")
    .all({ c: String(capsuleId) }) as unknown as readonly { readonly status: string }[];
  return new Set(rows.map((row) => row.status));
}

export function settledPodState(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  run: SucceededPodRun,
): SettledPodState {
  if (hasPendingWithdrawal(db, capsuleId)) return "error";
  if (db.prepare(PUBLISHED_INDEX_EXISTS_SQL).get({ capsule_id: capsuleId }) !== undefined)
    return "ready";
  const statuses = documentStatuses(db, capsuleId);
  // Nothing is broken, the documents only have to be read: needs processing, never an error.
  if (statuses.has("pending")) return "stale";
  // A document that could not be indexed is unread too, and the documents beside it hold no text: no
  // run made this pod answer. An empty pod, or one whose documents were all read and hold no text,
  // has nothing left to do.
  const repaired = !run.readNothing || run.before === "ready";
  if (statuses.size === 0 || (repaired && !statuses.has("failed"))) {
    return run.requireVectors === true ? "stale" : "ready";
  }
  return run.before === "error" ? "error" : "stale";
}

// The new version a cut-off run was building is gone. The pod shows the stored one again; how far
// the lost one had got stays in the record, for the retries of the next run.
function showStoredVersion(db: DatabaseSync, capsuleId: KnowledgeCapsuleId): void {
  const record = readRunningIndexRecord(db, capsuleId);
  if (record?.held === undefined) return;
  if (restorableHeldCheckpoint(record) === undefined) return;
  const { held, ...rest } = record;
  const progress = holdCheckpoint(db, capsuleId, held.documentId, held);
  putBackCheckpoint(db, capsuleId, held);
  writeRunningIndexRecord(
    db,
    capsuleId,
    progress.row === null
      ? rest
      : {
          ...rest,
          progress: [
            ...(rest.progress ?? []).filter((entry) => entry.documentId !== held.documentId),
            progress,
          ],
        },
  );
}

const FINALIZE_INTERRUPTED_JOB = `
  UPDATE indexing_jobs
  SET status = CASE cancellation_requested WHEN 1 THEN 'cancelled' ELSE 'failed' END,
      finished_at = :now,
      last_error_code = CASE cancellation_requested WHEN 1 THEN 'CANCELLED' ELSE 'INDEXING_INTERRUPTED' END,
      last_error_message = CASE cancellation_requested
        WHEN 1 THEN 'Indexing was cancelled before the run could be finalized.'
        ELSE 'Indexing stopped unexpectedly and cannot be resumed safely.'
      END
  WHERE id = :job AND capsule_id = :pod AND status = 'running'
`;

/**
 * Settles a pod whose run was cut off and cannot be continued. Its index is as usable as after any
 * failed run when the store vouches for it; otherwise the pod has to be processed again.
 */
export function settleInterruptedPod(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  jobId: string,
): SettledPodState | undefined {
  const { db, now } = store._internal;
  const settled = inTransaction(db, () => settleInterruptedPodRows(db, capsuleId, jobId, now()));
  logInterruptedPodSettlement(store, capsuleId, settled);
  return settled?.podState;
}

export function logInterruptedPodSettlement(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  settled: InterruptedPodSettlement<PodSettlementLogState> | undefined,
): void {
  if (settled === undefined) return;
  const { jobId, podState, sourceInspectionPending } = settled;
  emitIndexingActivity(store._internal.logSink, {
    op: "indexing.pod.state-settled",
    context: { jobId, capsuleIdDigest: logDigest(String(capsuleId)) },
    podState,
    ...(sourceInspectionPending ? { sourceInspectionPending: true } : {}),
  });
}

/** Reconciles the run inside the source removal transaction, before that source's rows are deleted. */
export function settleInterruptedPodRows(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  jobId: string,
  timestamp: number,
): InterruptedPodSettlement | undefined {
  const currentJob = selectRunningJobByCapsule(db, capsuleId);
  const closed = db.prepare(FINALIZE_INTERRUPTED_JOB).run({
    now: timestamp,
    job: jobId,
    pod: String(capsuleId),
  });
  if (closed.changes === 0 || currentJob?.id !== jobId) return undefined;
  const sourceInspectionPending = readRunningIndexRecord(db, capsuleId)?.inspections !== undefined;
  const usable =
    recordedIndexIsComplete(db, capsuleId) &&
    db.prepare(PUBLISHED_INDEX_EXISTS_SQL).get({ capsule_id: capsuleId }) !== undefined;
  const podState: SettledPodState = usable ? "ready" : "error";
  showStoredVersion(db, capsuleId);
  writeCapsuleState(db, capsuleId, podState, timestamp);
  return { jobId, podState, sourceInspectionPending };
}
