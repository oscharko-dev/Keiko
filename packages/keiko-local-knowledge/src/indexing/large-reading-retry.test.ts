import {
  DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
  largeDocumentPolicyFingerprint,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import type {
  CheckpointFingerprint,
  DocumentId,
  ExtractionCheckpointRecord,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";

import { createCapsule } from "../capsule-lifecycle.js";
import { freshStore, sampleCapsuleInput, sampleSourceInput } from "../_support.js";
import { insertDocumentRow } from "../discovery/persist.js";
import { addSourceToCapsule } from "../source-lifecycle.js";

import { upsertExtractionCheckpoint } from "./checkpoint-persist.js";
import { startLargeReading, type StartedLargeReading } from "./large-reading-retry.js";

const capsuleId = "cap-retry" as KnowledgeCapsuleId;
const documentId = "doc-retry" as DocumentId;
const read: CheckpointFingerprint = {
  sourceContentHash: "abc123",
  parserVersion: "progressive-pdf@2",
  policyFingerprint: largeDocumentPolicyFingerprint(DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY),
  chunkingStrategyVersion: "chunker@2",
  embeddingIdentity: {
    provider: "keiko",
    modelId: "embed-1",
    vectorDimensions: 1536,
    vectorMetric: "cosine",
  },
};

function checkpoint(fingerprint: CheckpointFingerprint): ExtractionCheckpointRecord {
  return {
    capsuleId,
    documentId,
    jobId: "job-1",
    strategy: "progressive-pdf",
    phase: "extracting",
    pageCursor: 5,
    sectionCursor: 0,
    objectCursor: 0,
    extractedTextBytes: 1024,
    chunkCursor: 0,
    embeddedChunkCursor: 0,
    retryCount: 0,
    coverage: "partial",
    fingerprint,
    terminalDiagnostics: [],
    learnedFurniture: [],
    createdAt: 100,
    updatedAt: 200,
  };
}

describe("page credit of an earlier large reading", () => {
  it.each([
    ["counts again from zero when the checkpoint is from the same reader", "@2", 0],
    ["keeps the count when the checkpoint is from another reader", "@1", 1],
  ])("%s", (_name, version, retryCount) => {
    const { store, cleanup } = freshStore();
    try {
      createCapsule(store, sampleCapsuleInput({ id: capsuleId }));
      addSourceToCapsule(store, capsuleId, sampleSourceInput("src-retry"));
      insertDocumentRow(store._internal.db, {
        id: documentId,
        capsuleId,
        sourceId: "src-retry",
        documentPath: "large.pdf",
        sizeBytes: 1024,
        mediaType: "application/pdf",
        contentHash: read.sourceContentHash,
        parserId: "progressive-pdf",
        parserVersion: read.parserVersion,
        lastExtractedAt: 100,
        status: "extracting",
        safeDisplayName: "large.pdf",
      });
      const scope = { store, capsuleId, documentId, fingerprint: read };
      const limits = { signal: undefined, maxRetryCount: 3 };
      // A reading that reports page 5 and never ends, as after a process exit.
      (startLargeReading(scope, limits) as StartedLargeReading).recordProgress({
        kind: "page",
        cursor: 5,
      });
      upsertExtractionCheckpoint(
        store._internal.db,
        checkpoint({ ...read, parserVersion: `progressive-pdf${version}` }),
      );

      const next = startLargeReading(scope, { ...limits, resumesAt: { kind: "page", cursor: 5 } });

      expect(next).toMatchObject({ kind: "started", retryCount });
    } finally {
      cleanup();
    }
  });
});
