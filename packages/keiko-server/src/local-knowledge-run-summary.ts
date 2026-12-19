// The latest processing run of a Knowledge Pod, as the pod list projects it
// (design-system/knowledge-pods.html#long, the row states). Body-free by construction: the job's
// status, document counts, times and its closed error code. The job's message, its source ids and
// its resume token never leave this module; the resume id is the job id the reindex route already
// accepts, and it is present only while the server can continue that job.

import type {
  IndexingJobStatus,
  KnowledgeCapsuleId,
  LocalKnowledgeCapsuleRunSummary,
  LocalKnowledgeRunLargeDocument,
} from "@oscharko-dev/keiko-contracts";
import { INDEXING_JOB_STATUSES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import { isTerminalExtractionPhase } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import {
  checkpointToProgress,
  listLargeDocumentCheckpoints,
  listResumableDocuments,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { findIndexingRecoveryCandidate } from "./local-knowledge-store-open.js";

interface LatestJobRow {
  readonly id: string;
  readonly started_at: number;
  readonly finished_at: number | null;
  readonly status: string;
  readonly total_documents: number;
  readonly processed_documents: number;
  readonly failed_documents: number;
  readonly skipped_documents: number;
  readonly last_error_code: string | null;
}

const LATEST_JOB_SQL = [
  "SELECT id, started_at, finished_at, status, total_documents, processed_documents,",
  "  failed_documents, skipped_documents, last_error_code",
  "FROM indexing_jobs",
  "WHERE capsule_id = :c",
  "ORDER BY started_at DESC, id DESC",
  "LIMIT 1",
].join(" ");

// A closed machine code, never prose: anything else is dropped rather than shown.
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

function isJobStatus(value: string): value is IndexingJobStatus {
  return (INDEXING_JOB_STATUSES as readonly string[]).includes(value);
}

function optionalFields(
  row: LatestJobRow,
  resumeJobId: string | undefined,
): Pick<LocalKnowledgeCapsuleRunSummary, "finishedAt" | "lastErrorCode" | "resumeJobId"> {
  return {
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.last_error_code !== null && ERROR_CODE.test(row.last_error_code)
      ? { lastErrorCode: row.last_error_code }
      : {}),
    ...(resumeJobId === row.id ? { resumeJobId } : {}),
  };
}

function resumableJobId(store: KnowledgeStore, capsuleId: KnowledgeCapsuleId): string | undefined {
  const candidate = findIndexingRecoveryCandidate(store, capsuleId);
  return candidate?.state === "resumable" ? candidate.job.id : undefined;
}

// The most recently advanced large document that is still under way. Its name stays on the pod page;
// the list carries only the step and the counts.
function runningLargeDocument(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): { readonly largeDocument?: LocalKnowledgeRunLargeDocument } {
  const checkpoint = listLargeDocumentCheckpoints(store, capsuleId).find(
    (entry) => !isTerminalExtractionPhase(entry.phase) && entry.phase !== "embedded",
  );
  if (checkpoint === undefined) return {};
  const progress = checkpointToProgress(checkpoint, "");
  return {
    largeDocument: {
      documentId: progress.documentId,
      phase: progress.phase,
      processedPages: progress.processedPages,
      chunkCount: progress.chunkCount,
      embeddedChunkCount: progress.embeddedChunkCount,
      ...(progress.totalPages === undefined ? {} : { totalPages: progress.totalPages }),
    },
  };
}

/** The pod's newest run, or undefined for a pod that was never processed. */
export function capsuleRunSummary(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): LocalKnowledgeCapsuleRunSummary | undefined {
  const row = store._internal.db.prepare(LATEST_JOB_SQL).get({ c: String(capsuleId) }) as
    LatestJobRow | undefined;
  if (row === undefined || !isJobStatus(row.status)) return undefined;
  return {
    status: row.status,
    startedAt: row.started_at,
    totalDocuments: row.total_documents,
    processedDocuments: row.processed_documents,
    failedDocuments: row.failed_documents,
    skippedDocuments: row.skipped_documents,
    resumableDocuments: listResumableDocuments(store, capsuleId).length,
    ...optionalFields(row, resumableJobId(store, capsuleId)),
    ...(row.status === "running" ? runningLargeDocument(store, capsuleId) : {}),
  };
}
