// Resume helpers for the indexing orchestrator (Epic #189, Issue #196). The orchestrator
// writes `indexing_jobs.status = 'running'` at job-started and transitions to a terminal
// status at finalize. A run that crashes between those two writes leaves an orphaned row
// in `running` state — `findResumableJob` is how a follow-up process notices that row.
//
// The function is read-only on purpose: we do NOT auto-resume here. Callers (UI surfaces,
// the eventual `keiko index --resume` CLI) decide whether to re-run, abandon, or alert.
// The returned `IndexingJobRecord` carries `resume_token` (the lexicographically-greatest
// embedded `chunk_id` from the prior run) so a resumed run can elect to skip past it.
//
// `findResumableJob` is a package-public SQLite resume primitive with no in-repo consumer
// yet (Epic #189 / Issue #196): it is intentionally retained ahead of the resume surface
// that will wire it — do not delete it as "dead export".

import type { ChunkId, IndexingJobRecord, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import {
  parseSourceIds,
  rowToResumableIndexingJobRecord,
  selectRunningJobByCapsule,
} from "./job-persist.js";
import type { KnowledgeStore } from "../store.js";

type ResumableIndexingJobRecord = IndexingJobRecord & { readonly resumeToken?: ChunkId };

export function findResumableJob(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): ResumableIndexingJobRecord | undefined {
  const row = selectRunningJobByCapsule(store._internal.db, capsuleId);
  return row === undefined ? undefined : rowToResumableIndexingJobRecord(row);
}

export interface LatestIndexingJob {
  readonly id: string;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly status: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly totalDocuments: number;
  readonly processedDocuments: number;
  readonly failedDocuments: number;
  readonly skippedDocuments: number;
  readonly lastErrorCode: string | null;
  readonly resumeToken?: ChunkId;
  readonly sourceIds: IndexingJobRecord["sourceIds"];
}

// Rank only the identity columns. Reading the newest row by key keeps old job bodies and
// source lists out of the window, even on a Pod with a long history.
const LATEST_JOBS_SQL = [
  "WITH ranked AS (",
  " SELECT id, row_number() OVER (PARTITION BY capsule_id ORDER BY started_at DESC, id DESC) AS place",
  " FROM indexing_jobs",
  ") SELECT j.capsule_id, j.id, j.status, j.started_at, j.finished_at,",
  " j.total_documents, j.processed_documents, j.failed_documents, j.skipped_documents,",
  " j.last_error_code,",
  " CASE WHEN j.status = 'running' THEN j.resume_token END AS resume_token,",
  " CASE WHEN j.status = 'running' AND j.resume_token IS NOT NULL",
  " THEN j.source_ids_json END AS sources",
  "FROM ranked JOIN indexing_jobs j ON j.id = ranked.id WHERE ranked.place = 1",
].join(" ");

interface LatestJobRow {
  readonly capsule_id: KnowledgeCapsuleId;
  readonly id: string;
  readonly status: string;
  readonly started_at: number;
  readonly finished_at: number | null;
  readonly total_documents: number;
  readonly processed_documents: number;
  readonly failed_documents: number;
  readonly skipped_documents: number;
  readonly last_error_code: string | null;
  readonly resume_token: ChunkId | null;
  readonly sources: string | null;
}

/** One narrow projection per Pod. Only a running job can supply a recovery candidate. */
export function listLatestIndexingJobs(store: KnowledgeStore): readonly LatestIndexingJob[] {
  const rows = store._internal.db.prepare(LATEST_JOBS_SQL).all() as unknown as LatestJobRow[];
  return rows.map((row) => ({
    capsuleId: row.capsule_id,
    id: row.id,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    totalDocuments: row.total_documents,
    processedDocuments: row.processed_documents,
    failedDocuments: row.failed_documents,
    skippedDocuments: row.skipped_documents,
    lastErrorCode: row.last_error_code,
    sourceIds: row.sources === null ? [] : parseSourceIds(row.sources),
    ...(row.resume_token === null ? {} : { resumeToken: row.resume_token }),
  }));
}

export interface InterruptedIndexingJob {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly id: string;
  readonly latest: boolean;
  readonly cancellationRequested: boolean;
  readonly resumeToken?: ChunkId;
  readonly sourceIds: IndexingJobRecord["sourceIds"];
}

// Recovery must settle the older orphans first, but only the newest running job can be kept.
// The cancellation and registry checks belong to the caller, which also handles live jobs.
export function listInterruptedIndexingJobs(
  store: KnowledgeStore,
): readonly InterruptedIndexingJob[] {
  const rows = store._internal.db
    .prepare(
      [
        "SELECT id, capsule_id, cancellation_requested, resume_token, source_ids_json,",
        " row_number() OVER (PARTITION BY capsule_id ORDER BY started_at DESC, id DESC) AS place",
        "FROM indexing_jobs WHERE status = 'running'",
        "ORDER BY started_at ASC, id DESC",
      ].join(" "),
    )
    .all();
  return rows.map((row) => ({
    capsuleId: row.capsule_id as KnowledgeCapsuleId,
    id: String(row.id),
    latest: row.place === 1,
    cancellationRequested: row.cancellation_requested === 1,
    ...(row.resume_token === null ? {} : { resumeToken: row.resume_token as ChunkId }),
    sourceIds: row.place === 1 ? parseSourceIds(String(row.source_ids_json)) : [],
  }));
}
