// SQLite persistence helpers for the discovery layer (Issue #194). Every helper here is a
// prepared-statement wrapper around a single table; the transaction boundary lives in
// extract.ts so a per-file failure rolls back exactly the rows from that file.
//
// Document writes use an UPSERT rather than INSERT OR REPLACE. REPLACE deletes the existing
// document row before inserting the replacement, which would cascade through long-lived child
// tables such as document_blobs. The volatile extraction dependents are still cleaned explicitly
// via deleteDependentRows, keeping re-extract idempotent without deleting historical PDF blobs.

import type {
  DocumentId,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  PageRecord,
  ParsedUnit,
  ParserDiagnostic,
  SectionRecord,
} from "@oscharko-dev/keiko-contracts";
import type { DatabaseSync } from "node:sqlite";

import { sectionPathHash } from "../section-path-hash.js";
import type { StoreContentCipher } from "../store-content-cipher.js";

const INSERT_DOCUMENT_SQL = [
  "INSERT INTO documents (",
  "  id, capsule_id, source_id, document_path, size_bytes, media_type,",
  "  content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name",
  ") VALUES (",
  "  :id, :capsule_id, :source_id, :document_path, :size_bytes, :media_type,",
  "  :content_hash, :parser_id, :parser_version, :last_extracted_at, :status, :safe_display_name",
  ")",
  "ON CONFLICT(id) DO UPDATE SET",
  "  capsule_id = excluded.capsule_id,",
  "  source_id = excluded.source_id,",
  "  document_path = excluded.document_path,",
  "  size_bytes = excluded.size_bytes,",
  "  media_type = excluded.media_type,",
  "  blob_ref = CASE",
  "    WHEN documents.content_hash = excluded.content_hash THEN documents.blob_ref",
  "    ELSE NULL",
  "  END,",
  "  content_hash = excluded.content_hash,",
  "  parser_id = excluded.parser_id,",
  "  parser_version = excluded.parser_version,",
  "  last_extracted_at = excluded.last_extracted_at,",
  "  status = excluded.status,",
  "  safe_display_name = excluded.safe_display_name",
].join(" ");

const INSERT_DOCUMENT_TEXT_SQL = [
  "INSERT OR REPLACE INTO document_texts (",
  "  capsule_id, document_id, normalized_text",
  ") VALUES (",
  "  :capsule_id, :document_id, :normalized_text",
  ")",
].join(" ");

const INSERT_PAGE_SQL = [
  "INSERT INTO pages (",
  "  capsule_id, document_id, page_number, page_label, character_start, character_end,",
  "  bbox_x, bbox_y, bbox_w, bbox_h",
  ") VALUES (",
  "  :capsule_id, :document_id, :page_number, :page_label, :character_start, :character_end,",
  "  :bbox_x, :bbox_y, :bbox_w, :bbox_h",
  ")",
].join(" ");

const INSERT_SECTION_SQL = [
  "INSERT INTO sections (",
  "  capsule_id, document_id, section_path_json, section_path_hash, character_start, character_end",
  ") VALUES (",
  "  :capsule_id, :document_id, :section_path_json, :section_path_hash, :character_start, :character_end",
  ")",
].join(" ");

const INSERT_PARSED_UNIT_SQL = [
  "INSERT INTO parsed_units (",
  "  id, capsule_id, document_id, kind, page_number, page_label, section_path_json,",
  "  json_pointer, table_name, row_index, heading_path_json, anchor_id, unsupported_reason,",
  "  character_start, character_end",
  ") VALUES (",
  "  :id, :capsule_id, :document_id, :kind, :page_number, :page_label, :section_path_json,",
  "  :json_pointer, :table_name, :row_index, :heading_path_json, :anchor_id, :unsupported_reason,",
  "  :character_start, :character_end",
  ")",
].join(" ");

const INSERT_DIAGNOSTIC_SQL = [
  "INSERT INTO parser_diagnostics (",
  "  id, capsule_id, document_id, severity, code, message, page_number, created_at",
  ") VALUES (",
  "  :id, :capsule_id, :document_id, :severity, :code, :message, :page_number, :created_at",
  ")",
].join(" ");

const DELETE_PAGES_SQL = "DELETE FROM pages WHERE capsule_id = :c AND document_id = :d";
const DELETE_SECTIONS_SQL = "DELETE FROM sections WHERE capsule_id = :c AND document_id = :d";
const DELETE_DOCUMENT_TEXT_SQL =
  "DELETE FROM document_texts WHERE capsule_id = :c AND document_id = :d";
const DELETE_PARSED_UNITS_SQL =
  "DELETE FROM parsed_units WHERE capsule_id = :c AND document_id = :d";
// The live read receipt (large-reading-retry.ts) owns the retry count for this document. It survives
// replacing the reading's rows. Deleting the document removes its receipt with it.
export const READ_STARTED_CODE = "READ_STARTED";

const DELETE_DIAGNOSTICS_SQL = `DELETE FROM parser_diagnostics WHERE capsule_id = :c AND document_id = :d AND code <> '${READ_STARTED_CODE}'`;
const DELETE_CAPSULE_DIAGNOSTICS_BY_CODE_SQL =
  "DELETE FROM parser_diagnostics WHERE capsule_id = :c AND document_id IS NULL AND code = :code";
const SELECT_DOCUMENT_TEXT_SQL =
  "SELECT normalized_text FROM document_texts WHERE capsule_id = :c AND document_id = :d";

// ─── Bounded large-document text windows (Epic #1160, Issue #1286) ─────────────
const INSERT_DOCUMENT_TEXT_WINDOW_SQL = [
  "INSERT OR REPLACE INTO document_text_windows (",
  "  capsule_id, document_id, window_index, character_start, character_end, normalized_text",
  ") VALUES (",
  "  :capsule_id, :document_id, :window_index, :character_start, :character_end, :normalized_text",
  ")",
].join(" ");

const DELETE_DOCUMENT_TEXT_WINDOWS_SQL =
  "DELETE FROM document_text_windows WHERE capsule_id = :c AND document_id = :d";
const DELETE_EXTRACTION_CHECKPOINT_SQL =
  "DELETE FROM extraction_checkpoints WHERE capsule_id = :c AND document_id = :d";

// SQLite SUBSTR is 1-indexed; a document-relative char offset `s` maps to SUBSTR position `s + 1`.
const SELECT_DOCUMENT_TEXT_SPAN_SQL =
  "SELECT SUBSTR(normalized_text, :start + 1, :len) AS span FROM document_texts WHERE capsule_id = :c AND document_id = :d";

const SELECT_DOCUMENT_TEXT_WINDOW_SPAN_SQL = [
  "SELECT SUBSTR(normalized_text, :start - character_start + 1, :len) AS span",
  "FROM document_text_windows",
  "WHERE capsule_id = :c AND document_id = :d AND character_start <= :start AND character_end >= :end",
  "ORDER BY window_index ASC LIMIT 1",
].join(" ");

const SELECT_DOCUMENT_TEXT_WINDOWS_IN_RANGE_SQL = [
  "SELECT normalized_text, character_start, character_end",
  "FROM document_text_windows",
  "WHERE capsule_id = :c AND document_id = :d AND character_end > :from AND character_start < :to",
  "ORDER BY window_index ASC",
].join(" ");

// Encrypted-store span read: SQLite SUBSTR cannot slice a sealed envelope, so the encrypted path
// fetches the one bounded window that contains the span (with its character_start), decrypts that
// single window, and slices in JS. Returns the whole sealed window text so the caller decrypts once.
const SELECT_DOCUMENT_TEXT_WINDOW_FULL_SQL = [
  "SELECT normalized_text, character_start AS character_start",
  "FROM document_text_windows",
  "WHERE capsule_id = :c AND document_id = :d AND character_start <= :start AND character_end >= :end",
  "ORDER BY window_index ASC LIMIT 1",
].join(" ");
const SELECT_DOCUMENTS_FOR_SOURCE_SQL = [
  "SELECT id, document_path FROM documents",
  "WHERE capsule_id = :c AND source_id = :s",
  "ORDER BY document_path ASC",
].join(" ");
const DELETE_DOCUMENT_SQL = "DELETE FROM documents WHERE capsule_id = :c AND id = :d";
const DELETE_DOCUMENT_BY_ID_SQL = "DELETE FROM documents WHERE id = :id";
const SELECT_DOCUMENT_CAPSULE_BY_ID_SQL =
  "SELECT capsule_id, content_hash FROM documents WHERE id = :id";
const UPDATE_DOCUMENT_STATUS_SQL = [
  "UPDATE documents SET status = :status,",
  "  blob_ref = (SELECT content_hash FROM document_blobs",
  "    WHERE capsule_id = :c AND content_hash = documents.blob_ref)",
  "WHERE capsule_id = :c AND id = :d",
].join(" ");
const DELETE_UNREFERENCED_DOCUMENT_BLOBS_SQL = [
  "DELETE FROM document_blobs",
  "WHERE capsule_id = :c",
  "  AND NOT EXISTS (",
  "    SELECT 1 FROM documents",
  "    WHERE documents.capsule_id = document_blobs.capsule_id",
  "      AND documents.blob_ref = document_blobs.content_hash",
  "  )",
].join(" ");

type SqlValue = string | number | null | Uint8Array;
type SqlParams = Record<string, SqlValue>;

interface RunStatement {
  readonly run: (params?: SqlParams) => unknown;
}

interface GetStatement {
  readonly get: (params?: SqlParams) => unknown;
}

interface DiscoveryStatements {
  readonly insertDocument: RunStatement;
  readonly insertDocumentText: RunStatement;
  readonly insertPage: RunStatement;
  readonly insertSection: RunStatement;
  readonly insertParsedUnit: RunStatement;
  readonly insertDiagnostic: RunStatement;
  readonly deletePages: RunStatement;
  readonly deleteSections: RunStatement;
  readonly deleteDocumentText: RunStatement;
  readonly deleteParsedUnits: RunStatement;
  readonly deleteDiagnostics: RunStatement;
  readonly deleteCapsuleDiagnosticsByCode: RunStatement;
  readonly deleteDocument: RunStatement;
  readonly deleteDocumentById: RunStatement;
  readonly deleteUnreferencedDocumentBlobs: RunStatement;
  readonly selectDocumentCapsuleById: GetStatement;
  readonly selectDocumentText: GetStatement;
  readonly insertDocumentTextWindow: RunStatement;
  readonly deleteDocumentTextWindows: RunStatement;
  readonly deleteExtractionCheckpoint: RunStatement;
  readonly selectDocumentTextSpan: GetStatement;
  readonly selectDocumentTextWindowSpan: GetStatement;
  readonly selectDocumentTextWindowFull: GetStatement;
  readonly selectDocumentsForSource: {
    readonly all: (params?: SqlParams) => readonly unknown[];
  };
}

const statementsByDb = new WeakMap<DatabaseSync, DiscoveryStatements>();

function statements(db: DatabaseSync): DiscoveryStatements {
  const cached = statementsByDb.get(db);
  if (cached !== undefined) {
    return cached;
  }
  const prepared: DiscoveryStatements = {
    insertDocument: db.prepare(INSERT_DOCUMENT_SQL) as RunStatement,
    insertDocumentText: db.prepare(INSERT_DOCUMENT_TEXT_SQL) as RunStatement,
    insertPage: db.prepare(INSERT_PAGE_SQL) as RunStatement,
    insertSection: db.prepare(INSERT_SECTION_SQL) as RunStatement,
    insertParsedUnit: db.prepare(INSERT_PARSED_UNIT_SQL) as RunStatement,
    insertDiagnostic: db.prepare(INSERT_DIAGNOSTIC_SQL) as RunStatement,
    deletePages: db.prepare(DELETE_PAGES_SQL) as RunStatement,
    deleteSections: db.prepare(DELETE_SECTIONS_SQL) as RunStatement,
    deleteDocumentText: db.prepare(DELETE_DOCUMENT_TEXT_SQL) as RunStatement,
    deleteParsedUnits: db.prepare(DELETE_PARSED_UNITS_SQL) as RunStatement,
    deleteDiagnostics: db.prepare(DELETE_DIAGNOSTICS_SQL) as RunStatement,
    deleteCapsuleDiagnosticsByCode: db.prepare(
      DELETE_CAPSULE_DIAGNOSTICS_BY_CODE_SQL,
    ) as RunStatement,
    deleteDocument: db.prepare(DELETE_DOCUMENT_SQL) as RunStatement,
    deleteDocumentById: db.prepare(DELETE_DOCUMENT_BY_ID_SQL) as RunStatement,
    deleteUnreferencedDocumentBlobs: db.prepare(
      DELETE_UNREFERENCED_DOCUMENT_BLOBS_SQL,
    ) as RunStatement,
    selectDocumentCapsuleById: db.prepare(SELECT_DOCUMENT_CAPSULE_BY_ID_SQL) as GetStatement,
    selectDocumentText: db.prepare(SELECT_DOCUMENT_TEXT_SQL) as GetStatement,
    insertDocumentTextWindow: db.prepare(INSERT_DOCUMENT_TEXT_WINDOW_SQL) as RunStatement,
    deleteDocumentTextWindows: db.prepare(DELETE_DOCUMENT_TEXT_WINDOWS_SQL) as RunStatement,
    deleteExtractionCheckpoint: db.prepare(DELETE_EXTRACTION_CHECKPOINT_SQL) as RunStatement,
    selectDocumentTextSpan: db.prepare(SELECT_DOCUMENT_TEXT_SPAN_SQL) as GetStatement,
    selectDocumentTextWindowSpan: db.prepare(SELECT_DOCUMENT_TEXT_WINDOW_SPAN_SQL) as GetStatement,
    selectDocumentTextWindowFull: db.prepare(SELECT_DOCUMENT_TEXT_WINDOW_FULL_SQL) as GetStatement,
    selectDocumentsForSource: db.prepare(SELECT_DOCUMENTS_FOR_SOURCE_SQL) as {
      readonly all: (params?: SqlParams) => readonly unknown[];
    },
  };
  statementsByDb.set(db, prepared);
  return prepared;
}

export interface DocumentInsertRow {
  readonly id: DocumentId;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: string;
  readonly documentPath: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly contentHash: string;
  readonly parserId: string;
  readonly parserVersion: string;
  readonly lastExtractedAt: number;
  readonly status: string;
  readonly safeDisplayName: string;
}

export function insertDocumentRow(db: DatabaseSync, row: DocumentInsertRow): void {
  const prepared = statements(db);
  const existing = prepared.selectDocumentCapsuleById.get({ id: row.id }) as
    { readonly capsule_id: string; readonly content_hash: string } | undefined;
  if (existing !== undefined && existing.capsule_id !== row.capsuleId) {
    // Document ids are globally primary-keyed in the current schema. Production ids include the
    // capsule/source lineage, but older tests and seeds can collide across capsules; preserve the
    // legacy replacement behavior for that impossible production state while keeping same-capsule
    // re-extraction non-destructive for document_blobs.
    prepared.deleteDocumentById.run({ id: row.id });
    prepared.deleteUnreferencedDocumentBlobs.run({ c: existing.capsule_id });
  }
  prepared.insertDocument.run({
    id: row.id,
    capsule_id: row.capsuleId,
    source_id: row.sourceId,
    document_path: row.documentPath,
    size_bytes: row.sizeBytes,
    media_type: row.mediaType,
    content_hash: row.contentHash,
    parser_id: row.parserId,
    parser_version: row.parserVersion,
    last_extracted_at: row.lastExtractedAt,
    status: row.status,
    safe_display_name: row.safeDisplayName,
  });
}

export function deleteDependentRows(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): void {
  const params = { c: capsuleId, d: documentId };
  statements(db).deleteDocumentText.run(params);
  statements(db).deleteDocumentTextWindows.run(params);
  statements(db).deleteExtractionCheckpoint.run(params);
  statements(db).deletePages.run(params);
  statements(db).deleteSections.run(params);
  statements(db).deleteParsedUnits.run(params);
  statements(db).deleteDiagnostics.run(params);
}

export function insertDocumentTextRow(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  normalizedText: string,
): void {
  statements(db).insertDocumentText.run({
    capsule_id: capsuleId,
    document_id: documentId,
    normalized_text: cipher.sealText(normalizedText),
  });
}

interface DocumentTextRow {
  readonly normalized_text: string;
}

export function readDocumentTextRow(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): string | undefined {
  const row = statements(db).selectDocumentText.get({
    c: capsuleId,
    d: documentId,
  }) as DocumentTextRow | undefined;
  return row === undefined ? undefined : cipher.openText(row.normalized_text);
}

// ─── Bounded large-document text windows (Epic #1160, Issue #1286) ─────────────
export interface DocumentTextWindowInsertRow {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly documentId: DocumentId;
  readonly windowIndex: number;
  readonly characterStart: number;
  readonly characterEnd: number;
  readonly normalizedText: string;
}

export function insertDocumentTextWindowRow(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  row: DocumentTextWindowInsertRow,
): void {
  statements(db).insertDocumentTextWindow.run({
    capsule_id: String(row.capsuleId),
    document_id: String(row.documentId),
    window_index: row.windowIndex,
    character_start: row.characterStart,
    character_end: row.characterEnd,
    normalized_text: cipher.sealText(row.normalizedText),
  });
}

export function deleteDocumentTextWindows(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): void {
  statements(db).deleteDocumentTextWindows.run({ c: capsuleId, d: documentId });
}

interface SpanRow {
  readonly span: string | null;
}

interface WindowFullRow {
  readonly normalized_text: string;
  readonly character_start: number;
}

// Reads a bounded, document-relative character span without ever materializing the whole
// document text. Resolves from the one `document_text_windows` row that contains the span
// when a large document has bounded windows, otherwise falls back to `document_texts` for
// small files. Returns undefined when no text is stored for the document.
//
// Plaintext stores slice the span in SQLite via SUBSTR so the whole column never enters JS. Encrypted
// stores cannot SUBSTR a sealed envelope, so they decrypt exactly one bounded unit — the small-document
// row or the single window that contains the span — and slice in JS. The Issue #1286 memory bound holds
// either way: a window is bounded and a document_texts row is only used for small documents.
export function readDocumentTextSpan(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  charStart: number,
  charEnd: number,
): string | undefined {
  const start = Math.max(0, Math.floor(charStart));
  const end = Math.max(start, Math.floor(charEnd));
  const len = end - start;
  const c = String(capsuleId);
  const d = String(documentId);
  if (!cipher.isEncrypted) {
    const windowed = statements(db).selectDocumentTextWindowSpan.get({ c, d, start, end, len }) as
      SpanRow | undefined;
    if (windowed !== undefined) {
      return windowed.span ?? "";
    }
    const single = statements(db).selectDocumentTextSpan.get({ c, d, start, len }) as
      SpanRow | undefined;
    return single === undefined ? undefined : (single.span ?? "");
  }
  const windowed = statements(db).selectDocumentTextWindowFull.get({ c, d, start, end }) as
    WindowFullRow | undefined;
  if (windowed !== undefined) {
    const offset = start - windowed.character_start;
    return cipher.openText(windowed.normalized_text).slice(offset, offset + len);
  }
  const single = statements(db).selectDocumentText.get({ c, d }) as DocumentTextRow | undefined;
  if (single !== undefined) {
    return cipher.openText(single.normalized_text).slice(start, start + len);
  }
  return undefined;
}

export interface DocumentTextRange {
  readonly text: string;
  /** The document offset `text` starts at. */
  readonly from: number;
}

/**
 * The stored text from `from` to `to`, joined across the windows of a progressively extracted
 * document. Offsets count as the extraction counted them, in string units.
 */
export function readDocumentTextRange(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  from: number,
  to: number,
): DocumentTextRange | undefined {
  const key = { c: String(capsuleId), d: String(documentId) };
  const windows = db
    .prepare(SELECT_DOCUMENT_TEXT_WINDOWS_IN_RANGE_SQL)
    .all({ ...key, from, to }) as unknown as readonly (WindowFullRow & {
    readonly character_end: number;
  })[];
  const first = windows[0];
  if (first !== undefined) {
    if (first.character_start > from) return undefined;
    const parts: string[] = [];
    let next = first.character_start;
    for (const window of windows) {
      if (window.character_start !== next) return undefined;
      const text = cipher.openText(window.normalized_text);
      next += text.length;
      if (next !== window.character_end) return undefined;
      parts.push(
        text.slice(Math.max(0, from - window.character_start), to - window.character_start),
      );
    }
    return { text: parts.join(""), from };
  }
  const single = statements(db).selectDocumentText.get(key) as DocumentTextRow | undefined;
  if (single === undefined) return undefined;
  return { text: cipher.openText(single.normalized_text).slice(from, to), from };
}

export interface PersistedSourceDocumentRow {
  readonly id: DocumentId;
  readonly document_path: string;
}

export function listPersistedDocumentsForSource(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): readonly PersistedSourceDocumentRow[] {
  const rows = statements(db).selectDocumentsForSource.all({
    c: capsuleId,
    s: sourceId,
  });
  return rows as readonly PersistedSourceDocumentRow[];
}

export function deleteDocumentRow(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): void {
  deleteDependentRows(db, capsuleId, documentId);
  statements(db).deleteDocument.run({ c: capsuleId, d: documentId });
  collectGarbageDocumentBlobs(db, capsuleId);
}

export function collectGarbageDocumentBlobs(db: DatabaseSync, capsuleId: KnowledgeCapsuleId): void {
  statements(db).deleteUnreferencedDocumentBlobs.run({ c: capsuleId });
}

/** Removes one stored original inside the transaction that withdraws its document. */
export function withdrawStoredDocumentBlob(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): void {
  const hash = readExistingDocumentRow(db, capsuleId, documentId)?.blob_ref;
  if (typeof hash !== "string") return;
  db.prepare("UPDATE documents SET blob_ref = NULL WHERE capsule_id = :c AND id = :d").run({
    c: capsuleId,
    d: documentId,
  });
  db.prepare(`${DELETE_UNREFERENCED_DOCUMENT_BLOBS_SQL} AND content_hash = :hash`).run({
    c: capsuleId,
    hash,
  });
}

export function updateDocumentStatusRow(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  status: DocumentInsertRow["status"],
): void {
  db.prepare(UPDATE_DOCUMENT_STATUS_SQL).run({
    status,
    c: capsuleId,
    d: documentId,
  });
}

export function insertPageRow(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  page: PageRecord,
): void {
  statements(db).insertPage.run({
    capsule_id: capsuleId,
    document_id: page.documentId,
    page_number: page.pageNumber,
    page_label: page.pageLabel ?? null,
    character_start: page.characterStart,
    character_end: page.characterEnd,
    bbox_x: page.boundingBox?.x ?? null,
    bbox_y: page.boundingBox?.y ?? null,
    bbox_w: page.boundingBox?.w ?? null,
    bbox_h: page.boundingBox?.h ?? null,
  });
}

// A document may repeat a heading path: a multilingual leaflet sets the same title over each
// language version, a manual repeats "Notes" under one parent. The store keeps one row per
// (document, section path) — the hashed unique index that survives randomized label encryption —
// so a repeated path used to abort the whole file's transaction with a raw SQLite constraint
// error. Every parser's sections reach the store through this one function, so the repeat is
// resolved here, once, for every format: the first occurrence keeps its path and each later one
// gets an ordinal suffix on its innermost title (never one a real heading already holds).
function sectionPathKey(sectionPath: readonly string[]): string {
  return JSON.stringify(sectionPath);
}

function withOrdinal(sectionPath: readonly string[], ordinal: number): readonly string[] {
  const suffix = `(${String(ordinal)})`;
  const last = sectionPath.at(-1);
  return last === undefined ? [suffix] : [...sectionPath.slice(0, -1), `${last} ${suffix}`];
}

export function disambiguateSectionPaths(
  sections: readonly SectionRecord[],
): readonly SectionRecord[] {
  const taken = new Set(sections.map((section) => sectionPathKey(section.sectionPath)));
  const seen = new Set<string>();
  return sections.map((section) => {
    const key = sectionPathKey(section.sectionPath);
    if (!seen.has(key)) {
      seen.add(key);
      return section;
    }
    let ordinal = 2;
    let candidate = withOrdinal(section.sectionPath, ordinal);
    while (taken.has(sectionPathKey(candidate))) {
      ordinal += 1;
      candidate = withOrdinal(section.sectionPath, ordinal);
    }
    taken.add(sectionPathKey(candidate));
    seen.add(sectionPathKey(candidate));
    return { ...section, sectionPath: candidate };
  });
}

// A section and its parsed unit can be emitted in different orders, with other
// unit kinds in between. Match the original path and exact span before sealing.
function sectionMatchKey(section: SectionRecord): string {
  return JSON.stringify([
    section.documentId,
    section.sectionPath,
    section.characterStart,
    section.characterEnd,
  ]);
}

export function resolveDocumentStructure(
  sections: readonly SectionRecord[],
  units: readonly ParsedUnit[],
): { readonly sections: readonly SectionRecord[]; readonly units: readonly ParsedUnit[] } {
  const resolved = disambiguateSectionPaths(sections);
  if (resolved.every((section, index) => section === sections[index])) return { sections, units };

  // A parser can emit the same title twice at one offset. Use each assignment
  // once, in occurrence order, even there.
  const matches = new Map<string, SectionRecord[]>();
  sections.forEach((section, index) => {
    const key = sectionMatchKey(section);
    const group = matches.get(key) ?? [];
    group.push(resolved[index] ?? section);
    matches.set(key, group);
  });
  for (const group of matches.values()) group.reverse();
  const aligned = units.map((unit) => {
    if (unit.kind !== "section") return unit;
    const match = matches.get(sectionMatchKey(unit))?.pop();
    return match === undefined ? unit : { ...unit, sectionPath: match.sectionPath };
  });
  return { sections: resolved, units: aligned };
}

export function insertSectionRow(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  capsuleId: KnowledgeCapsuleId,
  section: SectionRecord,
): void {
  const sectionPathJson = JSON.stringify(section.sectionPath);
  statements(db).insertSection.run({
    capsule_id: capsuleId,
    document_id: section.documentId,
    section_path_json: cipher.sealText(sectionPathJson),
    section_path_hash: sectionPathHash(section.sectionPath),
    character_start: section.characterStart,
    character_end: section.characterEnd,
  });
}

// Mutable record shape — `Statement.run` requires `Record<string, SQLInputValue>`, which
// rejects `readonly` field signatures.
type ParsedUnitParams = Record<string, string | number | null>;

function parsedUnitParams(
  cipher: StoreContentCipher,
  capsuleId: KnowledgeCapsuleId,
  unitId: string,
  unit: ParsedUnit,
): ParsedUnitParams {
  const base: ParsedUnitParams = {
    id: unitId,
    capsule_id: String(capsuleId),
    document_id: String(unit.documentId),
    kind: unit.kind,
    page_number: null,
    page_label: null,
    section_path_json: null,
    json_pointer: null,
    table_name: null,
    row_index: null,
    heading_path_json: null,
    anchor_id: null,
    unsupported_reason: null,
    character_start: null,
    character_end: null,
  };
  return populateUnitFields(base, unit, cipher);
}

function populateUnitFields(
  base: ParsedUnitParams,
  unit: ParsedUnit,
  cipher: StoreContentCipher,
): ParsedUnitParams {
  if (unit.kind === "page") {
    return {
      ...base,
      page_number: unit.pageNumber,
      page_label: unit.pageLabel ?? null,
      character_start: unit.characterStart,
      character_end: unit.characterEnd,
    };
  }
  if (unit.kind === "section") {
    return {
      ...base,
      section_path_json: cipher.sealText(JSON.stringify(unit.sectionPath)),
      character_start: unit.characterStart,
      character_end: unit.characterEnd,
    };
  }
  if (unit.kind === "json-path") {
    return {
      ...base,
      json_pointer: unit.jsonPointer,
      character_start: unit.characterStart,
      character_end: unit.characterEnd,
    };
  }
  if (unit.kind === "csv-row") {
    return {
      ...base,
      table_name: unit.tableName,
      row_index: unit.rowIndex,
      character_start: unit.characterStart,
      character_end: unit.characterEnd,
    };
  }
  if (unit.kind === "html-block") {
    return htmlBlockParams(base, unit, cipher);
  }
  return { ...base, unsupported_reason: unit.reason };
}

function htmlBlockParams(
  base: ParsedUnitParams,
  unit: Extract<ParsedUnit, { readonly kind: "html-block" }>,
  cipher: StoreContentCipher,
): ParsedUnitParams {
  return {
    ...base,
    heading_path_json:
      unit.headingPath !== undefined ? cipher.sealText(JSON.stringify(unit.headingPath)) : null,
    // Sealed at rest like heading_path_json: an in-document anchor slug can echo manual content,
    // so encrypted stores must never hold it as cleartext (#1855). NULL when the block carries
    // no anchor keeps existing html-block rows unchanged.
    anchor_id: unit.anchorId !== undefined ? cipher.sealText(unit.anchorId) : null,
    character_start: unit.characterStart,
    character_end: unit.characterEnd,
  };
}

export function insertParsedUnitRow(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  capsuleId: KnowledgeCapsuleId,
  unitId: string,
  unit: ParsedUnit,
): void {
  statements(db).insertParsedUnit.run(parsedUnitParams(cipher, capsuleId, unitId, unit));
}

export function insertDiagnosticRow(
  db: DatabaseSync,
  params: {
    readonly id: string;
    readonly capsuleId: KnowledgeCapsuleId;
    readonly diagnostic: ParserDiagnostic;
    readonly createdAt: number;
  },
): void {
  statements(db).insertDiagnostic.run({
    id: params.id,
    capsule_id: params.capsuleId,
    document_id: params.diagnostic.documentId ?? null,
    severity: params.diagnostic.severity,
    code: params.diagnostic.code,
    message: params.diagnostic.message,
    page_number: params.diagnostic.pageNumber ?? null,
    created_at: params.createdAt,
  });
}

interface PageDiagnosticRow {
  readonly severity: ParserDiagnostic["severity"];
  readonly code: string;
  readonly message: string;
  readonly page_number: number;
}

/** What earlier runs reported about single pages of the document, in page order. */
export function selectPageDiagnostics(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): readonly ParserDiagnostic[] {
  const rows = db
    .prepare(
      "SELECT severity, code, message, page_number FROM parser_diagnostics " +
        "WHERE capsule_id = :c AND document_id = :d AND page_number IS NOT NULL " +
        "ORDER BY page_number ASC, id ASC",
    )
    .all({ c: capsuleId, d: documentId }) as unknown as readonly PageDiagnosticRow[];
  return rows.map(({ page_number: pageNumber, ...row }) => ({ ...row, documentId, pageNumber }));
}

// Capsule-level diagnostics (document_id NULL) carry walk-scoped warnings such as the
// discovery-limit truncation notice; the code-scoped delete lets a new run clear ONLY its own
// warning class without touching per-document parser diagnostics.
export function deleteCapsuleDiagnosticsByCode(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  code: string,
): void {
  statements(db).deleteCapsuleDiagnosticsByCode.run({ c: capsuleId, code });
}

interface ExistingDocumentRow {
  readonly content_hash: string;
  readonly blob_ref: string | null;
  readonly status: string;
  readonly size_bytes: number;
  readonly media_type: string;
  readonly parser_id: string;
  readonly parser_version: string;
  readonly last_extracted_at: number;
  readonly safe_display_name: string;
  readonly document_path: string;
  readonly source_id: string;
}

export function readExistingDocumentRow(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): ExistingDocumentRow | undefined {
  const row = db
    .prepare("SELECT * FROM documents WHERE capsule_id = :c AND id = :d")
    .get({ c: capsuleId, d: documentId });
  return row === undefined ? undefined : (row as unknown as ExistingDocumentRow);
}
