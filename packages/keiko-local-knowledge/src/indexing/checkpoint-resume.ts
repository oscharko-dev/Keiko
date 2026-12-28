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
import { checkpointCompatibility } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";

import { listExtractionCheckpoints, selectExtractionCheckpoint } from "./checkpoint-persist.js";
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
export function isLargeDocumentCheckpoint(checkpoint: ExtractionCheckpointRecord): boolean {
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
export function failedWhileEmbedding(checkpoint: ExtractionCheckpointRecord): boolean {
  return checkpoint.phase === "failed" && checkpoint.chunkCursor > 0;
}

/** A page write failed while the earlier extraction checkpoint was still usable. */
export function failedToStoreReading(checkpoint: ExtractionCheckpointRecord): boolean {
  return (
    checkpoint.phase === "failed" &&
    checkpoint.chunkCursor === 0 &&
    checkpoint.terminalDiagnostics.some((diagnostic) => diagnostic.code === "PERSISTENCE_FAILED")
  );
}

// A checkpoint is resumable for UI/BFF purposes when it belongs to a large document and carries
// progress that is neither complete nor a hard failure (it stopped mid-flight, was cancelled or
// failed while its passages were embedded).
export function isResumableCheckpoint(checkpoint: ExtractionCheckpointRecord): boolean {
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
