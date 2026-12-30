// Persistent on-disk schema for the Local Knowledge Connector capsule store (Epic #189,
// Issue #265). This module is PURE — no `node:sqlite` import, no fs, no clock — so it can
// live in the leaf `keiko-contracts` package without breaking ADR-0019 direction rule 1.
// The runtime that *applies* the DDL ships in issue #193; that runtime owns the
// `DatabaseSync` import, atomic file creation, and the migration runner.
//
// Schema-version model
// --------------------
//   * `LOCAL_KNOWLEDGE_SCHEMA_VERSION` (string `"1"`, from `local-knowledge.ts`) pins the
//     *in-memory* type-contract surface. A breaking type change adds a new literal member.
//   * `LOCAL_KNOWLEDGE_DB_SCHEMA_VERSION` (integer `38`, here) pins the *on-disk* DDL and is
//     stored via `PRAGMA user_version`. The two evolve independently — a new column with a
//     non-breaking JS-side mapping bumps only the DB version; a contract-breaking type
//     addition bumps only the string version.
//
// Lineage invariant
// -----------------
//   Every operational dependent table carries `capsule_id TEXT NOT NULL REFERENCES
//   capsules(id) ON DELETE CASCADE`. Documents, chunks, and vectors additionally carry
//   `source_id`; pages, sections, parsed units, chunks, and vectors additionally carry
//   `document_id`. The DB therefore enforces the Foundry-IQ "no global pool" rule — a
//   chunk or vector cannot exist outside of its capsule + source + document tuple.
//
//   Audit tables intentionally keep only metadata identifiers and do NOT cascade on capsule
//   deletion. A `capsule-deleted` audit event must remain durable after the capsule row and
//   operational index state are removed.
//
// Vector identity is denormalised onto every vector row (provider/modelId/dimensions/
// metric). When the active embedding model changes, stale vectors are detected by a single
// scan against the index `idx_vectors_capsule_identity` without joining back to `capsules`.
//
// Suspended-enforcement migrations (KEIKO-0371)
// ----------------------------------------------
//   `capsule_sources` is the FK TARGET of eight dependent tables (documents, chunks,
//   chunk_lexical_index, vectors, html_manual_sources, html_manual_page_fingerprints,
//   repository_pod_runs, repository_file_fingerprints), every one of them `ON DELETE CASCADE`.
//   SQLite fires FK actions for `DROP TABLE` exactly as it would for a real `DELETE`, so the
//   create/copy/DROP/rename rebuild used elsewhere in this file to converge an upgraded store
//   onto a new shape is NOT safe for this table: it would cascade-delete every dependent row.
//   A migration entry that sets `requiresForeignKeysSuspended: true` (see
//   `KnowledgeCapsuleMigration`) tells the runner in packages/keiko-local-knowledge/src/store.ts
//   to apply it in its own transaction with `PRAGMA foreign_keys = OFF` set beforehand (outside
//   any transaction — the pragma is a documented no-op once one is open) and restored to `ON`
//   immediately after, checking `PRAGMA foreign_key_check` before COMMIT so a row the rebuild
//   would orphan aborts the migration instead of corrupting the store. Omitted or `false` (every
//   migration below v33) keeps running exactly as before: batched with its neighbors in the
//   shared migration transaction, foreign keys enforced throughout.

export const LOCAL_KNOWLEDGE_DB_SCHEMA_VERSION = 38 as const;

// ─── DDL statements (applied in declared order) ──────────────────────────────────
// node:sqlite from Node 22 ships SQLite ≥ 3.45 which supports `STRICT`. Each statement is
// a single complete top-level statement so the runtime can apply them via either `exec`
// (batch) or one-shot `prepare(...).run()` without re-parsing.

const PRAGMA_FOREIGN_KEYS = "PRAGMA foreign_keys = ON;";

const CREATE_CAPSULES = `
CREATE TABLE capsules (
  id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  tags_json TEXT NOT NULL,
  source_routing_instructions TEXT,
  always_query INTEGER NOT NULL DEFAULT 0,
  retrieval_effort TEXT NOT NULL,
  output_mode TEXT NOT NULL,
  answer_grounding_policy TEXT NOT NULL,
  contextual_retrieval_enabled INTEGER,
  contextual_retrieval_model_id TEXT,
  contextual_retrieval_prompt_version TEXT,
  contextual_retrieval_strict INTEGER,
  contextual_retrieval_max_context_chars INTEGER,
  contextual_retrieval_document_context_max_chars INTEGER,
  model_use_policy_json TEXT,
  embedding_model_provider TEXT NOT NULL,
  embedding_model_id TEXT NOT NULL,
  embedding_model_revision TEXT,
  embedding_normalization TEXT,
  embedding_instruction_version TEXT,
  embedding_space_fingerprint TEXT,
  embedding_dimensions_param INTEGER,
  vector_dimensions INTEGER NOT NULL,
  vector_metric TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL,
  storage_reference TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`.trim();

const CREATE_KNOWLEDGE_SOURCES = `
CREATE TABLE knowledge_sources (
  id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  tags_json TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`.trim();

// capsule_sources adds UNIQUE (capsule_id, id) so dependent tables can FK against the
// composite (capsule_id, source_id) pair — that enforces the Foundry-IQ lineage invariant
// at the database level: a chunk's source_id cannot belong to a different capsule than the
// chunk itself. It also links to `knowledge_sources`, the independent source metadata table
// used by lifecycle reads; existing stores gain that table through the v10 backfill.
const CREATE_CAPSULE_SOURCES = `
CREATE TABLE capsule_sources (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  tags_json TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (id) REFERENCES knowledge_sources(id) ON DELETE RESTRICT,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

const CREATE_CAPSULE_SOURCES_V1 = `
CREATE TABLE capsule_sources (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT,
  tags_json TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

// v26 shape (Epic #1854): approved manual source identity + scope discriminant only. The v26
// migration applies this exact shape; the v27 migration ALTERs it up to the full shape below so a
// store created at v26 and a fresh install converge.
const CREATE_HTML_MANUAL_SOURCES_V26 = `
CREATE TABLE html_manual_sources (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('html-manual-local', 'html-manual-http')),
  source_fingerprint TEXT NOT NULL,
  root_path TEXT,
  entry_path TEXT,
  origin TEXT,
  path_prefix TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (capsule_id, source_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

// v27 full shape (Epic #1856): additionally persists the approved crawl limits so an explicit
// refresh reproduces the exact bounded crawl WITHOUT widening scope, plus additive refresh
// bookkeeping (scope version, last refresh time, last crawl-run id). All added columns are nullable
// so rows written at v26 remain valid. `follow_redirects` is stored 0/1 (STRICT has no BOOLEAN).
const CREATE_HTML_MANUAL_SOURCES = `
CREATE TABLE html_manual_sources (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('html-manual-local', 'html-manual-http')),
  source_fingerprint TEXT NOT NULL,
  root_path TEXT,
  entry_path TEXT,
  origin TEXT,
  path_prefix TEXT,
  created_at INTEGER NOT NULL,
  max_pages INTEGER,
  max_depth INTEGER,
  max_bytes INTEGER,
  max_link_sample INTEGER,
  timeout_ms INTEGER,
  follow_redirects INTEGER,
  source_scope_version INTEGER,
  last_refreshed_at INTEGER,
  last_crawl_run_id TEXT,
  last_change_summary_json TEXT,
  PRIMARY KEY (capsule_id, source_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

// Per-page content fingerprints for HTML Manual Knowledge Pods (Epic #1856, Issue #1890). One row
// per reachable page from the most recent crawl, keyed by the page's scope-relative path. The
// fingerprint is an opaque content hash (never the raw body); it lets an explicit refresh classify
// pages as added / changed / removed / unchanged without storing or exposing any page content.
const CREATE_HTML_MANUAL_PAGE_FINGERPRINTS = `
CREATE TABLE html_manual_page_fingerprints (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  crawl_run_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (capsule_id, source_id, relative_path),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

// v28 shape (Epic #2238, Issue #2242): approved connector scope + sync bookkeeping. The v28
// migration applies this exact shape; the v29 migration ALTERs it up to the full shape below so a
// store created at v28 and a fresh install converge.
const CREATE_CONNECTOR_SOURCES_V28 = `
CREATE TABLE connector_sources (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('confluence', 'jira')),
  connector_id TEXT NOT NULL,
  base_url TEXT NOT NULL,
  scope_keys_json TEXT NOT NULL,
  max_items INTEGER NOT NULL,
  max_bytes INTEGER NOT NULL,
  max_duration_ms INTEGER NOT NULL,
  max_concurrency INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_sync_at INTEGER,
  last_sync_run_id TEXT,
  last_sync_status TEXT,
  last_failure_reason TEXT,
  last_change_summary_json TEXT,
  PRIMARY KEY (capsule_id, source_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

// Connector-backed Knowledge Pod sources (Epic #2238, Issues #2242/#2243, ADR-0128 D5). One row
// per connector source: the approved sync scope (provider, connector id, base URL, scope keys,
// opaque Jira JQL narrowing, run bounds) persisted at pod-create time so an explicit re-sync
// reproduces the exact bounded run WITHOUT widening scope (mirroring html_manual_sources), plus
// additive sync bookkeeping (last run id/time/status, closed failure reason, redacted
// change-summary JSON, and the verbatim provider `updated` watermark that narrows a Jira
// incremental re-sync — provider clock, compared in UTC, never surfaced in evidence). `source_id`
// is a lineage column (no FK to capsule_sources, mirroring document_text_windows): the approved
// scope row is written when the connector pod shell is created, BEFORE the first applied sync
// attaches the capsule_sources row — a failed initial sync must still find its approved scope.
// Capsule deletion cascades the row. `scope_jql` is opaque approved user input for the run's
// search composition only; no column can carry a page/issue body, comment text, or credential.
const CREATE_CONNECTOR_SOURCES = `
CREATE TABLE connector_sources (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('confluence', 'jira')),
  connector_id TEXT NOT NULL,
  base_url TEXT NOT NULL,
  scope_keys_json TEXT NOT NULL,
  max_items INTEGER NOT NULL,
  max_bytes INTEGER NOT NULL,
  max_duration_ms INTEGER NOT NULL,
  max_concurrency INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_sync_at INTEGER,
  last_sync_run_id TEXT,
  last_sync_status TEXT,
  last_failure_reason TEXT,
  last_change_summary_json TEXT,
  scope_jql TEXT,
  provider_watermark TEXT,
  PRIMARY KEY (capsule_id, source_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

// v28 shape (Epic #2238, Issue #2242): item fingerprints + citation link path. The v28 migration
// applies this exact shape; the v29 migration ALTERs it up to the full shape below.
const CREATE_CONNECTOR_ITEM_FINGERPRINTS_V28 = `
CREATE TABLE connector_item_fingerprints (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  relative_path TEXT NOT NULL,
  webui_path TEXT,
  sync_run_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (capsule_id, source_id, item_key),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

// Per-item content fingerprints for connector-backed pods (Epic #2238, Issues #2242/#2243,
// ADR-0128 D5). The Epic #1856 fingerprint model generalized to stable provider item keys (e.g.
// 'confluence:<connectorId>:<pageId>', 'jira:<connectorId>:<issueId>') instead of crawled
// relative paths: one opaque content hash per item from the most recent applied sync run,
// replaced atomically per run. `relative_path` records where the item's document is mounted
// (id-derived, rename-stable), `webui_path` records the provider's own link path for citation
// click-through, and `citation_metadata_json` (#2243) records the adapter-validated structured
// citation projection — bounded display-safe field values and identifiers only, never a body or
// comment text. `source_id` is a lineage column like connector_sources above.
const CREATE_CONNECTOR_ITEM_FINGERPRINTS = `
CREATE TABLE connector_item_fingerprints (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  relative_path TEXT NOT NULL,
  webui_path TEXT,
  sync_run_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  citation_metadata_json TEXT,
  PRIMARY KEY (capsule_id, source_id, item_key),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_CAPSULE_SET_MEMBERS = `
CREATE TABLE capsule_set_members (
  set_id TEXT NOT NULL,
  capsule_id TEXT NOT NULL REFERENCES capsules(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  composed_at INTEGER NOT NULL,
  PRIMARY KEY (set_id, capsule_id)
) STRICT;
`.trim();

// documents links to capsule_sources via the composite (capsule_id, source_id) so the
// source is required to live in the same capsule as the document. UNIQUE (capsule_id, id)
// exposes the same composite for downstream tables (chunks, vectors, pages, sections,
// parsed_units, parser_diagnostics) to lock document_id to capsule_id.
const CREATE_DOCUMENTS_V14 = `
CREATE TABLE documents (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  document_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  parser_id TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  last_extracted_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  safe_display_name TEXT NOT NULL,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

const CREATE_DOCUMENTS = `
CREATE TABLE documents (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  document_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  parser_id TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  last_extracted_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  safe_display_name TEXT NOT NULL,
  blob_ref TEXT,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

const CREATE_DOCUMENT_BLOBS = `
CREATE TABLE document_blobs (
  capsule_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  storage_kind TEXT NOT NULL CHECK (storage_kind IN ('plaintext', 'sealed')),
  seal_version TEXT,
  blob_bytes BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  created_source_id TEXT NOT NULL,
  created_document_id TEXT NOT NULL,
  PRIMARY KEY (capsule_id, content_hash),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_DOCUMENT_BLOBS_DOCUMENT_INDEX =
  "CREATE INDEX idx_document_blobs_created_document ON document_blobs(capsule_id, created_document_id);";

const CREATE_DOCUMENT_BLOBS_V23 = CREATE_DOCUMENT_BLOBS.replace(
  "CREATE TABLE document_blobs",
  "CREATE TABLE document_blobs_v23",
);

const COPY_DOCUMENT_BLOBS_TO_V23 = `
INSERT INTO document_blobs_v23 (
  capsule_id,
  content_hash,
  byte_length,
  media_type,
  storage_kind,
  seal_version,
  blob_bytes,
  created_at,
  created_source_id,
  created_document_id
)
SELECT
  capsule_id,
  content_hash,
  byte_length,
  media_type,
  storage_kind,
  seal_version,
  blob_bytes,
  created_at,
  created_source_id,
  created_document_id
FROM document_blobs;
`.trim();

const CREATE_DOCUMENT_TEXTS = `
CREATE TABLE document_texts (
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  normalized_text TEXT NOT NULL,
  PRIMARY KEY (document_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_PAGES = `
CREATE TABLE pages (
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  page_label TEXT,
  character_start INTEGER NOT NULL,
  character_end INTEGER NOT NULL,
  bbox_x REAL,
  bbox_y REAL,
  bbox_w REAL,
  bbox_h REAL,
  PRIMARY KEY (document_id, page_number),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_SECTIONS = `
CREATE TABLE sections (
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  section_path_json TEXT NOT NULL,
  section_path_hash TEXT,
  character_start INTEGER NOT NULL,
  character_end INTEGER NOT NULL,
  PRIMARY KEY (document_id, section_path_json),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_SECTIONS_V1 = `
CREATE TABLE sections (
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  section_path_json TEXT NOT NULL,
  character_start INTEGER NOT NULL,
  character_end INTEGER NOT NULL,
  PRIMARY KEY (document_id, section_path_json),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

// Fresh-install DDL for parsed_units, carrying the full current column set including the
// v25 additive `anchor_id`. Applied via KNOWLEDGE_CAPSULE_DDL. `CREATE_PARSED_UNITS_V1`
// below is the frozen v1 shape (no `anchor_id`) used by the v1 migration; the v25 migration
// then `ALTER TABLE ... ADD COLUMN anchor_id` so a migrated store converges to this shape.
const CREATE_PARSED_UNITS = `
CREATE TABLE parsed_units (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  page_number INTEGER,
  page_label TEXT,
  section_path_json TEXT,
  json_pointer TEXT,
  table_name TEXT,
  row_index INTEGER,
  heading_path_json TEXT,
  anchor_id TEXT,
  unsupported_reason TEXT,
  character_start INTEGER,
  character_end INTEGER,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

// Frozen v1 shape of parsed_units (no `anchor_id`). The v1 migration must reproduce the
// original on-disk shape exactly; the v25 migration is the delta that adds `anchor_id`, so an
// existing v1 store upgrades to the same shape a fresh install gets from CREATE_PARSED_UNITS.
const CREATE_PARSED_UNITS_V1 = `
CREATE TABLE parsed_units (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  page_number INTEGER,
  page_label TEXT,
  section_path_json TEXT,
  json_pointer TEXT,
  table_name TEXT,
  row_index INTEGER,
  heading_path_json TEXT,
  unsupported_reason TEXT,
  character_start INTEGER,
  character_end INTEGER,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

const CREATE_CHUNKS = `
CREATE TABLE chunks (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  parsed_unit_id TEXT NOT NULL,
  order_index INTEGER NOT NULL,
  token_count INTEGER NOT NULL,
  safe_excerpt_hash TEXT NOT NULL,
  chunking_strategy_version TEXT,
  character_start INTEGER,
  character_end INTEGER,
  contextual_retrieval_key TEXT,
  context_prefix TEXT,
  augmented_text TEXT,
  context_status TEXT,
  context_updated_at INTEGER,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, parsed_unit_id) REFERENCES parsed_units(capsule_id, id) ON DELETE CASCADE,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

// `context_prefix` and `augmented_text` are reconstructive retrieval-index content and are sealed
// by the Local Knowledge runtime when content encryption is enabled. Character offsets and
// safe_excerpt_hash continue to point at the original source slice used for citations/previews.

const CREATE_CHUNKS_V1 = `
CREATE TABLE chunks (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  parsed_unit_id TEXT NOT NULL,
  order_index INTEGER NOT NULL,
  token_count INTEGER NOT NULL,
  safe_excerpt_hash TEXT NOT NULL,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, parsed_unit_id) REFERENCES parsed_units(capsule_id, id) ON DELETE CASCADE,
  UNIQUE (capsule_id, id)
) STRICT;
`.trim();

// chunk_lexical_index + chunk_lexical_fts — index-time lexical retrieval for hybrid RAG.
//
// The normal table keeps lineage columns and FK cascades; the FTS5 table is an external-content
// projection synchronized by triggers below. `text`/`exact_text` are intentionally plaintext even
// when the store encrypts document_texts/vectors: SQLite FTS5 cannot index sealed randomized
// envelopes. This is the narrow plaintext exception for retrieval indexing; it stores only bounded
// chunk text already used as retrievable evidence, and lifecycle cascades remove it with the chunk.
const CREATE_CHUNK_LEXICAL_INDEX = `
CREATE TABLE chunk_lexical_index (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  text TEXT NOT NULL,
  exact_text TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (capsule_id, chunk_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, chunk_id) REFERENCES chunks(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_CHUNK_LEXICAL_FTS = `
CREATE VIRTUAL TABLE chunk_lexical_fts USING fts5(
  text,
  exact_text,
  content='chunk_lexical_index',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 0'
);
`.trim();

const CREATE_CHUNK_LEXICAL_INDEX_AI = `
CREATE TRIGGER chunk_lexical_index_ai AFTER INSERT ON chunk_lexical_index BEGIN
  INSERT INTO chunk_lexical_fts(rowid, text, exact_text)
  VALUES (new.rowid, new.text, new.exact_text);
END;
`.trim();

const CREATE_CHUNK_LEXICAL_INDEX_AD = `
CREATE TRIGGER chunk_lexical_index_ad AFTER DELETE ON chunk_lexical_index BEGIN
  INSERT INTO chunk_lexical_fts(chunk_lexical_fts, rowid, text, exact_text)
  VALUES ('delete', old.rowid, old.text, old.exact_text);
END;
`.trim();

const CREATE_CHUNK_LEXICAL_INDEX_AU = `
CREATE TRIGGER chunk_lexical_index_au AFTER UPDATE ON chunk_lexical_index BEGIN
  INSERT INTO chunk_lexical_fts(chunk_lexical_fts, rowid, text, exact_text)
  VALUES ('delete', old.rowid, old.text, old.exact_text);
  INSERT INTO chunk_lexical_fts(rowid, text, exact_text)
  VALUES (new.rowid, new.text, new.exact_text);
END;
`.trim();

const CREATE_CHUNK_LEXICAL_CAPSULE_SOURCE_INDEX =
  "CREATE INDEX idx_chunk_lexical_capsule_source ON chunk_lexical_index(capsule_id, source_id);";

const CREATE_CHUNK_LEXICAL_CAPSULE_DOCUMENT_INDEX =
  "CREATE INDEX idx_chunk_lexical_capsule_document ON chunk_lexical_index(capsule_id, document_id);";

const CREATE_VECTORS = `
CREATE TABLE vectors (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  embedding BLOB NOT NULL,
  embedding_model_provider TEXT NOT NULL,
  embedding_model_id TEXT NOT NULL,
  embedding_model_revision TEXT,
  embedding_normalization TEXT,
  embedding_instruction_version TEXT,
  embedding_space_fingerprint TEXT,
  embedding_dimensions_param INTEGER,
  vector_dimensions INTEGER NOT NULL,
  vector_metric TEXT NOT NULL,
  storage_reference TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, chunk_id) REFERENCES chunks(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

// vectors_shadow holds the vectors a central embedding-model migration builds for the TARGET model
// (#4821). Retrieval never reads it and it carries no vector-index-state trigger: the old `vectors`
// rows keep answering until one cutover transaction moves every ready pod's shadow rows into
// `vectors` at once. The same lineage cascades apply, so a deleted pod, document or chunk takes its
// shadow rows with it.
const CREATE_VECTORS_SHADOW = CREATE_VECTORS.replace(
  "CREATE TABLE vectors (",
  "CREATE TABLE vectors_shadow (",
);

// embedding_migration_pods records each pod's choice and progress in a central embedding-model
// migration (#4821). `delete` is carried out at once through ordinary pod deletion, so only the two
// lasting choices are stored. Counts and closed codes only, never content.
const CREATE_EMBEDDING_MIGRATION_PODS = `
CREATE TABLE embedding_migration_pods (
  capsule_id TEXT PRIMARY KEY NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('reindex', 'leave')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'reindexing', 'ready', 'failed')),
  chunk_count INTEGER NOT NULL DEFAULT 0,
  embedded_count INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_VECTORS_SHADOW_CAPSULE_DOCUMENT_INDEX =
  "CREATE INDEX idx_vectors_shadow_capsule_document ON vectors_shadow(capsule_id, document_id);";

// The chunk lineage of a shadow vector: the text-change trigger and the chunk cascade find a
// chunk's shadow row through it instead of scanning every outstanding shadow vector.
const CREATE_VECTORS_SHADOW_CHUNK_INDEX =
  "CREATE INDEX idx_vectors_shadow_chunk ON vectors_shadow(capsule_id, chunk_id);";

// vector_index_state records runtime vector-index materialization. The native ANN index is
// runtime-local so encrypted stores do not gain a second persistent plaintext vector copy, while
// this durable state lets reindex/delete flows invalidate the cache and diagnostics explain whether
// the active dense path is indexed or fallback.
const CREATE_VECTOR_INDEX_STATE = `
CREATE TABLE vector_index_state (
  capsule_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  index_name TEXT NOT NULL,
  vector_dimensions INTEGER NOT NULL,
  vector_metric TEXT NOT NULL,
  embedding_identity_key TEXT NOT NULL,
  vector_count INTEGER NOT NULL DEFAULT 0,
  vector_max_created_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('dirty', 'ready', 'unavailable')),
  reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (
    capsule_id,
    provider,
    index_name,
    vector_dimensions,
    vector_metric,
    embedding_identity_key
  ),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_VECTOR_INDEX_STATE_STATUS_INDEX =
  "CREATE INDEX idx_vector_index_state_capsule_status ON vector_index_state(capsule_id, status);";

const CREATE_VECTORS_INDEX_STATE_INSERT_TRIGGER = `
CREATE TRIGGER vectors_index_state_ai AFTER INSERT ON vectors BEGIN
  UPDATE vector_index_state
  SET status = 'dirty', reason = NULL
  WHERE capsule_id = new.capsule_id AND status <> 'dirty';
END;
`.trim();

const CREATE_VECTORS_INDEX_STATE_UPDATE_TRIGGER = `
CREATE TRIGGER vectors_index_state_au AFTER UPDATE ON vectors BEGIN
  UPDATE vector_index_state
  SET status = 'dirty', reason = NULL
  WHERE capsule_id IN (old.capsule_id, new.capsule_id) AND status <> 'dirty';
END;
`.trim();

const CREATE_VECTORS_INDEX_STATE_DELETE_TRIGGER = `
CREATE TRIGGER vectors_index_state_ad AFTER DELETE ON vectors BEGIN
  UPDATE vector_index_state
  SET status = 'dirty', reason = NULL
  WHERE capsule_id = old.capsule_id AND status <> 'dirty';
END;
`.trim();

// A live vector belongs to its pod's embedding model, whatever path writes it (#4821): an indexing
// job that read the pod before a central model change, or a snapshot restore after it, must never
// mix two embedding spaces in one pod. The cutover writes the pod's new identity before it moves
// the shadow rows in, so its own inserts pass. A vector of no existing pod is left to the lineage
// foreign keys, which refuse it.
const VECTOR_IDENTITY_MISMATCH_V35 = `
  WHEN EXISTS (
    SELECT 1 FROM capsules AS c
    WHERE c.id = new.capsule_id
      AND (
        c.embedding_model_provider <> new.embedding_model_provider
        OR c.embedding_model_id <> new.embedding_model_id
        OR c.vector_dimensions <> new.vector_dimensions
      )
  )
  BEGIN
    SELECT RAISE(ABORT, 'vector embedding identity differs from its pod');
  END;
`.trim();

// SQLite IS NOT distinguishes absent optional components from populated ones.
const VECTOR_IDENTITY_MISMATCH = `
  WHEN EXISTS (
    SELECT 1 FROM capsules AS c
    WHERE c.id = new.capsule_id
      AND (
        c.embedding_model_provider <> new.embedding_model_provider
        OR c.embedding_model_id <> new.embedding_model_id
        OR c.vector_dimensions <> new.vector_dimensions
        OR c.embedding_model_revision IS NOT new.embedding_model_revision
        OR c.embedding_normalization IS NOT new.embedding_normalization
        OR c.embedding_instruction_version IS NOT new.embedding_instruction_version
        OR c.embedding_space_fingerprint IS NOT new.embedding_space_fingerprint
        OR c.embedding_dimensions_param IS NOT new.embedding_dimensions_param
        OR c.vector_metric IS NOT new.vector_metric
      )
  )
  BEGIN
    SELECT RAISE(ABORT, 'vector embedding identity differs from its pod');
  END;
`.trim();

const CREATE_VECTORS_IDENTITY_INSERT_GUARD_V35 = `CREATE TRIGGER vectors_identity_bi BEFORE INSERT ON vectors\n${VECTOR_IDENTITY_MISMATCH_V35}`;
const CREATE_VECTORS_IDENTITY_INSERT_GUARD = `CREATE TRIGGER vectors_identity_bi BEFORE INSERT ON vectors\n${VECTOR_IDENTITY_MISMATCH}`;

// A chunk whose indexed text is rewritten in place (its contextual prefix) makes any shadow vector
// embedded from the earlier text stale. Removing that vector keeps the pod's shadow count short of
// its chunk count, so the migration re-embeds the pod instead of cutting over a stale vector.
const CREATE_CHUNKS_TEXT_STALES_SHADOW = `
CREATE TRIGGER chunks_text_stales_shadow AFTER UPDATE OF augmented_text, context_prefix ON chunks
  BEGIN
    DELETE FROM vectors_shadow WHERE capsule_id = NEW.capsule_id AND chunk_id = NEW.id;
  END;
`.trim();

const CREATE_VECTORS_IDENTITY_UPDATE_GUARD_V35 = `CREATE TRIGGER vectors_identity_bu BEFORE UPDATE ON vectors\n${VECTOR_IDENTITY_MISMATCH_V35}`;
const CREATE_VECTORS_IDENTITY_UPDATE_GUARD = `CREATE TRIGGER vectors_identity_bu BEFORE UPDATE ON vectors\n${VECTOR_IDENTITY_MISMATCH}`;

const CREATE_PARSER_DIAGNOSTICS = `
CREATE TABLE parser_diagnostics (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  document_id TEXT,
  severity TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  page_number INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_INDEXING_JOBS = `
CREATE TABLE indexing_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL REFERENCES capsules(id) ON DELETE CASCADE,
  source_ids_json TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,
  total_documents INTEGER NOT NULL,
  processed_documents INTEGER NOT NULL,
  failed_documents INTEGER NOT NULL,
  skipped_documents INTEGER NOT NULL,
  last_error_code TEXT,
  last_error_message TEXT,
  resume_token TEXT,
  cancellation_requested INTEGER NOT NULL DEFAULT 0
) STRICT;
`.trim();

const CREATE_SCHEMA_META = `
CREATE TABLE schema_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;
`.trim();

// capsule_membership_changes — append-only audit trail for composition events on a capsule
// (Issue #263). Recorded inline by `addSourcesToCapsule` and `composeCapsules`; consumed by
// the evidence ledger and the future UI history view. `change_kind` is constrained so a typo
// at the application layer fails at INSERT rather than silently broadens the audit vocabulary.
// `source_id` is nullable because compose-events reference a capsule_set rather than a single
// source — the `details_json` payload carries the structured arguments for that case.
const CREATE_CAPSULE_MEMBERSHIP_CHANGES = `
CREATE TABLE capsule_membership_changes (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  change_kind TEXT NOT NULL CHECK (change_kind IN ('add-source', 'remove-source', 'compose-set')),
  source_id TEXT,
  details_json TEXT,
  occurred_at INTEGER NOT NULL
) STRICT;
`.trim();

const CREATE_CAPSULE_MEMBERSHIP_CHANGES_INDEX =
  "CREATE INDEX idx_capsule_membership_changes_capsule_time ON capsule_membership_changes(capsule_id, occurred_at);";

const CREATE_CAPSULE_AUDIT_EVENTS = `
CREATE TABLE capsule_audit_events (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (
    kind IN (
      'capsule-created',
      'capsule-deleted',
      'source-added',
      'source-removed',
      'source-rebound',
      'indexing-job-started',
      'indexing-job-completed',
      'indexing-job-failed',
      'retention-applied',
      'retrieval-performed',
      'answer-context-assembled',
      'model-context-sent',
      'citation-preview-authorized',
      'citation-preview-recoverable',
      'citation-preview-blocked',
      'citation-preview-document-accessed'
    )
  ),
  source_id TEXT,
  job_id TEXT,
  error_code TEXT,
  processed_documents INTEGER,
  failed_documents INTEGER,
  deleted_vector_count INTEGER,
  deleted_extracted_text_count INTEGER,
  details_json TEXT,
  occurred_at INTEGER NOT NULL
) STRICT;
`.trim();

const CREATE_CAPSULE_AUDIT_EVENTS_INDEX =
  "CREATE INDEX idx_capsule_audit_events_capsule_time ON capsule_audit_events(capsule_id, occurred_at);";

const CREATE_CAPSULE_AUDIT_EVENTS_V14 = `
CREATE TABLE capsule_audit_events_v14 (
  id TEXT PRIMARY KEY NOT NULL,
  capsule_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (
    kind IN (
      'capsule-created',
      'capsule-deleted',
      'source-added',
      'source-removed',
      'indexing-job-started',
      'indexing-job-completed',
      'indexing-job-failed',
      'retention-applied',
      'retrieval-performed',
      'answer-context-assembled',
      'model-context-sent',
      'citation-preview-authorized',
      'citation-preview-recoverable',
      'citation-preview-blocked'
    )
  ),
  source_id TEXT,
  job_id TEXT,
  error_code TEXT,
  processed_documents INTEGER,
  failed_documents INTEGER,
  deleted_vector_count INTEGER,
  deleted_extracted_text_count INTEGER,
  details_json TEXT,
  occurred_at INTEGER NOT NULL
) STRICT;
`.trim();

const COPY_CAPSULE_AUDIT_EVENTS_TO_V14 = `
INSERT INTO capsule_audit_events_v14 (
  id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, details_json, occurred_at
)
SELECT id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, details_json, occurred_at
FROM capsule_audit_events;
`.trim();

const CREATE_CAPSULE_AUDIT_EVENTS_V15 = CREATE_CAPSULE_AUDIT_EVENTS.replace(
  "      'source-rebound',\n",
  "",
).replace("capsule_audit_events", "capsule_audit_events_v15");

const COPY_CAPSULE_AUDIT_EVENTS_TO_V15 = `
INSERT INTO capsule_audit_events_v15 (
  id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, details_json, occurred_at
)
SELECT id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, details_json, occurred_at
FROM capsule_audit_events;
`.trim();

const CREATE_CAPSULE_AUDIT_EVENTS_V19 = CREATE_CAPSULE_AUDIT_EVENTS.replace(
  "capsule_audit_events",
  "capsule_audit_events_v19",
);

const COPY_CAPSULE_AUDIT_EVENTS_TO_V19 = `
INSERT INTO capsule_audit_events_v19 (
  id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, details_json, occurred_at
)
SELECT id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, details_json, occurred_at
FROM capsule_audit_events;
`.trim();

// extraction_checkpoints — durable per-document progress for the bounded large-document
// ingestion path (Epic #1160, Issue #1286). One row per (capsule_id, document_id); the row is
// REPLACEd as a document advances through extraction → chunking → embedding so an interrupted
// large-document job can resume from durable progress instead of restarting. The compatibility
// fingerprint columns (source_content_hash, parser_version, policy_fingerprint,
// chunking_strategy_version, embedding_identity_json) let a resumed run refuse a checkpoint that
// was produced under an incompatible source, parser, policy, chunking strategy, or embedding
// identity. The table is content-free: it carries hashes, cursors, counts, and redacted
// diagnostics, never raw extracted text. capsule_id cascades on capsule deletion; document_id is
// a lineage column rather than an FK so a checkpoint can be written before the document row is
// persisted during progressive extraction.
// The shape the migration that introduced this table created; the v34 migration is its delta.
const CREATE_EXTRACTION_CHECKPOINTS_BEFORE_V34 = `
CREATE TABLE extraction_checkpoints (
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  strategy TEXT NOT NULL,
  phase TEXT NOT NULL,
  page_cursor INTEGER NOT NULL DEFAULT 0,
  section_cursor INTEGER NOT NULL DEFAULT 0,
  object_cursor INTEGER NOT NULL DEFAULT 0,
  extracted_text_bytes INTEGER NOT NULL DEFAULT 0,
  chunk_cursor INTEGER NOT NULL DEFAULT 0,
  embedded_chunk_cursor INTEGER NOT NULL DEFAULT 0,
  last_embedded_chunk_id TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  coverage TEXT NOT NULL,
  source_content_hash TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  policy_fingerprint TEXT NOT NULL,
  chunking_strategy_version TEXT NOT NULL,
  embedding_identity_json TEXT NOT NULL,
  terminal_diagnostics_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (capsule_id, document_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_EXTRACTION_CHECKPOINTS = CREATE_EXTRACTION_CHECKPOINTS_BEFORE_V34.replace(
  "  updated_at INTEGER NOT NULL,\n",
  "  updated_at INTEGER NOT NULL,\n  learned_furniture_json TEXT NOT NULL DEFAULT '[]',\n" +
    "  total_pages INTEGER,\n",
);

const CREATE_EXTRACTION_CHECKPOINTS_PHASE_INDEX =
  "CREATE INDEX idx_extraction_checkpoints_capsule_phase ON extraction_checkpoints(capsule_id, phase);";

const ADD_EXTRACTION_CHECKPOINTS_LEARNED_FURNITURE =
  "ALTER TABLE extraction_checkpoints ADD COLUMN learned_furniture_json TEXT NOT NULL DEFAULT '[]';";

// The real page count of a progressive document, once its parser has opened it. NULL on rows that
// predate v36 and on strategies that do not know the count up front; a reader treats NULL as
// "not known yet", never as zero.
const ADD_EXTRACTION_CHECKPOINTS_TOTAL_PAGES =
  "ALTER TABLE extraction_checkpoints ADD COLUMN total_pages INTEGER;";

// Looks a vector up by its chunk. The bounded large-document embed loop asks "which chunks of this
// document have no vector yet" once per batch, and deleting a pod cascades from chunks to vectors
// by (capsule_id, chunk_id). Without this index both read every vector of the pod per chunk, which
// made a 75,000-passage document cost about 22 s per batch and starved the server.
const CREATE_VECTORS_CAPSULE_CHUNK_INDEX =
  "CREATE INDEX idx_vectors_capsule_chunk ON vectors(capsule_id, chunk_id);";

// Foreign-key checks of parsed units look up their chunks by (capsule_id, parsed_unit_id).
const CREATE_CHUNKS_CAPSULE_PARSED_UNIT_INDEX =
  "CREATE INDEX idx_chunks_capsule_parsed_unit ON chunks(capsule_id, parsed_unit_id);";

const CREATE_EXTRACTION_CHECKPOINTS_JOB_INDEX =
  "CREATE INDEX idx_extraction_checkpoints_job ON extraction_checkpoints(capsule_id, job_id);";

// document_text_windows — bounded per-window extracted text for the progressive large-document
// ingestion path (Epic #1160, Issue #1286). Small files keep a single document_texts row; a
// progressively-extracted document instead persists its normalized text as one bounded row per
// extraction window so the JS working set never holds the whole document text and the on-disk text
// is stored exactly once (linear storage). Every chunk lies inside one page → inside one window, so
// a chunk's document-relative span maps to exactly one window row; the unified text-span reader
// resolves it via the (character_start, character_end) bounds. capsule_id cascades on capsule
// deletion; document_id is a lineage column (no FK) so windows can be written before the document
// row is finalized during progressive extraction.
const CREATE_DOCUMENT_TEXT_WINDOWS = `
CREATE TABLE document_text_windows (
  capsule_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  window_index INTEGER NOT NULL,
  character_start INTEGER NOT NULL,
  character_end INTEGER NOT NULL,
  normalized_text TEXT NOT NULL,
  PRIMARY KEY (capsule_id, document_id, window_index),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_DOCUMENT_TEXT_WINDOWS_SPAN_INDEX =
  "CREATE INDEX idx_document_text_windows_span ON document_text_windows(capsule_id, document_id, character_start);";
const CREATE_PAGES_CAPSULE_DOC_SPAN_INDEX =
  "CREATE INDEX idx_pages_capsule_doc_span ON pages(capsule_id, document_id, character_start, character_end, page_number, page_label);";
const CREATE_HTML_MANUAL_SOURCES_FINGERPRINT_INDEX =
  "CREATE INDEX idx_html_manual_sources_fingerprint ON html_manual_sources(source_fingerprint);";
const CREATE_HTML_MANUAL_PAGE_FINGERPRINTS_SOURCE_INDEX =
  "CREATE INDEX idx_html_manual_page_fingerprints_source ON html_manual_page_fingerprints(capsule_id, source_id);";
const CREATE_CONNECTOR_ITEM_FINGERPRINTS_SOURCE_INDEX =
  "CREATE INDEX idx_connector_item_fingerprints_source ON connector_item_fingerprints(capsule_id, source_id);";

const CREATE_SECTIONS_SECTION_PATH_HASH_INDEX =
  "CREATE UNIQUE INDEX idx_sections_document_section_path_hash ON sections(document_id, section_path_hash) WHERE section_path_hash IS NOT NULL;";

// Real-working-tree repository Knowledge Pod tables (Issue #2569, ADR-0152 D8). Previously created
// at runtime by ensurer functions in keiko-local-knowledge (`ensureRunStorage`,
// `ensureFingerprintStorage`, `ensureRepositoryChunkLineStorage`) outside this ledger — a
// `CREATE TABLE IF NOT EXISTS` on a read path surfaces a busy/locked store as a pod failure instead
// of a deterministic migration. Moved into the ledger to match every other table in this schema
// (see CREATE_HTML_MANUAL_PAGE_FINGERPRINTS for the identical capsule+source-scoped precedent).
const CREATE_REPOSITORY_POD_RUNS = `
CREATE TABLE repository_pod_runs (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'partial', 'failed', 'cancelled')),
  applied INTEGER NOT NULL CHECK (applied IN (0, 1)),
  added_files INTEGER NOT NULL,
  changed_files INTEGER NOT NULL,
  removed_files INTEGER NOT NULL,
  unchanged_files INTEGER NOT NULL,
  failed_documents INTEGER NOT NULL,
  rejected_entries INTEGER NOT NULL,
  fingerprint_set_digest TEXT NOT NULL,
  completed_at INTEGER NOT NULL,
  PRIMARY KEY (capsule_id, source_id, run_id),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

const CREATE_REPOSITORY_FILE_FINGERPRINTS = `
CREATE TABLE repository_file_fingerprints (
  capsule_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  fingerprint_kind TEXT NOT NULL CHECK (fingerprint_kind IN ('git-blob-sha1', 'file-state')),
  byte_length INTEGER NOT NULL,
  mtime_ms REAL,
  run_id TEXT NOT NULL,
  PRIMARY KEY (capsule_id, source_id, relative_path),
  FOREIGN KEY (capsule_id) REFERENCES capsules(id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, source_id) REFERENCES capsule_sources(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

// References chunks/documents (not capsules directly); cascades transitively since both parents
// already cascade capsule deletion onto their own rows.
const CREATE_REPOSITORY_CHUNK_LINE_RANGES = `
CREATE TABLE repository_chunk_line_ranges (
  capsule_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  start_line INTEGER NOT NULL CHECK (start_line >= 1),
  end_line INTEGER NOT NULL CHECK (end_line >= start_line),
  document_line_count INTEGER NOT NULL CHECK (document_line_count >= end_line),
  PRIMARY KEY (capsule_id, chunk_id),
  FOREIGN KEY (capsule_id, chunk_id) REFERENCES chunks(capsule_id, id) ON DELETE CASCADE,
  FOREIGN KEY (capsule_id, document_id) REFERENCES documents(capsule_id, id) ON DELETE CASCADE
) STRICT;
`.trim();

// Statements must be applied in this exact order: PRAGMA first (so child-table NOT NULL
// foreign-key constraints are enforced as the rows arrive), then parents before children.
export const KNOWLEDGE_CAPSULE_DDL: readonly string[] = [
  PRAGMA_FOREIGN_KEYS,
  CREATE_CAPSULES,
  CREATE_KNOWLEDGE_SOURCES,
  CREATE_CAPSULE_SOURCES,
  CREATE_HTML_MANUAL_SOURCES,
  CREATE_HTML_MANUAL_PAGE_FINGERPRINTS,
  CREATE_CONNECTOR_SOURCES,
  CREATE_CONNECTOR_ITEM_FINGERPRINTS,
  CREATE_CAPSULE_SET_MEMBERS,
  CREATE_DOCUMENTS,
  CREATE_DOCUMENT_BLOBS,
  CREATE_DOCUMENT_TEXTS,
  CREATE_PAGES,
  CREATE_SECTIONS,
  CREATE_PARSED_UNITS,
  CREATE_CHUNKS,
  CREATE_CHUNK_LEXICAL_INDEX,
  CREATE_CHUNK_LEXICAL_FTS,
  CREATE_CHUNK_LEXICAL_INDEX_AI,
  CREATE_CHUNK_LEXICAL_INDEX_AD,
  CREATE_CHUNK_LEXICAL_INDEX_AU,
  CREATE_VECTORS,
  CREATE_VECTOR_INDEX_STATE,
  CREATE_VECTORS_INDEX_STATE_INSERT_TRIGGER,
  CREATE_VECTORS_INDEX_STATE_UPDATE_TRIGGER,
  CREATE_VECTORS_INDEX_STATE_DELETE_TRIGGER,
  CREATE_VECTORS_IDENTITY_INSERT_GUARD,
  CREATE_VECTORS_IDENTITY_UPDATE_GUARD,
  CREATE_PARSER_DIAGNOSTICS,
  CREATE_INDEXING_JOBS,
  CREATE_SCHEMA_META,
  CREATE_CAPSULE_MEMBERSHIP_CHANGES,
  CREATE_CAPSULE_AUDIT_EVENTS,
  CREATE_EXTRACTION_CHECKPOINTS,
  CREATE_DOCUMENT_TEXT_WINDOWS,
  CREATE_REPOSITORY_POD_RUNS,
  CREATE_REPOSITORY_FILE_FINGERPRINTS,
  CREATE_REPOSITORY_CHUNK_LINE_RANGES,
  CREATE_VECTORS_SHADOW,
  CREATE_EMBEDDING_MIGRATION_PODS,
  CREATE_CHUNKS_TEXT_STALES_SHADOW,
] as const;

// ─── Indexes (scoped-query patterns only — no full-table scans) ──────────────────
export const KNOWLEDGE_CAPSULE_INDEXES: readonly string[] = [
  "CREATE INDEX idx_knowledge_sources_updated ON knowledge_sources(updated_at DESC, id ASC);",
  CREATE_HTML_MANUAL_SOURCES_FINGERPRINT_INDEX,
  CREATE_HTML_MANUAL_PAGE_FINGERPRINTS_SOURCE_INDEX,
  CREATE_CONNECTOR_ITEM_FINGERPRINTS_SOURCE_INDEX,
  "CREATE INDEX idx_capsule_set_members_capsule ON capsule_set_members(capsule_id);",
  "CREATE INDEX idx_document_texts_capsule ON document_texts(capsule_id);",
  "CREATE INDEX idx_pages_capsule ON pages(capsule_id);",
  CREATE_PAGES_CAPSULE_DOC_SPAN_INDEX,
  "CREATE INDEX idx_sections_capsule ON sections(capsule_id);",
  CREATE_SECTIONS_SECTION_PATH_HASH_INDEX,
  "CREATE INDEX idx_documents_capsule_source ON documents(capsule_id, source_id, status);",
  "CREATE INDEX idx_documents_capsule_status ON documents(capsule_id, status);",
  "CREATE INDEX idx_documents_content_hash ON documents(capsule_id, content_hash);",
  "CREATE INDEX idx_documents_capsule_last_extracted ON documents(capsule_id, last_extracted_at);",
  "CREATE INDEX idx_chunks_capsule_document_order ON chunks(capsule_id, document_id, order_index);",
  CREATE_CHUNKS_CAPSULE_PARSED_UNIT_INDEX,
  CREATE_CHUNK_LEXICAL_CAPSULE_SOURCE_INDEX,
  CREATE_CHUNK_LEXICAL_CAPSULE_DOCUMENT_INDEX,
  "CREATE INDEX idx_vectors_capsule ON vectors(capsule_id);",
  "CREATE INDEX idx_vectors_capsule_source ON vectors(capsule_id, source_id);",
  "CREATE INDEX idx_vectors_capsule_document ON vectors(capsule_id, document_id);",
  "CREATE INDEX idx_vectors_capsule_created ON vectors(capsule_id, created_at);",
  CREATE_VECTORS_CAPSULE_CHUNK_INDEX,
  "CREATE INDEX idx_vectors_capsule_identity ON vectors(capsule_id, embedding_model_provider, embedding_model_id, vector_dimensions);",
  CREATE_VECTOR_INDEX_STATE_STATUS_INDEX,
  "CREATE INDEX idx_parsed_units_capsule_document ON parsed_units(capsule_id, document_id);",
  "CREATE INDEX idx_parser_diagnostics_capsule_doc ON parser_diagnostics(capsule_id, document_id);",
  "CREATE INDEX idx_parser_diagnostics_capsule_created ON parser_diagnostics(capsule_id, created_at DESC, id DESC);",
  "CREATE INDEX idx_indexing_jobs_capsule_status ON indexing_jobs(capsule_id, status);",
  "CREATE INDEX idx_indexing_jobs_capsule_started ON indexing_jobs(capsule_id, started_at DESC, id DESC);",
  CREATE_CAPSULE_MEMBERSHIP_CHANGES_INDEX,
  CREATE_CAPSULE_AUDIT_EVENTS_INDEX,
  CREATE_EXTRACTION_CHECKPOINTS_PHASE_INDEX,
  CREATE_EXTRACTION_CHECKPOINTS_JOB_INDEX,
  CREATE_DOCUMENT_TEXT_WINDOWS_SPAN_INDEX,
  CREATE_DOCUMENT_BLOBS_DOCUMENT_INDEX,
  CREATE_VECTORS_SHADOW_CAPSULE_DOCUMENT_INDEX,
  CREATE_VECTORS_SHADOW_CHUNK_INDEX,
] as const;

// Runtime deletion primitive (#193 uses this inside a transaction). The cascade chain in
// the DDL above removes every dependent row atomically when this single statement runs.
export const DELETE_CAPSULE_SQL = "DELETE FROM capsules WHERE id = :capsule_id;" as const;

// ─── Migration manifest ──────────────────────────────────────────────────────────
// Forward-only. Each entry's `up` is a list of complete statements applied in order. The
// runtime applies entries whose `version` is greater than the current `PRAGMA user_version`
// inside a transaction and updates `user_version` after a successful apply.
export interface KnowledgeCapsuleMigration {
  readonly version: number;
  readonly reason: string;
  readonly up: readonly string[];
  // Opt-in escape hatch (KEIKO-0371) for a migration whose `up` DROPs and recreates a table that
  // is the FK TARGET of other tables' `ON DELETE CASCADE` clauses — e.g. adding a foreign key
  // SQLite cannot ALTER onto an existing table. See "Suspended-enforcement migrations" above for
  // why the ordinary rebuild dance is unsafe for such a table and what setting this to `true`
  // makes the runner do instead. Omitted or `false` (the default) keeps a migration running
  // exactly as every migration before v33 did: batched with its neighbors inside the shared
  // migration transaction, foreign keys enforced throughout.
  readonly requiresForeignKeysSuspended?: boolean;
}

// Version 1 originally applied the entire DDL+indexes set as a single migration. To preserve
// forward-only semantics we split v2 out as a *delta*: existing v1 databases run only the
// new CREATE TABLE + CREATE INDEX. Fresh installs apply v1 followed by v2 and end at the
// same on-disk shape. Each `up` entry stays a single complete statement.
const CREATE_CAPSULES_PRE_V24 = CREATE_CAPSULES.replace("  model_use_policy_json TEXT,\n", "");

const CREATE_CAPSULES_V18 = CREATE_CAPSULES_PRE_V24.replace(
  [
    "  contextual_retrieval_enabled INTEGER,",
    "  contextual_retrieval_model_id TEXT,",
    "  contextual_retrieval_prompt_version TEXT,",
    "  contextual_retrieval_strict INTEGER,",
    "  contextual_retrieval_max_context_chars INTEGER,",
    "  contextual_retrieval_document_context_max_chars INTEGER,",
  ].join("\n"),
  "",
);

const CREATE_CAPSULES_V17 = CREATE_CAPSULES_V18.replace(
  [
    "  embedding_normalization TEXT,",
    "  embedding_instruction_version TEXT,",
    "  embedding_space_fingerprint TEXT,",
    "  embedding_dimensions_param INTEGER,",
    "",
  ].join("\n"),
  "",
);

const CREATE_VECTORS_V17 = CREATE_VECTORS.replace(
  [
    "  embedding_normalization TEXT,",
    "  embedding_instruction_version TEXT,",
    "  embedding_space_fingerprint TEXT,",
    "  embedding_dimensions_param INTEGER,",
    "",
  ].join("\n"),
  "",
);

const V1_DDL_WITHOUT_V2: readonly string[] = [
  PRAGMA_FOREIGN_KEYS,
  CREATE_CAPSULES_V17,
  CREATE_CAPSULE_SOURCES_V1,
  CREATE_CAPSULE_SET_MEMBERS,
  CREATE_DOCUMENTS_V14,
  CREATE_PAGES,
  CREATE_SECTIONS_V1,
  CREATE_PARSED_UNITS_V1,
  CREATE_CHUNKS_V1,
  CREATE_VECTORS_V17,
  CREATE_PARSER_DIAGNOSTICS,
  CREATE_INDEXING_JOBS,
  CREATE_SCHEMA_META,
] as const;

const V1_INDEXES_WITHOUT_V2: readonly string[] = [
  "CREATE INDEX idx_documents_capsule_source ON documents(capsule_id, source_id, status);",
  "CREATE INDEX idx_documents_content_hash ON documents(capsule_id, content_hash);",
  "CREATE INDEX idx_chunks_capsule_document_order ON chunks(capsule_id, document_id, order_index);",
  "CREATE INDEX idx_vectors_capsule ON vectors(capsule_id);",
  "CREATE INDEX idx_vectors_capsule_identity ON vectors(capsule_id, embedding_model_provider, embedding_model_id, vector_dimensions);",
  "CREATE INDEX idx_parser_diagnostics_capsule_doc ON parser_diagnostics(capsule_id, document_id);",
  "CREATE INDEX idx_indexing_jobs_capsule_status ON indexing_jobs(capsule_id, status);",
] as const;

const V9_PERFORMANCE_INDEXES: readonly string[] = [
  "CREATE INDEX idx_documents_capsule_status ON documents(capsule_id, status);",
  "CREATE INDEX idx_documents_capsule_last_extracted ON documents(capsule_id, last_extracted_at);",
  "CREATE INDEX idx_vectors_capsule_source ON vectors(capsule_id, source_id);",
  "CREATE INDEX idx_vectors_capsule_document ON vectors(capsule_id, document_id);",
  "CREATE INDEX idx_vectors_capsule_created ON vectors(capsule_id, created_at);",
  "CREATE INDEX idx_parsed_units_capsule_document ON parsed_units(capsule_id, document_id);",
  "CREATE INDEX idx_parser_diagnostics_capsule_created ON parser_diagnostics(capsule_id, created_at DESC, id DESC);",
  "CREATE INDEX idx_indexing_jobs_capsule_started ON indexing_jobs(capsule_id, started_at DESC, id DESC);",
] as const;

const V10_SOURCE_AND_DELETE_INDEXES: readonly string[] = [
  CREATE_KNOWLEDGE_SOURCES,
  `
INSERT INTO knowledge_sources (
  id, display_name, description, tags_json, scope_kind, scope_json, created_at, updated_at
)
SELECT id, display_name, description, tags_json, scope_kind, scope_json, MIN(created_at), MAX(updated_at)
FROM capsule_sources
GROUP BY id;
`.trim(),
  "CREATE INDEX idx_knowledge_sources_updated ON knowledge_sources(updated_at DESC, id ASC);",
  "CREATE INDEX idx_capsule_set_members_capsule ON capsule_set_members(capsule_id);",
  "CREATE INDEX idx_document_texts_capsule ON document_texts(capsule_id);",
  "CREATE INDEX idx_pages_capsule ON pages(capsule_id);",
  "CREATE INDEX idx_sections_capsule ON sections(capsule_id);",
] as const;

const CREATE_CAPSULE_MEMBERSHIP_CHANGES_V5 = CREATE_CAPSULE_MEMBERSHIP_CHANGES.replace(
  "capsule_membership_changes",
  "capsule_membership_changes_v5",
);

const CREATE_CAPSULE_AUDIT_EVENTS_V5 = CREATE_CAPSULE_AUDIT_EVENTS.replace(
  "capsule_audit_events",
  "capsule_audit_events_v5",
);

const COPY_CAPSULE_MEMBERSHIP_CHANGES_TO_V5 = `
INSERT INTO capsule_membership_changes_v5 (
  id, capsule_id, change_kind, source_id, details_json, occurred_at
)
SELECT id, capsule_id, change_kind, source_id, details_json, occurred_at
FROM capsule_membership_changes;
`.trim();

const COPY_CAPSULE_AUDIT_EVENTS_TO_V5 = `
INSERT INTO capsule_audit_events_v5 (
  id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, occurred_at
)
SELECT id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, occurred_at
FROM capsule_audit_events;
`.trim();

const CREATE_CAPSULE_AUDIT_EVENTS_V7 = CREATE_CAPSULE_AUDIT_EVENTS.replace(
  "capsule_audit_events",
  "capsule_audit_events_v7",
);

const COPY_CAPSULE_AUDIT_EVENTS_TO_V7 = `
INSERT INTO capsule_audit_events_v7 (
  id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, details_json, occurred_at
)
SELECT id, capsule_id, kind, source_id, job_id, error_code, processed_documents, failed_documents,
  deleted_vector_count, deleted_extracted_text_count, NULL, occurred_at
FROM capsule_audit_events;
`.trim();

const REBUILD_AUDIT_TABLES_FOR_DELETE_DURABILITY: readonly string[] = [
  CREATE_CAPSULE_MEMBERSHIP_CHANGES_V5,
  COPY_CAPSULE_MEMBERSHIP_CHANGES_TO_V5,
  "DROP TABLE capsule_membership_changes;",
  "ALTER TABLE capsule_membership_changes_v5 RENAME TO capsule_membership_changes;",
  CREATE_CAPSULE_MEMBERSHIP_CHANGES_INDEX,
  CREATE_CAPSULE_AUDIT_EVENTS_V5,
  COPY_CAPSULE_AUDIT_EVENTS_TO_V5,
  "DROP TABLE capsule_audit_events;",
  "ALTER TABLE capsule_audit_events_v5 RENAME TO capsule_audit_events;",
  CREATE_CAPSULE_AUDIT_EVENTS_INDEX,
] as const;

// v33 (KEIKO-0371). capsule_sources carries a `FOREIGN KEY (id) REFERENCES knowledge_sources(id)
// ON DELETE RESTRICT` clause on a FRESH install, but no migration ever added it to a store created
// at v1 — SQLite cannot ALTER a foreign key onto an existing table, so the constraint was silently
// absent for every upgraded store. Rebuilt with the same create-copy-drop-rename shape used for the
// audit tables above, but unlike those (leaf, nothing references them) capsule_sources is the FK
// TARGET of eight dependent tables — see "Suspended-enforcement migrations" at the top of this
// file. `requiresForeignKeysSuspended: true` on the migration entry below is what keeps this DROP
// from cascading. The copy carries over EVERY existing row unconditionally: a rebuild must never
// filter rows being copied forward (e.g. to paper over a row that would fail the new FK), because
// dropping a capsule_sources row here — even one with no matching knowledge_sources row — would
// orphan ITS OWN dependents (documents, chunks, vectors, …) under suspended enforcement, silently
// reproducing the exact failure class this migration exists to close. `PRAGMA foreign_key_check`
// after the rebuild is the backstop: it catches a genuinely dangling capsule_sources.id (the v10
// backfill's `GROUP BY id` should make this impossible, but this migration does not assume it) and
// aborts the whole migration rather than committing an orphaned row either direction.
const CREATE_CAPSULE_SOURCES_V33 = CREATE_CAPSULE_SOURCES.replace(
  "CREATE TABLE capsule_sources",
  "CREATE TABLE capsule_sources_v33",
);

const COPY_CAPSULE_SOURCES_TO_V33 = `
INSERT INTO capsule_sources_v33 (
  id, capsule_id, display_name, description, tags_json, scope_kind, scope_json, created_at, updated_at
)
SELECT id, capsule_id, display_name, description, tags_json, scope_kind, scope_json, created_at, updated_at
FROM capsule_sources;
`.trim();

const REBUILD_CAPSULE_SOURCES_FOR_SOURCE_FK: readonly string[] = [
  CREATE_CAPSULE_SOURCES_V33,
  COPY_CAPSULE_SOURCES_TO_V33,
  "DROP TABLE capsule_sources;",
  "ALTER TABLE capsule_sources_v33 RENAME TO capsule_sources;",
] as const;

export const KNOWLEDGE_CAPSULE_MIGRATIONS: readonly KnowledgeCapsuleMigration[] = [
  {
    version: 1,
    reason: "Initial schema for Local Knowledge Connector capsule store (Issue #265).",
    up: [...V1_DDL_WITHOUT_V2, ...V1_INDEXES_WITHOUT_V2],
  },
  {
    version: 2,
    reason:
      "Audit trail for capsule composition events (add-source, remove-source, compose-set) for Issue #263.",
    up: [CREATE_CAPSULE_MEMBERSHIP_CHANGES, CREATE_CAPSULE_MEMBERSHIP_CHANGES_INDEX],
  },
  {
    version: 3,
    reason: "Persist metadata-only capsule lifecycle and retention audit events for Issue #201.",
    up: [CREATE_CAPSULE_AUDIT_EVENTS, CREATE_CAPSULE_AUDIT_EVENTS_INDEX],
  },
  {
    version: 4,
    reason:
      "Persist normalized extracted text for binary parsers so chunk offsets project against extracted content.",
    up: [CREATE_DOCUMENT_TEXTS],
  },
  {
    version: 5,
    reason: "Keep metadata-only capsule audit rows durable after capsule deletion for Issue #201.",
    up: REBUILD_AUDIT_TABLES_FOR_DELETE_DURABILITY,
  },
  {
    version: 6,
    reason:
      "Persist chunking strategy version so stale chunks and vectors are re-emitted after Issue #195 strategy changes.",
    up: ["ALTER TABLE chunks ADD COLUMN chunking_strategy_version TEXT;"],
  },
  {
    version: 7,
    reason:
      "Persist retrieval, answer-context, and model-bound chunk usage audit metadata for Issue #201.",
    up: [
      CREATE_CAPSULE_AUDIT_EVENTS_V7,
      COPY_CAPSULE_AUDIT_EVENTS_TO_V7,
      "DROP TABLE capsule_audit_events;",
      "ALTER TABLE capsule_audit_events_v7 RENAME TO capsule_audit_events;",
      CREATE_CAPSULE_AUDIT_EVENTS_INDEX,
    ],
  },
  {
    version: 8,
    reason:
      "Persist per-chunk character offsets so each chunk embeds its own bounded sub-span " +
      "instead of re-deriving the full parsed-unit span at index time (Epic #189, Issue #195). " +
      "Columns are nullable; chunks indexed before this migration fall back to the parsed-unit " +
      "span until the capsule is reindexed.",
    up: [
      "ALTER TABLE chunks ADD COLUMN character_start INTEGER;",
      "ALTER TABLE chunks ADD COLUMN character_end INTEGER;",
    ],
  },
  {
    version: 9,
    reason:
      "Add large-capsule scoped indexes for retrieval filters, health counts, bounded history reads, and retention cleanup (Issue #265 audit).",
    up: V9_PERFORMANCE_INDEXES,
  },
  {
    version: 10,
    reason:
      "Persist KnowledgeSources independently from capsule membership and index capsule-delete verification paths (Issue #193 audit).",
    up: V10_SOURCE_AND_DELETE_INDEXES,
  },
  {
    version: 11,
    reason:
      "Persist durable per-document extraction checkpoints for bounded large-document ingestion " +
      "so interrupted large-document jobs resume from progress instead of restarting (Epic #1160, Issue #1286).",
    up: [
      CREATE_EXTRACTION_CHECKPOINTS_BEFORE_V34,
      CREATE_EXTRACTION_CHECKPOINTS_PHASE_INDEX,
      CREATE_EXTRACTION_CHECKPOINTS_JOB_INDEX,
    ],
  },
  {
    version: 12,
    reason:
      "Persist bounded per-window extracted text so progressive large-document extraction never " +
      "holds the whole document text in memory and stores it once with linear growth (Epic #1160, Issue #1286).",
    up: [CREATE_DOCUMENT_TEXT_WINDOWS, CREATE_DOCUMENT_TEXT_WINDOWS_SPAN_INDEX],
  },
  {
    version: 13,
    reason:
      "Persist a deterministic, non-reversible section path hash so encrypted randomized section " +
      "labels retain duplicate-section uniqueness without storing labels in plaintext (Issue #1322 audit).",
    up: [
      "ALTER TABLE sections ADD COLUMN section_path_hash TEXT;",
      CREATE_SECTIONS_SECTION_PATH_HASH_INDEX,
    ],
  },
  {
    version: 14,
    reason:
      "Persist metadata-only PDF citation preview audit events for authorization, recoverable, " +
      "and blocked outcomes (Issue #1632).",
    up: [
      CREATE_CAPSULE_AUDIT_EVENTS_V14,
      COPY_CAPSULE_AUDIT_EVENTS_TO_V14,
      "DROP TABLE capsule_audit_events;",
      "ALTER TABLE capsule_audit_events_v14 RENAME TO capsule_audit_events;",
      CREATE_CAPSULE_AUDIT_EVENTS_INDEX,
    ],
  },
  {
    version: 15,
    reason:
      "Persist content-addressed PDF preview blobs and metadata-only byte-delivery audit events.",
    up: [
      "ALTER TABLE documents ADD COLUMN blob_ref TEXT;",
      CREATE_DOCUMENT_BLOBS,
      CREATE_DOCUMENT_BLOBS_DOCUMENT_INDEX,
      CREATE_CAPSULE_AUDIT_EVENTS_V15,
      COPY_CAPSULE_AUDIT_EVENTS_TO_V15,
      "DROP TABLE capsule_audit_events;",
      "ALTER TABLE capsule_audit_events_v15 RENAME TO capsule_audit_events;",
      CREATE_CAPSULE_AUDIT_EVENTS_INDEX,
    ],
  },
  {
    version: 16,
    reason:
      "Persist SQLite FTS5/BM25 chunk lexical index for true dense+lexical hybrid retrieval with RRF fusion.",
    up: [
      CREATE_CHUNK_LEXICAL_INDEX,
      CREATE_CHUNK_LEXICAL_FTS,
      CREATE_CHUNK_LEXICAL_INDEX_AI,
      CREATE_CHUNK_LEXICAL_INDEX_AD,
      CREATE_CHUNK_LEXICAL_INDEX_AU,
      CREATE_CHUNK_LEXICAL_CAPSULE_SOURCE_INDEX,
      CREATE_CHUNK_LEXICAL_CAPSULE_DOCUMENT_INDEX,
    ],
  },
  {
    version: 17,
    reason:
      "Persist encrypted contextual-retrieval chunk prefixes and augmented/indexed text while preserving original citation offsets.",
    up: [
      "ALTER TABLE chunks ADD COLUMN contextual_retrieval_key TEXT;",
      "ALTER TABLE chunks ADD COLUMN context_prefix TEXT;",
      "ALTER TABLE chunks ADD COLUMN augmented_text TEXT;",
      "ALTER TABLE chunks ADD COLUMN context_status TEXT;",
      "ALTER TABLE chunks ADD COLUMN context_updated_at INTEGER;",
    ],
  },
  {
    version: 18,
    reason:
      "Persist hardened embedding identity fields for normalization, instruction version, dimensions parameter, and embedding-space fingerprint.",
    up: [
      "ALTER TABLE capsules ADD COLUMN embedding_normalization TEXT;",
      "ALTER TABLE capsules ADD COLUMN embedding_instruction_version TEXT;",
      "ALTER TABLE capsules ADD COLUMN embedding_space_fingerprint TEXT;",
      "ALTER TABLE capsules ADD COLUMN embedding_dimensions_param INTEGER;",
      "ALTER TABLE vectors ADD COLUMN embedding_normalization TEXT;",
      "ALTER TABLE vectors ADD COLUMN embedding_instruction_version TEXT;",
      "ALTER TABLE vectors ADD COLUMN embedding_space_fingerprint TEXT;",
      "ALTER TABLE vectors ADD COLUMN embedding_dimensions_param INTEGER;",
    ],
  },
  {
    version: 19,
    reason: "Persist metadata-only source rebind audit events for local-knowledge root repair.",
    up: [
      CREATE_CAPSULE_AUDIT_EVENTS_V19,
      COPY_CAPSULE_AUDIT_EVENTS_TO_V19,
      "DROP TABLE capsule_audit_events;",
      "ALTER TABLE capsule_audit_events_v19 RENAME TO capsule_audit_events;",
      CREATE_CAPSULE_AUDIT_EVENTS_INDEX,
    ],
  },
  {
    version: 20,
    reason:
      "Persist per-capsule contextual retrieval settings so index-time context generation is controlled by capsule configuration.",
    up: [
      "ALTER TABLE capsules ADD COLUMN contextual_retrieval_enabled INTEGER;",
      "ALTER TABLE capsules ADD COLUMN contextual_retrieval_model_id TEXT;",
      "ALTER TABLE capsules ADD COLUMN contextual_retrieval_prompt_version TEXT;",
      "ALTER TABLE capsules ADD COLUMN contextual_retrieval_strict INTEGER;",
      "ALTER TABLE capsules ADD COLUMN contextual_retrieval_max_context_chars INTEGER;",
      "ALTER TABLE capsules ADD COLUMN contextual_retrieval_document_context_max_chars INTEGER;",
    ],
  },
  {
    version: 21,
    reason:
      "Persist optional runtime vector-index state so dense search can be invalidated by reindex/delete flows and diagnosed independently from the vectors table.",
    up: [CREATE_VECTOR_INDEX_STATE, CREATE_VECTOR_INDEX_STATE_STATUS_INDEX],
  },
  {
    version: 22,
    reason: "Add a covering page-span index for citation page hops during scoped vector retrieval.",
    up: [CREATE_PAGES_CAPSULE_DOC_SPAN_INDEX],
  },
  {
    version: 23,
    reason:
      "Make content-addressed PDF preview blobs capsule-owned so deleting the first source/document does not destroy bytes still referenced by duplicate documents.",
    up: [
      CREATE_DOCUMENT_BLOBS_V23,
      COPY_DOCUMENT_BLOBS_TO_V23,
      "DROP TABLE document_blobs;",
      "ALTER TABLE document_blobs_v23 RENAME TO document_blobs;",
      CREATE_DOCUMENT_BLOBS_DOCUMENT_INDEX,
    ],
  },
  {
    version: 24,
    reason: "Persist additive Knowledge Pod model-use policy JSON for sealed local pod behavior.",
    up: ["ALTER TABLE capsules ADD COLUMN model_use_policy_json TEXT;"],
  },
  {
    version: 25,
    reason:
      "Persist additive html-block anchor_id (in-document fragment id) for high-quality technical HTML manual retrieval and anchor-precise citations (#1855).",
    up: ["ALTER TABLE parsed_units ADD COLUMN anchor_id TEXT;"],
  },
  {
    version: 26,
    reason:
      "Persist approved HTML manual source metadata for governed citation reopen without exposing raw roots on browser wires (#1854).",
    up: [CREATE_HTML_MANUAL_SOURCES_V26, CREATE_HTML_MANUAL_SOURCES_FINGERPRINT_INDEX],
  },
  {
    version: 27,
    reason:
      "Persist approved HTML manual crawl limits and per-page content fingerprints so an explicit refresh reproduces the exact bounded crawl and classifies added/changed/removed/unchanged pages without exposing raw content (#1856).",
    up: [
      "ALTER TABLE html_manual_sources ADD COLUMN max_pages INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN max_depth INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN max_bytes INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN max_link_sample INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN timeout_ms INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN follow_redirects INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN source_scope_version INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN last_refreshed_at INTEGER;",
      "ALTER TABLE html_manual_sources ADD COLUMN last_crawl_run_id TEXT;",
      "ALTER TABLE html_manual_sources ADD COLUMN last_change_summary_json TEXT;",
      CREATE_HTML_MANUAL_PAGE_FINGERPRINTS,
      CREATE_HTML_MANUAL_PAGE_FINGERPRINTS_SOURCE_INDEX,
    ],
  },
  {
    version: 28,
    reason:
      "Persist approved connector sync scopes and per-item content fingerprints so an explicit connector re-sync reproduces the exact bounded run and classifies added/changed/removed/unchanged items without exposing raw content (Epic #2238, Issue #2242, ADR-0128 D5).",
    up: [
      CREATE_CONNECTOR_SOURCES_V28,
      CREATE_CONNECTOR_ITEM_FINGERPRINTS_V28,
      CREATE_CONNECTOR_ITEM_FINGERPRINTS_SOURCE_INDEX,
    ],
  },
  {
    version: 29,
    reason:
      "Jira connector sync (#2243): persist the approved opaque JQL narrowing beside the project keys (scope preservation — a re-sync reconstructs the exact approved scope, JQL included, and can never widen it), the provider-clock incremental watermark (the verbatim max `updated` timestamp of the last applied run, so `updated >=` narrowing compares provider time in UTC instead of trusting the local clock), and the per-item structured citation metadata projection (bounded display-safe field values — status, type, assignee, labels, priority, estimates, parent/subtask/link keys — never a body). All three columns are additive and nullable; Confluence rows leave them NULL.",
    up: [
      "ALTER TABLE connector_sources ADD COLUMN scope_jql TEXT;",
      "ALTER TABLE connector_sources ADD COLUMN provider_watermark TEXT;",
      "ALTER TABLE connector_item_fingerprints ADD COLUMN citation_metadata_json TEXT;",
    ],
  },
  {
    version: 30,
    reason:
      "Bring the real-working-tree repository Knowledge Pod tables (run history, file fingerprint " +
      "baselines, code-chunk line ranges) into the versioned schema ledger instead of runtime " +
      "`CREATE TABLE IF NOT EXISTS` ensurers, so a busy or locked store surfaces as a deterministic " +
      "migration failure rather than a pod read-path failure (Issue #2569, ADR-0152 D8).",
    up: [
      CREATE_REPOSITORY_POD_RUNS,
      CREATE_REPOSITORY_FILE_FINGERPRINTS,
      CREATE_REPOSITORY_CHUNK_LINE_RANGES,
    ],
  },
  {
    version: 31,
    reason:
      "Discard runtime-only vector materialization state written with the collision-prone v1 " +
      "embedding-identity key. Stored encrypted vectors remain intact and the bounded in-memory " +
      "index is rebuilt on demand with the versioned collision-free v2 key (Epic #2556, ADR-0164).",
    up: ["DELETE FROM vector_index_state;"],
  },
  {
    version: 32,
    reason:
      "Make vector-index cache invalidation fail closed for every SQLite vector mutation, " +
      "including cascades, retention, encryption migration, and package-internal maintenance. " +
      "Schema-owned triggers dirty the runtime materialization marker so a ready lookup remains " +
      "constant-time without trusting callers to remember an invalidation side effect (Epic #2556, ADR-0164).",
    up: [
      CREATE_VECTORS_INDEX_STATE_INSERT_TRIGGER,
      CREATE_VECTORS_INDEX_STATE_UPDATE_TRIGGER,
      CREATE_VECTORS_INDEX_STATE_DELETE_TRIGGER,
    ],
  },
  {
    version: 33,
    reason:
      "Add the knowledge_sources foreign key to capsule_sources for stores upgraded from v1. A " +
      "fresh install has carried FOREIGN KEY (id) REFERENCES knowledge_sources(id) ON DELETE " +
      "RESTRICT since the table was introduced, but SQLite cannot ALTER a foreign key onto an " +
      "existing table, so no migration ever added it and every upgraded store ran without the " +
      "constraint that stops a knowledge_sources row being deleted while a capsule still " +
      "references it (KEIKO-0371). Runs with foreign keys suspended around its own transaction " +
      "instead of the shared migration transaction — see requiresForeignKeysSuspended and the " +
      '"Suspended-enforcement migrations" note at the top of this file.',
    up: REBUILD_CAPSULE_SOURCES_FOR_SOURCE_FK,
    requiresForeignKeysSuspended: true,
  },
  {
    version: 34,
    reason:
      "Persist what a progressive PDF extraction learned about repeated page furniture, as " +
      "content-free digests, so a resumed run removes the same lines as a continuous one (#4235). " +
      "Rows written before it hold an empty list; they belong to an older parser version, whose " +
      "fingerprint already refuses the resume.",
    up: [ADD_EXTRACTION_CHECKPOINTS_LEARNED_FURNITURE],
  },
  {
    version: 35,
    reason:
      "Change the ONE central embedding model without a gap (#4821): a shadow vector table the " +
      "target model is embedded into while the old vectors keep answering, and a per-pod record " +
      "of the person's choice (re-index or leave) and its progress. The active model lives in " +
      "schema_meta; one cutover transaction moves every ready pod onto the target at once. A " +
      "live vector whose embedding identity differs from its pod's is refused by trigger, so a " +
      "job or restore racing the cutover can never mix two embedding spaces in one pod.",
    up: [
      CREATE_VECTORS_IDENTITY_INSERT_GUARD_V35,
      CREATE_VECTORS_IDENTITY_UPDATE_GUARD_V35,
      CREATE_VECTORS_SHADOW,
      CREATE_VECTORS_SHADOW_CAPSULE_DOCUMENT_INDEX,
      CREATE_VECTORS_SHADOW_CHUNK_INDEX,
      CREATE_EMBEDDING_MIGRATION_PODS,
      CREATE_CHUNKS_TEXT_STALES_SHADOW,
    ],
  },
  {
    version: 36,
    reason:
      "Persist the real page count of a progressive PDF with its checkpoint, a body-free integer, " +
      "so the pod page can show pages read of the total. Rows written before it hold NULL, which " +
      "reads as a total that is not known yet. Also index vectors by chunk, so finding the passages " +
      "of a large document that still need a vector, and deleting a pod, stay proportional to the " +
      "work instead of reading every vector of the pod per passage.",
    up: [ADD_EXTRACTION_CHECKPOINTS_TOTAL_PAGES, CREATE_VECTORS_CAPSULE_CHUNK_INDEX],
  },
  {
    version: 37,
    reason: "Look up a parsed unit's chunks directly when replacing or removing a document.",
    up: [CREATE_CHUNKS_CAPSULE_PARSED_UNIT_INDEX],
  },
  {
    version: 38,
    reason: "Enforce all embedding identity components on live vector inserts and updates.",
    up: [
      "DROP TRIGGER vectors_identity_bi;",
      "DROP TRIGGER vectors_identity_bu;",
      CREATE_VECTORS_IDENTITY_INSERT_GUARD,
      CREATE_VECTORS_IDENTITY_UPDATE_GUARD,
    ],
  },
] as const;

// Expected table/index names; consumers can iterate to assert presence without re-parsing
// the DDL strings. Mirrors the order of KNOWLEDGE_CAPSULE_DDL after the leading PRAGMA.
//
// `KNOWLEDGE_CAPSULE_V1_TABLES` lists only the tables that exist after a v1-only migration
// (i.e. the original 12 tables without the v2 audit table). The store uses this narrower
// set for the pre-migration check so that an existing v1 database is not falsely treated
// as corrupt before migrations run.
export const KNOWLEDGE_CAPSULE_V1_TABLES: readonly string[] = [
  "capsules",
  "capsule_sources",
  "capsule_set_members",
  "documents",
  "pages",
  "sections",
  "parsed_units",
  "chunks",
  "vectors",
  "parser_diagnostics",
  "indexing_jobs",
  "schema_meta",
] as const;

export const KNOWLEDGE_CAPSULE_TABLES: readonly string[] = [
  ...KNOWLEDGE_CAPSULE_V1_TABLES,
  "knowledge_sources",
  "html_manual_sources",
  "html_manual_page_fingerprints",
  "connector_sources",
  "connector_item_fingerprints",
  "document_texts",
  "capsule_membership_changes",
  "capsule_audit_events",
  "extraction_checkpoints",
  "document_text_windows",
  "document_blobs",
  "vector_index_state",
  "chunk_lexical_index",
  "chunk_lexical_fts",
  "repository_pod_runs",
  "repository_file_fingerprints",
  "repository_chunk_line_ranges",
  "vectors_shadow",
  "embedding_migration_pods",
] as const;

export const KNOWLEDGE_CAPSULE_INDEX_NAMES: readonly string[] = [
  "idx_knowledge_sources_updated",
  "idx_html_manual_sources_fingerprint",
  "idx_html_manual_page_fingerprints_source",
  "idx_connector_item_fingerprints_source",
  "idx_capsule_set_members_capsule",
  "idx_document_texts_capsule",
  "idx_pages_capsule",
  "idx_pages_capsule_doc_span",
  "idx_sections_capsule",
  "idx_sections_document_section_path_hash",
  "idx_documents_capsule_source",
  "idx_documents_capsule_status",
  "idx_documents_content_hash",
  "idx_documents_capsule_last_extracted",
  "idx_chunks_capsule_document_order",
  "idx_chunks_capsule_parsed_unit",
  "idx_chunk_lexical_capsule_source",
  "idx_chunk_lexical_capsule_document",
  "idx_vectors_capsule",
  "idx_vectors_capsule_source",
  "idx_vectors_capsule_document",
  "idx_vectors_capsule_created",
  "idx_vectors_capsule_chunk",
  "idx_vectors_capsule_identity",
  "idx_vector_index_state_capsule_status",
  "idx_parsed_units_capsule_document",
  "idx_parser_diagnostics_capsule_doc",
  "idx_parser_diagnostics_capsule_created",
  "idx_indexing_jobs_capsule_status",
  "idx_indexing_jobs_capsule_started",
  "idx_capsule_membership_changes_capsule_time",
  "idx_capsule_audit_events_capsule_time",
  "idx_extraction_checkpoints_capsule_phase",
  "idx_extraction_checkpoints_job",
  "idx_document_text_windows_span",
  "idx_document_blobs_created_document",
  "idx_vectors_shadow_capsule_document",
  "idx_vectors_shadow_chunk",
] as const;
