// Resume decision for interrupted large-document jobs (Epic #1160, Issue #1286).
//
// Given a durable checkpoint and the current fingerprint (source hash, parser version, policy
// fingerprint, chunking strategy, embedding identity), decide whether a document can continue from
// where it stopped. A compatible non-terminal checkpoint resumes; an incompatible one restarts
// cleanly with a precise reason; a completed checkpoint is skipped.

import type {
  CheckpointFingerprint,
  CheckpointIncompatibilityReason,
  DocumentId,
  ExtractionCheckpointRecord,
  KnowledgeCapsuleId,
  LargeDocumentJobProgress,
} from "@oscharko-dev/keiko-contracts";
import {
  checkpointCompatibility,
  isTerminalExtractionPhase,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";

import {
  listExtractionCheckpoints,
  parseDiagnostics,
  selectExtractionCheckpoint,
  totalPagesOf,
} from "./checkpoint-persist.js";
import type { KnowledgeStore } from "../store.js";

export type CheckpointResumeDecision =
  | { readonly kind: "no-checkpoint" }
  | { readonly kind: "resume"; readonly checkpoint: ExtractionCheckpointRecord }
  | { readonly kind: "complete"; readonly checkpoint: ExtractionCheckpointRecord }
  | {
      readonly kind: "incompatible";
      readonly checkpoint: ExtractionCheckpointRecord;
      readonly reasons: readonly CheckpointIncompatibilityReason[];
    };

export function resolveExtractionResume(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  currentFingerprint: CheckpointFingerprint,
): CheckpointResumeDecision {
  const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
  if (checkpoint === undefined) {
    return { kind: "no-checkpoint" };
  }
  const compat = checkpointCompatibility(checkpoint.fingerprint, currentFingerprint);
  if (!compat.compatible) {
    return { kind: "incompatible", checkpoint, reasons: compat.reasons };
  }
  if (checkpoint.phase === "complete") {
    return { kind: "complete", checkpoint };
  }
  return { kind: "resume", checkpoint };
}

// A large document is one read in page windows or refused for its size or kind. A document on the
// standard path is read whole every time: it is never "large", and it has no place to resume from,
// even though its checkpoint rests at "extracted". Every view of large documents (the pod page's
// list, the resume button, "place kept" in the pod row, the running document of a run) reads this.
type ResumeFacts = Pick<
  ExtractionCheckpointRecord,
  "strategy" | "phase" | "chunkCursor" | "terminalDiagnostics"
>;

export function isLargeDocumentCheckpoint(checkpoint: ResumeFacts): boolean {
  return checkpoint.strategy !== "standard-buffer";
}

export function listLargeDocumentCheckpoints(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): readonly ExtractionCheckpointRecord[] {
  return listExtractionCheckpoints(store._internal.db, capsuleId).filter(isLargeDocumentCheckpoint);
}

// The document ended after its pages were read and cut into passages: the search or context model
// failed, the run used up its embedding batches (`maxEmbeddingBatchCount`), vectors kept disappearing
// from the store (`PERSISTENCE_FAILED`), or the run was stopped before the document's turn. None of
// these spends a retry, and the next run goes on from the passages, so the batch cap bounds one run and
// not the document. The checkpoint of a document that failed on its pages or on cutting them counts no
// passages.
export function failedWhileEmbedding(checkpoint: ResumeFacts): boolean {
  return checkpoint.phase === "failed" && checkpoint.chunkCursor > 0;
}

/** A page write failed while the earlier extraction checkpoint was still usable. */
export function failedToStoreReading(checkpoint: ResumeFacts): boolean {
  return (
    checkpoint.phase === "failed" &&
    checkpoint.chunkCursor === 0 &&
    checkpoint.terminalDiagnostics.some((diagnostic) => diagnostic.code === "PERSISTENCE_FAILED")
  );
}

// A checkpoint is resumable for UI/BFF purposes when it belongs to a large document and carries
// progress that is neither complete nor a hard failure (it stopped mid-flight, was cancelled or
// failed while its passages were embedded).
export function isResumableCheckpoint(checkpoint: ResumeFacts): boolean {
  if (!isLargeDocumentCheckpoint(checkpoint)) return false;
  if (checkpoint.phase === "complete") return false;
  return (
    checkpoint.phase !== "failed" ||
    failedWhileEmbedding(checkpoint) ||
    failedToStoreReading(checkpoint)
  );
}

export function checkpointToProgress(
  checkpoint: ExtractionCheckpointRecord,
  safeDisplayName: string,
): LargeDocumentJobProgress {
  return {
    documentId: checkpoint.documentId,
    safeDisplayName,
    strategy: checkpoint.strategy,
    phase: checkpoint.phase,
    processedPages: checkpoint.pageCursor,
    ...(checkpoint.totalPages === undefined ? {} : { totalPages: checkpoint.totalPages }),
    extractedTextBytes: checkpoint.extractedTextBytes,
    chunkCount: checkpoint.chunkCursor,
    embeddedChunkCount: checkpoint.embeddedChunkCursor,
    retryCount: checkpoint.retryCount,
    coverage: checkpoint.coverage,
    resumable: isResumableCheckpoint(checkpoint),
  };
}

// Lists every large document in the capsule whose checkpoint is resumable (`isResumableCheckpoint`).
export function listResumableDocuments(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): readonly DocumentId[] {
  return listLargeDocumentCheckpoints(store, capsuleId)
    .filter(isResumableCheckpoint)
    .map((checkpoint) => checkpoint.documentId);
}

interface CheckpointCountersRow {
  readonly capsule_id: KnowledgeCapsuleId;
  readonly document_id: DocumentId;
  readonly strategy: ExtractionCheckpointRecord["strategy"];
  readonly phase: ExtractionCheckpointRecord["phase"];
  readonly page_cursor: number;
  readonly total_pages: number | null;
  readonly chunk_cursor: number;
  readonly embedded_chunk_cursor: number;
  readonly failure: string | null;
}

type CurrentDocument = Pick<
  LargeDocumentJobProgress,
  "documentId" | "phase" | "processedPages" | "totalPages" | "chunkCount" | "embeddedChunkCount"
>;

export interface PodReadingCounters {
  resumableDocuments: number;
  largeDocument?: CurrentDocument;
}

// A resume after a failed page write is the only decision here that needs a diagnostic.
// In particular, keep the full fingerprint and the learned page furniture off the list path.
const READING_COUNTERS_SQL = [
  "SELECT capsule_id, document_id, strategy, phase, page_cursor, total_pages,",
  " chunk_cursor, embedded_chunk_cursor,",
  " CASE WHEN phase = 'failed' AND chunk_cursor = 0 THEN terminal_diagnostics_json END AS failure",
  "FROM extraction_checkpoints WHERE strategy <> 'standard-buffer' AND phase <> 'complete'",
  "ORDER BY capsule_id, updated_at DESC, document_id ASC",
].join(" ");

function canContinueReading(row: CheckpointCountersRow): boolean {
  return isResumableCheckpoint({
    strategy: row.strategy,
    phase: row.phase,
    chunkCursor: row.chunk_cursor,
    terminalDiagnostics: row.failure === null ? [] : parseDiagnostics(row.failure),
  });
}

function readingProgress(row: CheckpointCountersRow): CurrentDocument {
  return {
    documentId: row.document_id,
    phase: row.phase,
    processedPages: row.page_cursor,
    chunkCount: row.chunk_cursor,
    embeddedChunkCount: row.embedded_chunk_cursor,
    ...totalPagesOf(row.total_pages),
  };
}

/** Count resumable large documents and retain only the newest live cursor in each Pod. */
export function podReadingCounters(
  store: KnowledgeStore,
): ReadonlyMap<KnowledgeCapsuleId, PodReadingCounters> {
  const totals = new Map<KnowledgeCapsuleId, PodReadingCounters>();
  const statement = store._internal.db.prepare(READING_COUNTERS_SQL);
  for (const raw of statement.iterate()) {
    const row = raw as unknown as CheckpointCountersRow;
    const counts = totals.get(row.capsule_id) ?? { resumableDocuments: 0 };
    if (canContinueReading(row)) counts.resumableDocuments += 1;
    if (
      counts.largeDocument === undefined &&
      !isTerminalExtractionPhase(row.phase) &&
      row.phase !== "embedded"
    ) {
      counts.largeDocument = readingProgress(row);
    }
    totals.set(row.capsule_id, counts);
  }
  return totals;
}
