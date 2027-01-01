// A replacement is built beside the stored version. Questions use the live rows until one
// transaction publishes the complete replacement. An unpublished version disappears with its
// staging store, so a stopped process leaves the previous version complete.
// A page-windowed run can mirror its active checkpoint. Buffered documents can wait in a shared
// embedding batch, so their live checkpoints stay with the versions that are still answering.

import type { DatabaseSync } from "node:sqlite";

import type { DocumentId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { countChunksForDocument } from "../chunking/chunker-persist.js";
import { openStagingStore, type KnowledgeStore } from "../store.js";
import { READ_STARTED_CODE } from "../discovery/persist.js";
import { showProgressIn } from "./checkpoint-persist.js";
import {
  EXTRACTION_TABLES,
  copyRows,
  prepareIndexRows,
  storedDocumentVersion,
  writeDocumentVersion,
  type PreparedIndexRows,
} from "./document-version.js";
import { holdCheckpoint, putBackCheckpoint, type HeldCheckpoint } from "./running-index-record.js";

export interface StagedVersion {
  readonly store: KnowledgeStore;
  /** Only a bounded replacement mirrors its progress over the previous checkpoint. */
  readonly held: HeldCheckpoint | undefined;
}

export interface StageOptions {
  /** Starts from the stored text, for a document that is only cut and embedded again. */
  readonly keepsText: boolean;
  readonly mirrorsProgress: boolean;
  /** Progress metadata left by an interrupted version. Its staged rows were lost. */
  readonly interrupted: HeldCheckpoint | undefined;
}

const BY_DOCUMENT = "WHERE capsule_id = :c AND document_id = :d";
const READING_DIAGNOSTICS = `${BY_DOCUMENT} AND code <> '${READ_STARTED_CODE}'`;

export function stageVersion(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  { keepsText, mirrorsProgress, interrupted }: StageOptions,
): StagedVersion {
  const { db } = store._internal;
  const held: HeldCheckpoint | undefined = mirrorsProgress
    ? { ...holdCheckpoint(db, capsuleId, documentId), keepsLiveRetryCount: true }
    : undefined;
  const staging = openStagingStore(store);
  const target = staging._internal.db;
  const scope = { c: String(capsuleId), d: String(documentId) };
  const source = "(SELECT source_id FROM documents WHERE capsule_id = :c AND id = :d)";
  try {
    target.exec("BEGIN");
    copyRows(db, target, "capsules", "WHERE id = :c", { c: scope.c });
    copyRows(db, target, "knowledge_sources", `WHERE id = ${source}`, scope);
    copyRows(db, target, "capsule_sources", `WHERE capsule_id = :c AND id = ${source}`, scope);
    copyRows(db, target, "documents", "WHERE capsule_id = :c AND id = :d", scope);
    copyRows(db, target, "parser_diagnostics", READING_DIAGNOSTICS, scope);
    if (keepsText) {
      for (const table of [...EXTRACTION_TABLES, "parsed_units"]) {
        copyRows(db, target, table, BY_DOCUMENT, scope);
      }
    } else if (held !== undefined) {
      putBackCheckpoint(target, capsuleId, interrupted ?? held);
    }
    target.exec("COMMIT");
    if (held !== undefined) showProgressIn(target, db);
    return { store: staging, held };
  } catch (cause) {
    staging.close();
    throw cause;
  }
}

function moveDiagnostics(
  from: DatabaseSync,
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): void {
  const scope = { c: String(capsuleId), d: String(documentId) };
  db.prepare(`DELETE FROM parser_diagnostics ${READING_DIAGNOSTICS}`).run(scope);
  copyRows(from, db, "parser_diagnostics", READING_DIAGNOSTICS, scope);
}

/** Carries the replacement's sealed PDF into the live store before the document refers to it. */
function copyReferencedBlob(
  from: DatabaseSync,
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  reference: unknown,
): void {
  if (typeof reference !== "string") return;
  const scope = { capsule: String(capsuleId), hash: reference };
  const where = "WHERE capsule_id = :capsule AND content_hash = :hash";
  if (db.prepare(`SELECT 1 FROM document_blobs ${where}`).get(scope) === undefined) {
    copyRows(from, db, "document_blobs", where, scope);
  }
}

export function prepareStagedIndexRows(
  store: KnowledgeStore,
  staged: StagedVersion,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  shouldStop: () => boolean,
): Promise<PreparedIndexRows> {
  const version = storedDocumentVersion(staged.store._internal.db, capsuleId, documentId);
  if (version === undefined) throw new Error("the staged document is missing");
  return prepareIndexRows(store._internal.db, version, shouldStop);
}

/** Puts the staged version in the document's place, inside the caller's transaction. */
export function publishStagedRows(
  store: KnowledgeStore,
  staged: StagedVersion,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  preparedIndex?: PreparedIndexRows,
): void {
  const { db } = store._internal;
  const from = staged.store._internal.db;
  const version = storedDocumentVersion(from, capsuleId, documentId);
  const passages = countChunksForDocument(from, capsuleId, documentId);
  if (version?.vectorCount !== passages) {
    throw new Error("a document version may only be published with all its vectors");
  }
  copyReferencedBlob(from, db, capsuleId, version.document.blob_ref);
  const vectorsWritten = writeDocumentVersion(db, capsuleId, documentId, version, {
    vectors: version.vectors,
    ...(preparedIndex === undefined ? {} : { preparedIndex }),
  });
  if (vectorsWritten !== passages) {
    throw new Error("the published document is missing vectors");
  }
  moveDiagnostics(from, db, capsuleId, documentId);
}

/**
 * Leaves the version in place as it is, inside the caller's transaction: its checkpoint comes back,
 * and what was reported about the discarded version stays readable, as after any failed read.
 */
export function discardStagedRows(
  store: KnowledgeStore,
  staged: StagedVersion,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  keepLiveDiagnostics = false,
): void {
  const { db } = store._internal;
  if (staged.held !== undefined) putBackCheckpoint(db, capsuleId, staged.held);
  if (!keepLiveDiagnostics) moveDiagnostics(staged.store._internal.db, db, capsuleId, documentId);
}
