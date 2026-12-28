// One stored version of a document: the exact rows its extraction, chunking and embedding wrote.
//
// Processing a document again replaces those rows. Until the new version is complete, the pod must
// keep answering from the previous one, so the run holds versions as raw, column-exact rows: it puts
// the previous version back while the new one waits for its vectors, publishes the new one in one
// transaction, and returns to the previous one when the new one failed or was stopped.
//
// A version is captured into memory or, when its size has no bound there (a large document read in
// page windows), held in temporary tables of the store's own connection. The new version of a large
// document is built beside the stored one instead (`staged-version.ts`); it is held here only where
// its rows are replaced at once, by a read that failed.

import type { DatabaseSync, StatementSync } from "node:sqlite";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import type { DocumentId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { deleteChunksForDocument } from "../chunking/chunker-persist.js";
import { WORK_PER_TURN } from "../parsers/stepped-work.js";
import { deleteLexicalRowsForDocument } from "./lexical-index-persist.js";
import { IndexingError } from "./types.js";
import { countVectorsForDocument, deleteVectorsForDocument } from "./vector-persist.js";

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

/**
 * What is known of a version that stays in the pod's own rows. It carries none of them: a view of the
 * rows in place, written back over themselves, would delete them first and then read nothing.
 */
export interface VersionInPlace {
  readonly inPlace: true;
  readonly document: RawTableRow;
  readonly vectorCount: number;
  readonly release?: undefined;
}

export interface DocumentVersion {
  readonly inPlace?: undefined;
  readonly document: RawTableRow;
  readonly extraction: ReadonlyMap<ExtractionTable, Iterable<RawTableRow>>;
  readonly parsedUnits: Iterable<RawTableRow>;
  readonly chunks: Iterable<RawTableRow>;
  readonly chunkLexicalRows: Iterable<RawTableRow>;
  readonly repositoryChunkLineRows: Iterable<RawTableRow>;
  readonly vectors: Iterable<RawTableRow>;
  readonly vectorCount: number;
  /** Frees what a held version occupies; the version cannot be read afterwards. */
  readonly release?: () => void;
}

type PublicationTable = "parsed_units" | "chunks" | "chunk_lexical_index" | "vectors";

export interface PreparedIndexRows {
  readonly insert: (table: PublicationTable) => number;
  readonly release: () => void;
  readonly committed: () => void;
}

interface PublicationTableCopy {
  readonly name: string;
  readonly columns: string;
}

let publicationSequence = 0;

function publicationRowWork(row: RawTableRow): number {
  // Include per-row SQLite work even for short rows, and give long values more of the turn.
  let bytes = 1024;
  for (const value of Object.values(row)) {
    if (typeof value === "string") bytes += 2 * value.length;
    else if (value instanceof Uint8Array) bytes += value.length;
  }
  return bytes;
}

async function loadPublicationTables(
  db: DatabaseSync,
  version: DocumentVersion,
  prefix: string,
  copies: Map<PublicationTable, PublicationTableCopy>,
  shouldStop: () => boolean,
): Promise<void> {
  const targets = [
    ["parsed_units", version.parsedUnits],
    ["chunks", version.chunks],
    ["chunk_lexical_index", version.chunkLexicalRows],
    ["vectors", version.vectors],
  ] as const;
  if (shouldStop()) return;
  let work = 0;
  for (const [table, rows] of targets) {
    let insert: StatementSync | undefined;
    for (const row of rows) {
      if (insert === undefined) {
        const name = `${prefix}_${table}`;
        db.exec(`CREATE TEMP TABLE ${name} AS SELECT * FROM main.${table} WHERE 0`);
        copies.set(table, { name, columns: Object.keys(row).join(", ") });
        insert = prepareRawInsert(db, `temp.${name}`, row);
      }
      insert.run(row);
      work += publicationRowWork(row);
      if (work < WORK_PER_TURN) continue;
      work = 0;
      await yieldToEventLoop();
      if (shouldStop()) return;
    }
  }
}

/** Loads raw rows into private temporary tables before opening the live write transaction. */
export async function prepareIndexRows(
  db: DatabaseSync,
  version: DocumentVersion,
  shouldStop: () => boolean,
): Promise<PreparedIndexRows> {
  publicationSequence += 1;
  const copies = new Map<PublicationTable, PublicationTableCopy>();
  const release = (): void => {
    for (const { name } of copies.values()) db.exec(`DROP TABLE IF EXISTS temp.${name}`);
  };
  try {
    await loadPublicationTables(
      db,
      version,
      `publish_${String(publicationSequence)}`,
      copies,
      shouldStop,
    );
  } catch (cause) {
    release();
    throw cause;
  }
  return {
    release,
    committed: (): void => {
      copies.clear();
    },
    insert: (table): number => {
      const copy = copies.get(table);
      if (copy === undefined) return 0;
      return Number(
        db
          .prepare(
            `INSERT INTO ${table} (${copy.columns}) SELECT ${copy.columns} FROM temp.${copy.name}`,
          )
          .run().changes,
      );
    },
  };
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

function documentVersion(
  db: DatabaseSync,
  document: RawTableRow,
  vectorCount: number,
  rowsOf: (table: string) => Iterable<RawTableRow>,
): DocumentVersion {
  return {
    document,
    vectorCount,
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

export function captureDocumentVersion(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): DocumentVersion | undefined {
  const document = selectDocumentRow(db, capsuleId, documentId);
  if (document === undefined) return undefined;
  const vectorCount = countVectorsForDocument(db, capsuleId, documentId);
  return documentVersion(db, document, vectorCount, (table) =>
    selectRowsForDocument(db, table, capsuleId, documentId),
  );
}

export function versionInPlace(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): VersionInPlace | undefined {
  const document = selectDocumentRow(db, capsuleId, documentId);
  if (document === undefined) return undefined;
  const vectorCount = countVectorsForDocument(db, capsuleId, documentId);
  return { inPlace: true, document, vectorCount };
}

/**
 * The same version, read from its store row by row whenever it is asked for. Only for writing it into
 * another store: in its own one the rows are gone before they are read.
 */
export function storedDocumentVersion(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): DocumentVersion | undefined {
  const document = selectDocumentRow(db, capsuleId, documentId);
  if (document === undefined) return undefined;
  const scope = { c: String(capsuleId), d: String(documentId) };
  const vectorCount = countVectorsForDocument(db, capsuleId, documentId);
  return documentVersion(db, document, vectorCount, (table) => ({
    [Symbol.iterator]: () =>
      iterateRows(db, table, "WHERE capsule_id = :c AND document_id = :d", scope),
  }));
}

function iterateRows(
  db: DatabaseSync,
  table: string,
  where: string,
  parameters: Readonly<Record<string, string>>,
): NodeJS.Iterator<RawTableRow> {
  return db.prepare(`SELECT * FROM ${table} ${where}`).iterate(parameters);
}

/** Copies rows as they are stored, one by one, into the same table of another store. */
export function copyRows(
  from: DatabaseSync,
  to: DatabaseSync,
  table: string,
  where: string,
  parameters: Readonly<Record<string, string>>,
): void {
  insertRawRows(to, table, {
    [Symbol.iterator]: () => iterateRows(from, table, where, parameters),
  });
}

function heldRows(db: DatabaseSync, heldTable: string): Iterable<RawTableRow> {
  return {
    [Symbol.iterator]: () => db.prepare(`SELECT * FROM temp.${heldTable} ORDER BY rowid`).iterate(),
  };
}

let heldVersions = 0;

/**
 * The same version, held outside memory: a large document has gigabytes of text and vectors. The
 * rows are copied as they are stored, so sealed columns stay sealed, into tables that only this
 * connection sees and SQLite removes with it. Whoever holds a version must `release` it.
 */
export function holdDocumentVersion(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): DocumentVersion | undefined {
  const document = selectDocumentRow(db, capsuleId, documentId);
  if (document === undefined) return undefined;
  heldVersions += 1;
  const prefix = `held_version_${String(heldVersions)}`;
  const heldTables: string[] = [];
  const release = (): void => {
    for (const heldTable of heldTables.splice(0)) db.exec(`DROP TABLE temp.${heldTable}`);
  };
  const vectorCount = countVectorsForDocument(db, capsuleId, documentId);
  try {
    const version = documentVersion(db, document, vectorCount, (table) => {
      const heldTable = `${prefix}_${table}`;
      db.prepare(
        `CREATE TEMP TABLE ${heldTable} AS SELECT * FROM main.${table} ` +
          "WHERE capsule_id = :c AND document_id = :d",
      ).run({ c: String(capsuleId), d: String(documentId) });
      heldTables.push(heldTable);
      return heldRows(db, heldTable);
    });
    return { ...version, release };
  } catch (cause) {
    release();
    throw cause;
  }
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

function prepareRawInsert(db: DatabaseSync, table: string, row: RawTableRow): StatementSync {
  const columns = Object.keys(row);
  return db.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns
      .map((column) => `:${column}`)
      .join(", ")})`,
  );
}

export function insertRawRows(
  db: DatabaseSync,
  table: string,
  rows: Iterable<RawTableRow>,
): number {
  let insert: StatementSync | undefined;
  let count = 0;
  for (const row of rows) {
    insert ??= prepareRawInsert(db, table, row);
    insert.run(row as Record<string, SqlCellValue>);
    count += 1;
  }
  return count;
}

/**
 * Replaces the document's rows with this version, inside the caller's transaction. Deleting the
 * parsed units cascades away whatever is stored now (chunks, their lexical rows and vectors), which
 * frees the ids. `vectors` are the version's rows the pod's current model accepts; `status`
 * overrides the stored one. Returns how many vectors were written.
 */
export function writeDocumentVersion(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  version: DocumentVersion,
  options: {
    readonly vectors: Iterable<RawTableRow>;
    readonly status?: string;
    readonly preparedIndex?: PreparedIndexRows;
  },
): number {
  const scope = { c: String(capsuleId), d: String(documentId) };
  const removeUnits = db.prepare(
    "DELETE FROM parsed_units WHERE capsule_id = :c AND document_id = :d",
  );
  // Remove the scoped children in bulk before the unit rows. The parsed-unit index lets SQLite
  // check each unit's remaining references without scanning the other documents' passages.
  const prepared = options.preparedIndex;
  if (prepared !== undefined) {
    deleteLexicalRowsForDocument(db, capsuleId, documentId);
    deleteVectorsForDocument(db, capsuleId, documentId);
  }
  deleteChunksForDocument(db, capsuleId, documentId);
  removeUnits.run(scope);
  for (const table of EXTRACTION_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE capsule_id = :c AND document_id = :d`).run(scope);
    insertRawRows(db, table, version.extraction.get(table) ?? []);
  }
  if (prepared === undefined) {
    insertRawRows(db, "parsed_units", version.parsedUnits);
    insertRawRows(db, "chunks", version.chunks);
    insertRawRows(db, "chunk_lexical_index", version.chunkLexicalRows);
  } else {
    prepared.insert("parsed_units");
    prepared.insert("chunks");
    prepared.insert("chunk_lexical_index");
  }
  insertRawRows(db, "repository_chunk_line_ranges", version.repositoryChunkLineRows);
  const vectorCount = prepared?.insert("vectors") ?? insertRawRows(db, "vectors", options.vectors);
  writeDocumentRow(db, documentId, version.document, options.status);
  return vectorCount;
}
