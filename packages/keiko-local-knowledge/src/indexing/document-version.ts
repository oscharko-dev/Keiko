// One stored version of a document: the exact rows its extraction, chunking and embedding wrote.
//
// Processing a document again replaces those rows. Until the new version is complete, the pod must
// keep answering from the previous one, so the run holds versions as raw, column-exact rows: it puts
// the previous version back while the new one waits for its vectors, publishes the new one in one
// transaction, and returns to the previous one when the new one failed or was stopped.

import type { DatabaseSync } from "node:sqlite";

import type { DocumentId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { IndexingError } from "./types.js";

/**
 * Ends a transaction that failed. SQLite ends it by itself on a full disk; a second `ROLLBACK` would
 * then throw and hide the first cause.
 */
export function rollBackFailedTransaction(db: DatabaseSync): void {
  if (db.isTransaction) db.exec("ROLLBACK");
}

type SqlCellValue = string | number | bigint | Uint8Array | null;
export type RawTableRow = Readonly<Record<string, SqlCellValue>>;

// Extraction rewrites these per-document tables before chunking. A restore that left them on the
// failed or cancelled attempt served the discarded text under the restored hash and revision
// (#4885 FU-1219-11), so they are captured and put back with everything else. The text windows and the
// checkpoint belong to a large document: a file that grew into one and is then restored would
// otherwise answer with the old passages' offsets in the new windows.
export const EXTRACTION_TABLES = [
  "document_texts",
  "document_text_windows",
  "extraction_checkpoints",
  "pages",
  "sections",
] as const;
type ExtractionTable = (typeof EXTRACTION_TABLES)[number];

export interface DocumentVersion {
  readonly document: RawTableRow;
  readonly extraction: ReadonlyMap<ExtractionTable, readonly RawTableRow[]>;
  readonly parsedUnits: readonly RawTableRow[];
  readonly chunks: readonly RawTableRow[];
  readonly chunkLexicalRows: readonly RawTableRow[];
  readonly repositoryChunkLineRows: readonly RawTableRow[];
  readonly vectors: readonly RawTableRow[];
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = :name").get({
      name: table,
    }) !== undefined
  );
}

function selectRowsForDocument(
  db: DatabaseSync,
  table: string,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): readonly RawTableRow[] {
  const rows = db
    .prepare(`SELECT * FROM ${table} WHERE capsule_id = :c AND document_id = :d`)
    .all({ c: String(capsuleId), d: String(documentId) });
  return rows;
}

function selectDocumentRow(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): RawTableRow | undefined {
  return db
    .prepare("SELECT * FROM documents WHERE capsule_id = :c AND id = :d")
    .get({ c: String(capsuleId), d: String(documentId) });
}

export function captureDocumentVersion(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): DocumentVersion | undefined {
  const document = selectDocumentRow(db, capsuleId, documentId);
  if (document === undefined) return undefined;
  const rowsOf = (table: string): readonly RawTableRow[] =>
    selectRowsForDocument(db, table, capsuleId, documentId);
  return {
    document,
    extraction: new Map(EXTRACTION_TABLES.map((table) => [table, rowsOf(table)])),
    parsedUnits: rowsOf("parsed_units"),
    chunks: rowsOf("chunks"),
    chunkLexicalRows: rowsOf("chunk_lexical_index"),
    repositoryChunkLineRows: tableExists(db, "repository_chunk_line_ranges")
      ? rowsOf("repository_chunk_line_ranges")
      : [],
    vectors: rowsOf("vectors"),
  };
}

function requiredDocumentCell(row: RawTableRow, key: string, documentId: DocumentId): SqlCellValue {
  const value = row[key];
  if (value === undefined) {
    throw new IndexingError(
      "PERSISTENCE_FAILED",
      `document snapshot for ${String(documentId)} is missing column ${key}`,
    );
  }
  return value;
}

const WRITE_DOCUMENT_ROW_SQL = [
  "UPDATE documents SET",
  "  size_bytes = :size_bytes, media_type = :media_type, content_hash = :content_hash,",
  "  parser_id = :parser_id, parser_version = :parser_version,",
  // A connector names a document after its page title, so the name belongs to the text it names.
  "  safe_display_name = :safe_display_name,",
  "  last_extracted_at = :last_extracted_at, status = :status,",
  // A blob may have been collected as unreferenced meanwhile; a reference to a blob that
  // is gone would promise a preview that cannot open, so only a blob that still exists comes back.
  "  blob_ref = (SELECT content_hash FROM document_blobs",
  "    WHERE capsule_id = :capsule_id AND content_hash = :blob_ref)",
  "WHERE capsule_id = :capsule_id AND id = :id",
].join(" ");

// Writes the version's own `documents.content_hash` with the rest of the extraction-derived columns.
// This is what makes a future refresh retry a page whose update failed instead of treating the
// previous content as already caught up: the next run's freshly computed content hash for the
// (still-changed) page will no longer match.
function writeDocumentRow(
  db: DatabaseSync,
  documentId: DocumentId,
  row: RawTableRow,
  status: string | undefined,
): void {
  const cell = (key: string): SqlCellValue => requiredDocumentCell(row, key, documentId);
  db.prepare(WRITE_DOCUMENT_ROW_SQL).run({
    size_bytes: cell("size_bytes"),
    media_type: cell("media_type"),
    content_hash: cell("content_hash"),
    parser_id: cell("parser_id"),
    parser_version: cell("parser_version"),
    safe_display_name: cell("safe_display_name"),
    last_extracted_at: cell("last_extracted_at"),
    status: status ?? cell("status"),
    blob_ref: row.blob_ref ?? null,
    capsule_id: cell("capsule_id"),
    id: cell("id"),
  });
}

function insertRawRows(db: DatabaseSync, table: string, rows: Iterable<RawTableRow>): void {
  let insert: ReturnType<DatabaseSync["prepare"]> | undefined;
  for (const row of rows) {
    if (insert === undefined) {
      const columns = Object.keys(row);
      insert = db.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns
          .map((column) => `:${column}`)
          .join(", ")})`,
      );
    }
    insert.run(row);
  }
}

/** Copies one raw row at a time between stores using the same schema and content cipher. */
export function copyRows(
  from: DatabaseSync,
  to: DatabaseSync,
  table: string,
  where: string,
  params: Readonly<Record<string, SqlCellValue>>,
): void {
  insertRawRows(to, table, from.prepare(`SELECT * FROM ${table} ${where}`).iterate(params));
}

/**
 * Replaces the document's rows with this version, inside the caller's transaction. Deleting the
 * parsed units cascades away whatever is stored now (chunks, their lexical rows and vectors), which
 * frees the ids. `vectors` are the version's rows the pod's current model accepts; `status`
 * overrides the stored one.
 */
export function writeDocumentVersion(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  version: DocumentVersion,
  options: { readonly vectors: readonly RawTableRow[]; readonly status?: string },
): void {
  const scope = { c: String(capsuleId), d: String(documentId) };
  db.prepare("DELETE FROM parsed_units WHERE capsule_id = :c AND document_id = :d").run(scope);
  for (const table of EXTRACTION_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE capsule_id = :c AND document_id = :d`).run(scope);
    insertRawRows(db, table, version.extraction.get(table) ?? []);
  }
  insertRawRows(db, "parsed_units", version.parsedUnits);
  insertRawRows(db, "chunks", version.chunks);
  insertRawRows(db, "chunk_lexical_index", version.chunkLexicalRows);
  insertRawRows(db, "repository_chunk_line_ranges", version.repositoryChunkLineRows);
  insertRawRows(db, "vectors", options.vectors);
  writeDocumentRow(db, documentId, version.document, options.status);
}
