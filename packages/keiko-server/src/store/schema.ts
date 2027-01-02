// ADR-0013 D5 — Schema v1 + migration runner via PRAGMA user_version. Forward-only, idempotent,
// transactional. Each migration is a `.sql` string of one or more CREATE/ALTER statements; the
// runner applies migrations whose 1-based index > current user_version.

import { duringDataUpgrade } from "@oscharko-dev/keiko-security/data-upgrade-notice";
import { ensureChatCutAnswersTable } from "./chatCutAnswers.js";
import { ASK_HUMAN_SCHEMA_SQL } from "../ask-human/schema.js";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ServerLogSink } from "../observability/index.js";
import { migrateJourneyOutcomeProjection } from "./journeyOutcomeMigration.js";
import { backfillPendingMemoryLearningErasures } from "./chatMemoryLearning.js";
import {
  GROUNDED_MEMORY_PURGE_SCHEMA_VERSION,
  PENDING_SCRUBS_TABLE_SQL,
  beginGroundedMemoryPurge,
  finishGroundedMemoryPurge,
  resumeGroundedMemoryScrub,
} from "./groundedMemoryPurge.js";
import {
  WORKSPACE_SLOT_PLACE_SCHEMA_VERSION,
  WORKSPACE_SLOT_PLACE_SQL,
  logWorkspaceSlotPlaces,
  settleWorkspaceSlotPlaces,
} from "./workspaceSlotPlaces.js";
import {
  CHAT_DOCUMENT_HISTORY_SEARCH_SCHEMA,
  CHAT_HISTORY_SEARCH_SCHEMA,
} from "./chatHistorySearchSchema.js";
import {
  migrateLegacyProjectManifests,
  migrateWorkspaceRootObjectIdentities,
  repairOrphanWorkspaceManifests,
} from "./workspaceManifests.js";

export const SCHEMA_VERSION = 121;

const FRESH_SESSION_REASON_SCHEMA_VERSION = 102;
const WAKE_FENCE_REASON_SCHEMA_VERSION = 103;
const ADD_WAKE_FENCE_REASON_COLUMN_SQL = `ALTER TABLE coding_runtime_snapshots ADD COLUMN fresh_session_reason TEXT
  CHECK (fresh_session_reason IS NULL OR fresh_session_reason IN ('previous-session-not-kept', 'runtime-changed', 'workspace-changed', 'previous-session-unusable', 'memory-changed', 'model-keeps-no-history', 'wake-predecessor-fenced'));`;

// The schema that introduced workspace manifests; a store at or beyond it may hold the manifest
// without roots that an upgrade from an older schema used to leave behind.
const LEGACY_MANIFEST_BACKFILL_SCHEMA_VERSION = 15;

interface Migration {
  readonly version: number;
  readonly sql: string;
  readonly apply?: (db: DatabaseSync, activityLog?: ServerLogSink) => void;
  /**
   * Runs inside the transaction like `apply` and returns what must happen only once the transaction
   * has committed (a log line that states a finished fact, a WAL checkpoint). A failed migration
   * runs none of it.
   */
  readonly applyDeferred?: (db: DatabaseSync, activityLog?: ServerLogSink) => () => void;
  /**
   * The migration rebuilds a table that other tables reference by foreign key. Under enforced
   * foreign keys its `DROP TABLE` would cascade-delete every child row, so the runner follows
   * SQLite's documented procedure: foreign keys off around the transaction, a `foreign_key_check`
   * before the commit, foreign keys back on afterwards.
   */
  readonly rebuildsReferencedTable?: true;
}

export class UiStoreSchemaVersionError extends Error {
  public readonly code = "UI_STORE_SCHEMA_NEWER" as const;

  public constructor(actual: number, supported: number) {
    super(
      `UI store schema version ${String(actual)} is newer than this binary supports (${String(
        supported,
      )}).`,
    );
    this.name = "UiStoreSchemaVersionError";
  }
}

const V1_SQL = `
CREATE TABLE projects (
  path TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  favorite INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL
) STRICT;

CREATE TABLE chats (
  id TEXT NOT NULL PRIMARY KEY,
  project_path TEXT NOT NULL REFERENCES projects(path) ON DELETE CASCADE,
  title TEXT NOT NULL,
  selected_model TEXT NOT NULL,
  branch_label TEXT,
  status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE chat_messages (
  id TEXT NOT NULL PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  run_id TEXT,
  workflow_id TEXT,
  workflow_status TEXT,
  short_result TEXT
) STRICT;

CREATE INDEX idx_chats_project_path ON chats(project_path);
CREATE INDEX idx_messages_chat_id ON chat_messages(chat_id);
CREATE INDEX idx_messages_chat_ts ON chat_messages(chat_id, timestamp);
`;

// V2 (issue #66) adds an additive `task_type` column to chat_messages so the chat can label
// non-workflow task runs (verify, explain-plan) without overloading workflow_id. STRICT tables
// require an explicit type for ALTER ... ADD COLUMN; existing rows materialise NULL.
const V2_SQL = `
ALTER TABLE chat_messages ADD COLUMN task_type TEXT;
`;

// V3 (issue #184) adds two additive columns to `chats` so a chat can carry its connected
// Files-window scope across reloads. `connected_scope_paths` keeps its legacy column name but
// stores the JSON scope payload ({ kind, relativePaths }); PR #254 legacy rows that stored only a
// JSON path array decode as files scopes. `connected_scope_at` stores epoch ms. Both NULL for
// pre-binding rows; patching either column to NULL clears the binding. The combination round-trips
// into the wire-type ChatConnectedScope at the store boundary.
const V3_SQL = `
ALTER TABLE chats ADD COLUMN connected_scope_paths TEXT;
ALTER TABLE chats ADD COLUMN connected_scope_at INTEGER;
`;

// V4 (issue #200) adds additive local-knowledge scope state to chats. The JSON payload stores
// either { kind: "capsule", capsuleId, connectedAtMs } or { kind: "capsule-set", capsuleSetId,
// connectedAtMs }. NULL means no local-knowledge scope is selected for the chat.
const V4_SQL = `
ALTER TABLE chats ADD COLUMN local_knowledge_scope_json TEXT;
`;

// V5 (issue #539, epic #532) — relationship engine tables. STRICT mode. The schema follows
// docs/relationship-engine/storage.md §3.1 (relationships, lifecycle history) and
// docs/relationship-engine/audit-events.md §5.5 (relationship_audit_entries sibling table).
// No FOREIGN KEY from relationships → projects: endpoint liveness is resolved at the API edge
// through the RelationshipEndpointResolver port (storage.md §2.2). Indexes serve the bounded
// query patterns from api-contract.md §4.3; partial unique indexes enforce 1:1 cardinality at
// the DB layer as a second barrier alongside the validator (storage.md §3.3, §4.1).
const V5_SQL = `
CREATE TABLE relationships (
  id                  TEXT NOT NULL PRIMARY KEY,
  schema_version      TEXT NOT NULL,
  workspace_scope_id  TEXT NOT NULL,
  scope_kind          TEXT NOT NULL,
  scope_coordinate    TEXT NOT NULL,
  type                TEXT NOT NULL,
  source_kind         TEXT NOT NULL,
  source_id           TEXT NOT NULL,
  target_kind         TEXT NOT NULL,
  target_id           TEXT NOT NULL,
  lifecycle           TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  etag                TEXT NOT NULL,
  confidence          REAL,
  summary             TEXT,
  CHECK (
    schema_version IN ('1')
    AND type IN (
      'reads-context','proposes-patch','uses-tool','starts-workflow',
      'produces-evidence','references-document','depends-on'
    )
    AND lifecycle IN (
      'draft','active','archived','superseded','revoked','blocked','stale'
    )
    AND scope_kind IN ('user','workspace','project','workflow','global')
    AND source_kind IN (
      'memory','capsule','capsule-set','workflow-run','evidence-run',
      'workspace-path','chat','tool','patch-proposal',
      'agent','connector','data-source','skill','mcp-tool'
    )
    AND target_kind IN (
      'memory','capsule','capsule-set','workflow-run','evidence-run',
      'workspace-path','chat','tool','patch-proposal',
      'agent','connector','data-source','skill','mcp-tool'
    )
    AND created_at >= 0
    AND updated_at >= created_at
    AND (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0))
    AND (summary IS NULL OR length(summary) <= 240)
  )
) STRICT;

CREATE INDEX idx_relationships_source
  ON relationships(workspace_scope_id, source_kind, source_id);
CREATE INDEX idx_relationships_target
  ON relationships(workspace_scope_id, target_kind, target_id);
CREATE INDEX idx_relationships_type
  ON relationships(workspace_scope_id, type, lifecycle);
CREATE INDEX idx_relationships_lifecycle
  ON relationships(workspace_scope_id, lifecycle, updated_at);

CREATE UNIQUE INDEX uniq_relationships_produces_evidence_source
  ON relationships(workspace_scope_id, source_kind, source_id)
  WHERE type = 'produces-evidence' AND lifecycle IN ('draft','active','archived');

CREATE UNIQUE INDEX uniq_relationships_starts_workflow_target
  ON relationships(workspace_scope_id, target_kind, target_id)
  WHERE type = 'starts-workflow' AND lifecycle IN ('draft','active','archived');

CREATE TABLE relationship_lifecycle_history (
  id              TEXT NOT NULL PRIMARY KEY,
  relationship_id TEXT NOT NULL REFERENCES relationships(id) ON DELETE CASCADE,
  from_state      TEXT NOT NULL,
  to_state        TEXT NOT NULL,
  occurred_at     INTEGER NOT NULL,
  summary         TEXT,
  CHECK (
    from_state IN ('draft','active','archived','superseded','revoked','blocked','stale')
    AND to_state IN ('draft','active','archived','superseded','revoked','blocked','stale')
    AND occurred_at >= 0
    AND (summary IS NULL OR length(summary) <= 240)
  )
) STRICT;

CREATE INDEX idx_relationship_lifecycle_relationship
  ON relationship_lifecycle_history(relationship_id, occurred_at);

CREATE TABLE relationship_audit_entries (
  event_id                       TEXT NOT NULL PRIMARY KEY,
  relationship_audit_schema_ver  TEXT NOT NULL,
  workspace_id                   TEXT NOT NULL,
  sequence                       INTEGER NOT NULL,
  occurred_at                    INTEGER NOT NULL,
  kind                           TEXT NOT NULL,
  relationship_id                TEXT,
  actor_surface                  TEXT NOT NULL,
  redacted_actor_id              TEXT NOT NULL,
  redaction_state                TEXT NOT NULL,
  summary                        TEXT NOT NULL,
  payload_json                   TEXT NOT NULL,
  CHECK (
    relationship_audit_schema_ver IN ('1')
    AND kind IN (
      'relationship.created','relationship.updated','relationship.deleted',
      'relationship.reconnected','relationship.validation-denied',
      'relationship.policy-denied','relationship.activity-transitioned',
      'relationship.impact-analysis-bounded','relationship.health-finding'
    )
    AND actor_surface IN ('chat','inspector','workflow','health-check','system')
    AND redaction_state IN ('redacted-on-write','redacted-on-write-and-persist')
    AND sequence >= 0
    AND occurred_at >= 0
    AND length(summary) <= 240
  )
) STRICT;

CREATE UNIQUE INDEX uniq_relationship_audit_workspace_sequence
  ON relationship_audit_entries(workspace_id, sequence);
CREATE INDEX idx_relationship_audit_workspace_occurred_at
  ON relationship_audit_entries(workspace_id, occurred_at);
CREATE INDEX idx_relationship_audit_relationship
  ON relationship_audit_entries(workspace_id, relationship_id, occurred_at)
  WHERE relationship_id IS NOT NULL;
`;

// V6 — persist the redacted, browser-safe grounded answer projection on assistant messages.
// This stores citation metadata and context summaries only, not retrieved excerpt contents.
const V6_SQL = `
ALTER TABLE chat_messages ADD COLUMN grounded_answer_json TEXT;
`;

// V7 (issue #445, epic #443) — durable managed task-workspace instances. STRICT mode. One row per
// provisioned/activated task workspace; the partial unique index on (repository_id, task_id) enforces
// the idempotency invariant at the DB layer as a second barrier alongside the deterministic id
// derivation (AC3). All columns are content-free per the #444 contract (ids/hashes, enums, ISO
// timestamps, branch/path names); `lock_json`, `drift_markers_json`, and `recovery_hints_json` carry
// the nested WorkspaceLock / drift-marker / recovery-hint shapes the contract validator gates.
const V7_SQL = `
CREATE TABLE task_workspace_instances (
  workspace_id           TEXT NOT NULL PRIMARY KEY,
  schema_version         TEXT NOT NULL,
  task_id                TEXT NOT NULL,
  repository_id          TEXT NOT NULL,
  repository_root        TEXT NOT NULL,
  base_branch            TEXT NOT NULL,
  task_branch            TEXT NOT NULL,
  managed_worktree_path  TEXT NOT NULL,
  gitdir_identity        TEXT NOT NULL,
  lifecycle_state        TEXT NOT NULL,
  health                 TEXT NOT NULL,
  lock_json              TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  last_verified_at       TEXT,
  last_verified_head     TEXT,
  drift_markers_json     TEXT NOT NULL,
  recovery_hints_json    TEXT NOT NULL,
  audit_correlation_id   TEXT NOT NULL,
  CHECK (
    schema_version IN ('1')
    AND lifecycle_state IN (
      'provisioning','active','paused','handoff-ready','archived','merged',
      'abandoned','recovery-required','failed','cleanup-pending'
    )
    AND health IN ('healthy','degraded','drifted','locked-out','missing','unknown')
  )
) STRICT;

CREATE UNIQUE INDEX uniq_task_workspace_repo_task
  ON task_workspace_instances(repository_id, task_id);
CREATE INDEX idx_task_workspace_repository
  ON task_workspace_instances(repository_id, updated_at);
`;

// V8 (issue #446, epic #443) — singleton active task-workspace pointer. Studio binds exactly ONE
// active task workspace at a time; this table holds at most one row (id pinned to the constant
// 'active', enforced by CHECK). The WorkspaceBinding surfaces consume is DERIVED from the referenced
// instance (binding.ts), never stored, so the active root has no second copy to drift. Content-free:
// an opaque workspace id + an opaque actor id + ISO timestamps only. ON DELETE CASCADE clears the
// pointer when the referenced instance is removed (the lifecycle service also clears it defensively).
const V8_SQL = `
CREATE TABLE task_workspace_active_pointer (
  id            TEXT NOT NULL PRIMARY KEY DEFAULT 'active',
  workspace_id  TEXT NOT NULL,
  set_by        TEXT NOT NULL,
  set_at        TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  CHECK (id = 'active'),
  FOREIGN KEY (workspace_id) REFERENCES task_workspace_instances(workspace_id) ON DELETE CASCADE
) STRICT;
`;

// V9 (issue #1632) adds a server-only assistant-message metadata column for authoritative Local
// Knowledge PDF preview citations. The browser-safe grounded_answer_json remains the public wire
// payload; this sibling JSON stores only the minimum private lineage + content-hash metadata the
// preview authorization contract needs and is never projected through ChatMessage.
const V9_SQL = `
ALTER TABLE chat_messages ADD COLUMN grounded_preview_citations_json TEXT;
`;

// V10 (issue #2256) — content-free runtime lifecycle snapshots. This is deliberately a narrow
// recovery ledger, not an event/token stream: every field is an enum, timestamp, bounded counter,
// digest, or opaque identifier. Runtime process details and model input/output remain transient.
const V10_SQL = `
CREATE TABLE coding_runtime_snapshots (
  run_id TEXT NOT NULL PRIMARY KEY,
  schema_version TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  requested_mode TEXT NOT NULL,
  runtime_source TEXT NOT NULL,
  model_source TEXT NOT NULL,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  terminal_at TEXT,
  recovery_acknowledged_at TEXT,
  predecessor_run_id TEXT,
  task_digest TEXT NOT NULL,
  workspace_digest TEXT NOT NULL,
  operator_digest TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  provenance_digest TEXT NOT NULL,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  patch_byte_count INTEGER NOT NULL DEFAULT 0,
  model_request_count INTEGER NOT NULL DEFAULT 0,
  recovery_handle TEXT,
  CHECK (
    schema_version = '1'
    AND state IN ('starting','ready','running','paused','awaiting-approval','stopping','succeeded','failed','cancelled','taken-over','recovery-required')
    AND requested_mode IN ('governed-assist','supervised-coding','autonomous-delivery')
    AND runtime_source IN ('keiko-sidecar','codex-cli-adapter','delivery-runner')
    AND model_source IN ('keiko-model-gateway','openai-api-key-through-gateway','chatgpt-codex-subscription-profile')
    AND (failure_code IS NULL OR failure_code IN ('runtime-unavailable','active-run-conflict','invalid-intent','authority-resolution-failed','authority-expired','authority-replayed','task-drift','workspace-drift','project-drift','branch-drift','scope-drift','budget-drift','authority-budget-exceeded','source-drift','runtime-failed','revoked','recovery-required'))
    AND revision >= 0
    AND tool_call_count BETWEEN 0 AND 1000000
    AND patch_byte_count BETWEEN 0 AND 1073741824
    AND model_request_count BETWEEN 0 AND 1000000
    AND length(run_id) BETWEEN 1 AND 128
    AND length(task_digest) BETWEEN 1 AND 128
    AND length(workspace_digest) BETWEEN 1 AND 128
    AND length(operator_digest) BETWEEN 1 AND 128
    AND length(authority_digest) BETWEEN 1 AND 128
    AND length(binding_digest) BETWEEN 1 AND 128
    AND length(provenance_digest) BETWEEN 1 AND 128
    AND (recovery_handle IS NULL OR length(recovery_handle) BETWEEN 1 AND 128)
  )
) STRICT;

-- A settled run may be retained, but exactly one nonterminal run occupies the runtime slot.
-- Recovery acknowledgement alone does not set terminal_at; an explicit fresh retry releases it.
CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
  ON coding_runtime_snapshots((1))
  WHERE terminal_at IS NULL;
CREATE INDEX idx_coding_runtime_recent_active
  ON coding_runtime_snapshots(terminal_at, updated_at DESC, run_id);
CREATE INDEX idx_coding_runtime_settled_oldest
  ON coding_runtime_snapshots(terminal_at, updated_at, run_id)
  WHERE terminal_at IS NOT NULL;
`;

// V11 (issue #2549) — singleton requested mode for the MemoriaViva capture surface. The value is
// content-free and reuses the canonical product autonomy vocabulary; effective authority remains
// server-owned and is clamped against the configured deployment ceiling at request time.
const V11_SQL = `
CREATE TABLE memory_autonomy_policy (
  id TEXT NOT NULL PRIMARY KEY,
  requested_mode TEXT NOT NULL,
  CHECK (
    id = 'capture'
    AND requested_mode IN ('governed-assist','supervised-coding','autonomous-delivery')
  )
) STRICT;
`;

// V12 — durable, content-bounded identity for canonical chat-turn retries. Only a SHA-256 digest
// scoped to the chat is stored; the opaque provider/client identity never reaches SQLite. The same
// turn may own at most one user row and one assistant row, and divergent text fails closed. NULL
// preserves all historical and ordinary typed Composer messages.
const V12_SQL = `
ALTER TABLE chat_messages ADD COLUMN client_turn_id TEXT;
ALTER TABLE chat_messages ADD COLUMN client_turn_state TEXT;
CREATE UNIQUE INDEX uniq_chat_messages_client_turn_role
  ON chat_messages(chat_id, client_turn_id, role)
  WHERE client_turn_id IS NOT NULL;
`;

// V13 — immutable content identity for canonical retries. Visible user text remains governed by the
// caller's redaction policy, while idempotency compares only this scope-bound digest of the original
// chat/turn/content tuple. No raw provider id or message body is added to the identity column.
const V13_SQL = `
ALTER TABLE chat_messages ADD COLUMN client_turn_content_digest TEXT;
`;

// V14 (issue #2521, epic #2285, ADR-0147 D3/D8) — persisted canonical workspace-trust records.
// ADR-0147 D8 mandates uiDb (one transaction domain) so a future root-removal (#2524) and trust
// invalidation commit atomically; JSON-beside-SQLite was explicitly rejected. Content-free by
// construction: `root_ref` is an opaque derived reference, `record_json` is the validated
// WorkspaceTrustRecord (opaque digests, closed enums, revisions — never paths or manifest bytes).
// The authoritative payload is `record_json`, re-validated through the contract validator on read.
// The denormalized columns are written from that same record and are never used as authority:
// `revision` backs monotonic revision reads, `updated_at` orders deterministic bounded pruning, and
// the `trust` enum is DB-layer enum enforcement plus cheap content-free inspection.
const V14_SQL = `
CREATE TABLE workspace_trust_records (
  root_ref     TEXT NOT NULL PRIMARY KEY,
  revision     INTEGER NOT NULL,
  trust        TEXT NOT NULL,
  record_json  TEXT NOT NULL,
  updated_at   INTEGER NOT NULL,
  CHECK (
    revision >= 0
    AND trust IN ('trusted','restricted')
    AND length(root_ref) BETWEEN 3 AND 96
    AND length(record_json) BETWEEN 1 AND 8192
    AND updated_at >= 0
  )
) STRICT;

CREATE INDEX idx_workspace_trust_updated ON workspace_trust_records(updated_at, root_ref);
`;

// V15 (issue #2524, epic #2285, ADR-0147 D1/D8/D9) — server-owned ordered workspace manifests.
// Root rows reference, rather than replace, the existing projects registry. `record_json` is the
// authoritative closed WorkspaceManifest contract; relational columns enforce unique membership,
// stable order, and the one-transaction root-removal/trust-invalidation boundary.
const V15_SQL = `
CREATE TABLE workspace_manifests (
  workspace_id       TEXT NOT NULL PRIMARY KEY,
  schema_version     INTEGER NOT NULL,
  manifest_ref       TEXT NOT NULL UNIQUE,
  revision           INTEGER NOT NULL,
  manifest_digest    TEXT NOT NULL,
  focused_root_ref   TEXT NOT NULL,
  record_json        TEXT NOT NULL,
  updated_at         INTEGER NOT NULL,
  CHECK (
    schema_version = 1
    AND revision >= 0
    AND length(workspace_id) BETWEEN 1 AND 128
    AND length(manifest_ref) BETWEEN 3 AND 96
    AND length(manifest_digest) = 64
    AND length(focused_root_ref) BETWEEN 3 AND 96
    AND length(record_json) BETWEEN 1 AND 262144
    AND updated_at >= 0
  )
) STRICT;

CREATE TABLE workspace_manifest_roots (
  workspace_id    TEXT NOT NULL REFERENCES workspace_manifests(workspace_id) ON DELETE CASCADE,
  root_ref        TEXT NOT NULL UNIQUE,
  position        INTEGER NOT NULL,
  project_path    TEXT NOT NULL UNIQUE REFERENCES projects(path) ON DELETE RESTRICT,
  canonical_root  TEXT NOT NULL UNIQUE,
  identity_digest TEXT NOT NULL UNIQUE,
  PRIMARY KEY (workspace_id, root_ref),
  UNIQUE (workspace_id, position),
  CHECK (
    position BETWEEN 0 AND 31
    AND length(root_ref) BETWEEN 3 AND 96
    AND length(canonical_root) BETWEEN 1 AND 4096
    AND length(identity_digest) = 64
  )
) STRICT;

CREATE INDEX idx_workspace_manifest_roots_workspace
  ON workspace_manifest_roots(workspace_id, position);
`;

// V16 (issue #2549, epic #2537, ADR-0146 D1/D5) — monotonic server-owned revision for the
// memory-autonomy singleton. Conditional writes use it to reject stale authority widening while
// still permitting a stale, strictly safer downgrade.
const V16_SQL = `
ALTER TABLE memory_autonomy_policy
  ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);
`;

// V17 (issue #2772, epic #2285) — bind persisted authority to the filesystem object rather than a
// path-bearing, Number-coerced compatibility digest. The private digest is never projected through
// a contract or evidence surface. NULL is an explicit fail-closed state for filesystems without a
// durable birth identity. Every pre-v17 trust row is revoked once because it predates this binding.
const V17_SQL = `
ALTER TABLE workspace_manifest_roots
  ADD COLUMN object_identity_digest TEXT
  CHECK (object_identity_digest IS NULL OR length(object_identity_digest) = 64);
CREATE UNIQUE INDEX uniq_workspace_manifest_root_object_identity
  ON workspace_manifest_roots(object_identity_digest)
  WHERE object_identity_digest IS NOT NULL;
`;

// V18 (#2860) — immutable assistant-response history for regeneration. The current response stays
// on the existing chat_messages row so gateway/history ordering and canonical turn identity remain
// unchanged; this JSON column stores the validated, monotonic version chain atomically with each
// content update. NULL is the legacy single-version representation.
const V18_SQL = `
ALTER TABLE chat_messages ADD COLUMN assistant_response_versions_json TEXT;
`;

// V19 (#2857) — terminal OpenCode process result without process bodies. Only a closed status,
// bounded exit code, saturating counts, truncation flags and SHA-256 digests are retained.
const V19_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN result_status TEXT
  CHECK (result_status IS NULL OR result_status IN ('cancelled','failed','signalled','succeeded'));
ALTER TABLE coding_runtime_snapshots ADD COLUMN exit_code INTEGER
  CHECK (exit_code IS NULL OR exit_code BETWEEN 0 AND 255);
ALTER TABLE coding_runtime_snapshots ADD COLUMN stdout_byte_count INTEGER
  CHECK (stdout_byte_count IS NULL OR stdout_byte_count BETWEEN 0 AND 1073741824);
ALTER TABLE coding_runtime_snapshots ADD COLUMN stdout_line_count INTEGER
  CHECK (stdout_line_count IS NULL OR stdout_line_count BETWEEN 0 AND 1000000);
ALTER TABLE coding_runtime_snapshots ADD COLUMN stdout_sha256 TEXT
  CHECK (stdout_sha256 IS NULL OR length(stdout_sha256) = 64);
ALTER TABLE coding_runtime_snapshots ADD COLUMN stdout_truncated INTEGER
  CHECK (stdout_truncated IS NULL OR stdout_truncated IN (0,1));
ALTER TABLE coding_runtime_snapshots ADD COLUMN stderr_byte_count INTEGER
  CHECK (stderr_byte_count IS NULL OR stderr_byte_count BETWEEN 0 AND 1073741824);
ALTER TABLE coding_runtime_snapshots ADD COLUMN stderr_line_count INTEGER
  CHECK (stderr_line_count IS NULL OR stderr_line_count BETWEEN 0 AND 1000000);
ALTER TABLE coding_runtime_snapshots ADD COLUMN stderr_sha256 TEXT
  CHECK (stderr_sha256 IS NULL OR length(stderr_sha256) = 64);
ALTER TABLE coding_runtime_snapshots ADD COLUMN stderr_truncated INTEGER
  CHECK (stderr_truncated IS NULL OR stderr_truncated IN (0,1));
`;

// V20 (#2906 KEIKO-0532 P1 round-3 review) -- coding_runtime_snapshots.failure_code is a
// table-level CHECK constraint, so SQLite cannot widen it with ALTER TABLE; the table is rebuilt.
// This closes two literals CODING_WORKBENCH_RUNTIME_FAILURE_CODES already admitted but the
// constraint rejected -- 'approval-activation-failed' (pre-existing gap, only surfaced once a
// snapshot-store round trip was pinned for every contract literal) and 'replay-cap-exhausted'
// (KEIKO-0722, the finding that prompted this migration). Both left a statically valid terminal
// snapshot failing with SQLITE_CONSTRAINT instead of recording the failure. Column set, column
// order, and every other CHECK clause are carried over unchanged from V10 + the V19 result columns
// -- IMPORTANT: the V19 result columns keep their own per-column CHECK (as V19 declared them)
// rather than folding into the trailing table-level CHECK. SQLite's ALTER TABLE DROP COLUMN can
// drop a column together with a CHECK declared inline on that column, but refuses to drop a column
// referenced anywhere in a table-level CHECK constraint (verified empirically: same clause, moved
// from column-level to table-level, turns a working DROP COLUMN into "no such column" on the very
// column being dropped). restoreV13SchemaFixture (legacySchemaTestFixture.ts) individually drops
// each V19 result column, so folding them into the table-level CHECK would silently break that
// fixture the next time a real on-disk database (not the in-memory migration-only tests) exercises
// this table -- keep them column-level.
const V20_SQL = `
CREATE TABLE coding_runtime_snapshots_v20 (
  run_id TEXT NOT NULL PRIMARY KEY,
  schema_version TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  requested_mode TEXT NOT NULL,
  runtime_source TEXT NOT NULL,
  model_source TEXT NOT NULL,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  terminal_at TEXT,
  recovery_acknowledged_at TEXT,
  predecessor_run_id TEXT,
  task_digest TEXT NOT NULL,
  workspace_digest TEXT NOT NULL,
  operator_digest TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  provenance_digest TEXT NOT NULL,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  patch_byte_count INTEGER NOT NULL DEFAULT 0,
  model_request_count INTEGER NOT NULL DEFAULT 0,
  recovery_handle TEXT,
  result_status TEXT
    CHECK (result_status IS NULL OR result_status IN ('cancelled','failed','signalled','succeeded')),
  exit_code INTEGER
    CHECK (exit_code IS NULL OR exit_code BETWEEN 0 AND 255),
  stdout_byte_count INTEGER
    CHECK (stdout_byte_count IS NULL OR stdout_byte_count BETWEEN 0 AND 1073741824),
  stdout_line_count INTEGER
    CHECK (stdout_line_count IS NULL OR stdout_line_count BETWEEN 0 AND 1000000),
  stdout_sha256 TEXT
    CHECK (stdout_sha256 IS NULL OR length(stdout_sha256) = 64),
  stdout_truncated INTEGER
    CHECK (stdout_truncated IS NULL OR stdout_truncated IN (0,1)),
  stderr_byte_count INTEGER
    CHECK (stderr_byte_count IS NULL OR stderr_byte_count BETWEEN 0 AND 1073741824),
  stderr_line_count INTEGER
    CHECK (stderr_line_count IS NULL OR stderr_line_count BETWEEN 0 AND 1000000),
  stderr_sha256 TEXT
    CHECK (stderr_sha256 IS NULL OR length(stderr_sha256) = 64),
  stderr_truncated INTEGER
    CHECK (stderr_truncated IS NULL OR stderr_truncated IN (0,1)),
  CHECK (
    schema_version = '1'
    AND state IN ('starting','ready','running','paused','awaiting-approval','stopping','succeeded','failed','cancelled','taken-over','recovery-required')
    AND requested_mode IN ('governed-assist','supervised-coding','autonomous-delivery')
    AND runtime_source IN ('keiko-sidecar','codex-cli-adapter','delivery-runner')
    AND model_source IN ('keiko-model-gateway','openai-api-key-through-gateway','chatgpt-codex-subscription-profile')
    AND (failure_code IS NULL OR failure_code IN ('runtime-unavailable','active-run-conflict','invalid-intent','approval-activation-failed','authority-resolution-failed','authority-expired','authority-replayed','task-drift','workspace-drift','project-drift','branch-drift','scope-drift','budget-drift','authority-budget-exceeded','source-drift','runtime-failed','revoked','recovery-required','replay-cap-exhausted'))
    AND revision >= 0
    AND tool_call_count BETWEEN 0 AND 1000000
    AND patch_byte_count BETWEEN 0 AND 1073741824
    AND model_request_count BETWEEN 0 AND 1000000
    AND length(run_id) BETWEEN 1 AND 128
    AND length(task_digest) BETWEEN 1 AND 128
    AND length(workspace_digest) BETWEEN 1 AND 128
    AND length(operator_digest) BETWEEN 1 AND 128
    AND length(authority_digest) BETWEEN 1 AND 128
    AND length(binding_digest) BETWEEN 1 AND 128
    AND length(provenance_digest) BETWEEN 1 AND 128
    AND (recovery_handle IS NULL OR length(recovery_handle) BETWEEN 1 AND 128)
  )
) STRICT;

INSERT INTO coding_runtime_snapshots_v20 (
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated
)
SELECT
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated
FROM coding_runtime_snapshots;

DROP TABLE coding_runtime_snapshots;

ALTER TABLE coding_runtime_snapshots_v20 RENAME TO coding_runtime_snapshots;

CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
  ON coding_runtime_snapshots((1))
  WHERE terminal_at IS NULL;
CREATE INDEX idx_coding_runtime_recent_active
  ON coding_runtime_snapshots(terminal_at, updated_at DESC, run_id);
CREATE INDEX idx_coding_runtime_settled_oldest
  ON coding_runtime_snapshots(terminal_at, updated_at, run_id)
  WHERE terminal_at IS NOT NULL;
`;

// V21 (issue #3385, epic #3384) — in-product, repository-scoped authorization for the GitHub issue
// reader. It replaces an environment variable (`GITHUB_CONNECTOR_AUTHORIZED`) that was read at
// process launch and therefore applied to whatever project the process happened to start in: a
// deployment could not authorize one repository without authorizing every repository the same
// process later opened.
//
// The row is deliberately content-free and carries no credential. `repository_id` is the same
// content-free identity the task workspace derives from the repository root (`deriveRepositoryId`),
// never a path, a remote URL or an owner/name pair — the UI database forbids credential-class
// columns outright (store/forbidden-fields.test.ts), and credentials keep coming from the existing
// `gh` CLI boundary. `revision` is the monotonic server-owned counter that makes a stale write
// detectable, exactly as it does for memory_autonomy_policy.
const V21_SQL = `
CREATE TABLE github_issue_reader_authorization (
  repository_id TEXT NOT NULL PRIMARY KEY,
  authorized INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  CHECK (authorized IN (0, 1) AND revision >= 0 AND length(repository_id) BETWEEN 1 AND 128)
) STRICT;
`;

// V22 (issue #3385, epic #3384) — the content-free projection of the GitHub issue a coding run was
// accepted for, on the run's own ledger row rather than in a second table: a run carries at most one
// issue binding and it is immutable for the run's life, so a separate keyed store would only add a
// join and a place for the two to disagree. Every column is nullable because generic runs have none.
//
// Exactly the seven fields of `CodingWorkbenchIssueBinding`, and nothing the issue itself says:
// `issue_repository_id` is the same derived id the task workspace uses (`deriveRepositoryId`),
// `issue_remote_digest`/`issue_id_digest`/`issue_content_revision_digest`/`issue_binding_digest`
// are sha256 hex, `issue_number` is the displayed number and `issue_default_base_ref` the
// server-resolved branch a published pull request targets. No title, body, comment, URL, remote
// URL or owner/name pair reaches SQLite (store/forbidden-fields.test.ts pins the exact column set).
// The existing `binding_digest` column is the EXECUTION binding's digest and is unrelated; the
// `issue_` prefix keeps the two apart by name. Column-level CHECKs hold the same bounds the
// contract validator enforces, so a row that bypasses the store cannot hold an out-of-range value.
const V22_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_repository_id TEXT
  CHECK (issue_repository_id IS NULL OR length(issue_repository_id) BETWEEN 1 AND 128);
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_remote_digest TEXT
  CHECK (issue_remote_digest IS NULL OR length(issue_remote_digest) = 64);
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_number INTEGER
  CHECK (issue_number IS NULL OR issue_number BETWEEN 1 AND 1000000000);
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_id_digest TEXT
  CHECK (issue_id_digest IS NULL OR length(issue_id_digest) = 64);
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_default_base_ref TEXT
  CHECK (issue_default_base_ref IS NULL OR length(issue_default_base_ref) BETWEEN 1 AND 255);
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_content_revision_digest TEXT
  CHECK (issue_content_revision_digest IS NULL OR length(issue_content_revision_digest) = 64);
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_binding_digest TEXT
  CHECK (issue_binding_digest IS NULL OR length(issue_binding_digest) = 64);
`;

const V23_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN verified_commit_result TEXT
  CHECK (verified_commit_result IS NULL OR (length(verified_commit_result) <= 8192 AND json_valid(verified_commit_result)));
`;

// Additive even for checkouts that already ran the verified-commit migration.
const V24_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN draft_delivery_record TEXT
  CHECK (draft_delivery_record IS NULL OR (length(draft_delivery_record) <= 8192 AND json_valid(draft_delivery_record)));
`;

// Retains the original successful, body-free commit proof when a later proposal replaces the
// latest result. Only the draft store writes this receipt, atomically with its bound remote intent.
const V25_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN draft_delivery_source_receipt TEXT
  CHECK (draft_delivery_source_receipt IS NULL OR (length(draft_delivery_source_receipt) <= 8192 AND json_valid(draft_delivery_source_receipt)));
`;

// Cumulative accounting is keyed to the accepted task and remote PR, not a runtime/head that
// changes on recovery. Closed bounded receipts contain counts and identities, never authority.
const V26_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN last_successful_verified_commit TEXT
  CHECK (last_successful_verified_commit IS NULL OR (length(last_successful_verified_commit) <= 8192 AND json_valid(last_successful_verified_commit)));
ALTER TABLE coding_runtime_snapshots ADD COLUMN ci_observation_revision INTEGER NOT NULL DEFAULT 0
  CHECK (ci_observation_revision BETWEEN 0 AND 1000000);
ALTER TABLE coding_runtime_snapshots ADD COLUMN ci_readiness_record TEXT
  CHECK (ci_readiness_record IS NULL OR (length(ci_readiness_record) <= 8192 AND json_valid(ci_readiness_record)));
CREATE TABLE coding_runtime_ci_repair_budgets (
  task_digest TEXT NOT NULL CHECK (length(task_digest) = 64),
  remote_digest TEXT NOT NULL CHECK (length(remote_digest) = 64),
  pr_number INTEGER NOT NULL CHECK (pr_number BETWEEN 1 AND 1000000000),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  record_json TEXT NOT NULL CHECK (length(record_json) <= 65536 AND json_valid(record_json)),
  PRIMARY KEY (task_digest, remote_digest, pr_number)
) STRICT;
`;

// Original V27 is immutable. V32 upgrades its blob to the bounded, content-free projection.
const V27_SQL = `
CREATE TABLE git_journey_outcomes (
  remote_digest TEXT NOT NULL CHECK (length(remote_digest) = 64),
  pr_number INTEGER NOT NULL CHECK (pr_number BETWEEN 1 AND 1000000000),
  run_id TEXT NOT NULL CHECK (length(run_id) BETWEEN 1 AND 128),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  state TEXT NOT NULL CHECK (length(state) BETWEEN 1 AND 64),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
  observed_at TEXT NOT NULL,
  outcome_json TEXT NOT NULL CHECK (length(outcome_json) <= 8192 AND json_valid(outcome_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (remote_digest, pr_number)
) STRICT;
`;

// V28 (issue #3400, epic #3384, contract correction 3) — widens the `relationships` table-level
// CHECK to admit the new `git-change` object kind (source AND target), and adds the git-change
// Chat scope column. This is the first migration to widen the V5 CHECK, so it follows the v20
// table-rebuild precedent for a table-level CHECK SQLite cannot ALTER — but `relationships` has a
// child with a live foreign key (`relationship_lifecycle_history.relationship_id REFERENCES
// relationships(id) ON DELETE CASCADE`), which V20's rebuild target (coding_runtime_snapshots)
// does not. Migrations run inside one transaction (runMigrations, "BEGIN"), so
// `PRAGMA foreign_keys` cannot be toggled here (SQLite silently no-ops a pragma write mid-
// transaction) and stays ON throughout. A plain `DROP TABLE relationships` under FK enforcement
// therefore cascades and deletes every `relationship_lifecycle_history` row (ADR-0031, verified
// empirically against node:sqlite before this migration was written). The sequence below avoids
// that by construction:
//   1. RENAME relationships -> relationships_v27. SQLite's ALTER TABLE RENAME rewrites the
//      REFERENCES clause TEXT of every other table's schema that names the renamed table, so
//      relationship_lifecycle_history's foreign key now reads "REFERENCES relationships_v27(id)".
//   2. CREATE the new `relationships` table (already under its final name) with the widened CHECK,
//      copy every row across, and recreate its indexes. No table currently has a foreign key
//      naming "relationships", so this step is inert for constraints.
//   3. Rebuild relationship_lifecycle_history under a fresh `REFERENCES relationships(id)` clause
//      (a straight copy — its own CHECK and columns are unchanged) so its foreign key re-points at
//      the LIVE table by name, then swap it in.
//   4. Only now is `relationships_v27` unreferenced by any foreign key, so DROP TABLE is safe: no
//      history row is cascaded away. `relationship_audit_entries.relationship_id` carries no
//      REFERENCES clause (schema.ts V5), so it needs no rebuild.
// restoreV13SchemaFixture and the forbidden-fields pin are updated in the same commit (epic
// correction 2, seam (a)).
const V28_SQL = `
ALTER TABLE relationships RENAME TO relationships_v27;

-- Index names are unique DATABASE-WIDE, not per-table. The rename above carries every index
-- bound to "relationships" over to "relationships_v27" under its ORIGINAL name (index names never
-- gain the parent table's new name), so each must be dropped before a same-named index can be
-- created on the new "relationships" table below.
DROP INDEX idx_relationships_source;
DROP INDEX idx_relationships_target;
DROP INDEX idx_relationships_type;
DROP INDEX idx_relationships_lifecycle;
DROP INDEX uniq_relationships_produces_evidence_source;
DROP INDEX uniq_relationships_starts_workflow_target;

CREATE TABLE relationships (
  id                  TEXT NOT NULL PRIMARY KEY,
  schema_version      TEXT NOT NULL,
  workspace_scope_id  TEXT NOT NULL,
  scope_kind          TEXT NOT NULL,
  scope_coordinate    TEXT NOT NULL,
  type                TEXT NOT NULL,
  source_kind         TEXT NOT NULL,
  source_id           TEXT NOT NULL,
  target_kind         TEXT NOT NULL,
  target_id           TEXT NOT NULL,
  lifecycle           TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  etag                TEXT NOT NULL,
  confidence          REAL,
  summary             TEXT,
  CHECK (
    schema_version IN ('1')
    AND type IN (
      'reads-context','proposes-patch','uses-tool','starts-workflow',
      'produces-evidence','references-document','depends-on'
    )
    AND lifecycle IN (
      'draft','active','archived','superseded','revoked','blocked','stale'
    )
    AND scope_kind IN ('user','workspace','project','workflow','global')
    AND source_kind IN (
      'memory','capsule','capsule-set','workflow-run','evidence-run',
      'workspace-path','chat','tool','patch-proposal',
      'agent','connector','data-source','skill','mcp-tool','git-change'
    )
    AND target_kind IN (
      'memory','capsule','capsule-set','workflow-run','evidence-run',
      'workspace-path','chat','tool','patch-proposal',
      'agent','connector','data-source','skill','mcp-tool','git-change'
    )
    AND created_at >= 0
    AND updated_at >= created_at
    AND (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0))
    AND (summary IS NULL OR length(summary) <= 240)
  )
) STRICT;

INSERT INTO relationships (
  id, schema_version, workspace_scope_id, scope_kind, scope_coordinate, type,
  source_kind, source_id, target_kind, target_id, lifecycle, created_at, updated_at,
  etag, confidence, summary
)
SELECT
  id, schema_version, workspace_scope_id, scope_kind, scope_coordinate, type,
  source_kind, source_id, target_kind, target_id, lifecycle, created_at, updated_at,
  etag, confidence, summary
FROM relationships_v27;

CREATE INDEX idx_relationships_source
  ON relationships(workspace_scope_id, source_kind, source_id);
CREATE INDEX idx_relationships_target
  ON relationships(workspace_scope_id, target_kind, target_id);
CREATE INDEX idx_relationships_type
  ON relationships(workspace_scope_id, type, lifecycle);
CREATE INDEX idx_relationships_lifecycle
  ON relationships(workspace_scope_id, lifecycle, updated_at);

CREATE UNIQUE INDEX uniq_relationships_produces_evidence_source
  ON relationships(workspace_scope_id, source_kind, source_id)
  WHERE type = 'produces-evidence' AND lifecycle IN ('draft','active','archived');

CREATE UNIQUE INDEX uniq_relationships_starts_workflow_target
  ON relationships(workspace_scope_id, target_kind, target_id)
  WHERE type = 'starts-workflow' AND lifecycle IN ('draft','active','archived');

CREATE TABLE relationship_lifecycle_history_v28 (
  id              TEXT NOT NULL PRIMARY KEY,
  relationship_id TEXT NOT NULL REFERENCES relationships(id) ON DELETE CASCADE,
  from_state      TEXT NOT NULL,
  to_state        TEXT NOT NULL,
  occurred_at     INTEGER NOT NULL,
  summary         TEXT,
  CHECK (
    from_state IN ('draft','active','archived','superseded','revoked','blocked','stale')
    AND to_state IN ('draft','active','archived','superseded','revoked','blocked','stale')
    AND occurred_at >= 0
    AND (summary IS NULL OR length(summary) <= 240)
  )
) STRICT;

INSERT INTO relationship_lifecycle_history_v28 (
  id, relationship_id, from_state, to_state, occurred_at, summary
)
SELECT id, relationship_id, from_state, to_state, occurred_at, summary
FROM relationship_lifecycle_history;

DROP TABLE relationship_lifecycle_history;

ALTER TABLE relationship_lifecycle_history_v28 RENAME TO relationship_lifecycle_history;

CREATE INDEX idx_relationship_lifecycle_relationship
  ON relationship_lifecycle_history(relationship_id, occurred_at);

DROP TABLE relationships_v27;

ALTER TABLE chats ADD COLUMN git_change_scope_json TEXT
  CHECK (git_change_scope_json IS NULL OR (length(git_change_scope_json) <= 32768 AND json_valid(git_change_scope_json)));
`;

// #3401: the durable, deduplicated automatic-description job record, keyed by run so a restart or a
// repeated terminal-success signal for the same stable head never dispatches a second generation
// attempt (AC "no duplicate model work"). `revision` is the CAS guard every write bumps by exactly
// one; a write whose expected revision has moved underneath it is rejected by the caller before it
// ever reaches this table (codingRuntimeDescriptionJobStore.ts). `phase = 'dispatched'` marks an
// in-flight attempt with no `status_json` yet; a row still `dispatched` after a process restart is
// reconciled to a closed `blocked` status by the same store, never silently resumed or lost. A new
// head for the same run REPLACES this row (supersedes the prior attempt) rather than appending a
// second one — the run's description status is always exactly one durable fact, matching how
// `draft_delivery_record` and `ci_readiness_record` are each one fact per run. Content-free: no
// title, body, diff, prompt or provider payload — see `WorkbenchDescriptionStatus`.
const V29_SQL = `
CREATE TABLE coding_runtime_description_jobs (
  run_id TEXT NOT NULL CHECK (length(run_id) BETWEEN 1 AND 128),
  remote_digest TEXT NOT NULL CHECK (length(remote_digest) = 64),
  base_sha TEXT NOT NULL CHECK (length(base_sha) IN (40, 64)),
  head_sha TEXT NOT NULL CHECK (length(head_sha) IN (40, 64)),
  generation_version INTEGER NOT NULL CHECK (generation_version >= 1),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  phase TEXT NOT NULL CHECK (phase IN ('dispatched', 'settled')),
  status_json TEXT CHECK (status_json IS NULL OR (length(status_json) <= 4096 AND json_valid(status_json))),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id),
  CHECK ((phase = 'dispatched') = (status_json IS NULL))
) STRICT;
`;

// V30 (owner audit finding b2-2, PR #3394) — widens the `coding_runtime_snapshots.failure_code`
// table-level CHECK to admit two literals `CODING_WORKBENCH_RUNTIME_FAILURE_CODES` already declares
// but the V20 constraint (frozen at 19 members) rejects: `issue-context-unavailable` (#3390, added
// after V20 shipped) and `question-answer-rejected` (a rejected free-text answer to a non-custom
// question, distinct from the authority code `authority-resolution-failed`). Exactly the V20
// precedent: SQLite cannot ALTER a table-level CHECK, so the table is rebuilt. No column is added or
// removed and no other CHECK clause changes, so — like V20 — this migration needs no
// `legacySchemaTestFixture.ts` rollback fragment (see that file's header comment) and no
// `coding_runtime_ci_repair_budgets`/`git_journey_outcomes`/`coding_runtime_description_jobs`
// sibling table is touched. `coding_runtime_snapshots` has no live foreign-key child (unlike
// `relationships` in V28), so the direct create/copy/drop/rename sequence V20 used is safe here too.
const V30_SQL = `
CREATE TABLE coding_runtime_snapshots_v30 (
  run_id TEXT NOT NULL PRIMARY KEY,
  schema_version TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  requested_mode TEXT NOT NULL,
  runtime_source TEXT NOT NULL,
  model_source TEXT NOT NULL,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  terminal_at TEXT,
  recovery_acknowledged_at TEXT,
  predecessor_run_id TEXT,
  task_digest TEXT NOT NULL,
  workspace_digest TEXT NOT NULL,
  operator_digest TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  provenance_digest TEXT NOT NULL,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  patch_byte_count INTEGER NOT NULL DEFAULT 0,
  model_request_count INTEGER NOT NULL DEFAULT 0,
  recovery_handle TEXT,
  result_status TEXT
    CHECK (result_status IS NULL OR result_status IN ('cancelled','failed','signalled','succeeded')),
  exit_code INTEGER
    CHECK (exit_code IS NULL OR exit_code BETWEEN 0 AND 255),
  stdout_byte_count INTEGER
    CHECK (stdout_byte_count IS NULL OR stdout_byte_count BETWEEN 0 AND 1073741824),
  stdout_line_count INTEGER
    CHECK (stdout_line_count IS NULL OR stdout_line_count BETWEEN 0 AND 1000000),
  stdout_sha256 TEXT
    CHECK (stdout_sha256 IS NULL OR length(stdout_sha256) = 64),
  stdout_truncated INTEGER
    CHECK (stdout_truncated IS NULL OR stdout_truncated IN (0,1)),
  stderr_byte_count INTEGER
    CHECK (stderr_byte_count IS NULL OR stderr_byte_count BETWEEN 0 AND 1073741824),
  stderr_line_count INTEGER
    CHECK (stderr_line_count IS NULL OR stderr_line_count BETWEEN 0 AND 1000000),
  stderr_sha256 TEXT
    CHECK (stderr_sha256 IS NULL OR length(stderr_sha256) = 64),
  stderr_truncated INTEGER
    CHECK (stderr_truncated IS NULL OR stderr_truncated IN (0,1)),
  issue_repository_id TEXT
    CHECK (issue_repository_id IS NULL OR length(issue_repository_id) BETWEEN 1 AND 128),
  issue_remote_digest TEXT
    CHECK (issue_remote_digest IS NULL OR length(issue_remote_digest) = 64),
  issue_number INTEGER
    CHECK (issue_number IS NULL OR issue_number BETWEEN 1 AND 1000000000),
  issue_id_digest TEXT
    CHECK (issue_id_digest IS NULL OR length(issue_id_digest) = 64),
  issue_default_base_ref TEXT
    CHECK (issue_default_base_ref IS NULL OR length(issue_default_base_ref) BETWEEN 1 AND 255),
  issue_content_revision_digest TEXT
    CHECK (issue_content_revision_digest IS NULL OR length(issue_content_revision_digest) = 64),
  issue_binding_digest TEXT
    CHECK (issue_binding_digest IS NULL OR length(issue_binding_digest) = 64),
  verified_commit_result TEXT
    CHECK (verified_commit_result IS NULL OR (length(verified_commit_result) <= 8192 AND json_valid(verified_commit_result))),
  draft_delivery_record TEXT
    CHECK (draft_delivery_record IS NULL OR (length(draft_delivery_record) <= 8192 AND json_valid(draft_delivery_record))),
  draft_delivery_source_receipt TEXT
    CHECK (draft_delivery_source_receipt IS NULL OR (length(draft_delivery_source_receipt) <= 8192 AND json_valid(draft_delivery_source_receipt))),
  last_successful_verified_commit TEXT
    CHECK (last_successful_verified_commit IS NULL OR (length(last_successful_verified_commit) <= 8192 AND json_valid(last_successful_verified_commit))),
  ci_observation_revision INTEGER NOT NULL DEFAULT 0
    CHECK (ci_observation_revision BETWEEN 0 AND 1000000),
  ci_readiness_record TEXT
    CHECK (ci_readiness_record IS NULL OR (length(ci_readiness_record) <= 8192 AND json_valid(ci_readiness_record))),
  CHECK (
    schema_version = '1'
    AND state IN ('starting','ready','running','paused','awaiting-approval','stopping','succeeded','failed','cancelled','taken-over','recovery-required')
    AND requested_mode IN ('governed-assist','supervised-coding','autonomous-delivery')
    AND runtime_source IN ('keiko-sidecar','codex-cli-adapter','delivery-runner')
    AND model_source IN ('keiko-model-gateway','openai-api-key-through-gateway','chatgpt-codex-subscription-profile')
    AND (failure_code IS NULL OR failure_code IN ('runtime-unavailable','active-run-conflict','invalid-intent','approval-activation-failed','authority-resolution-failed','authority-expired','authority-replayed','task-drift','workspace-drift','project-drift','branch-drift','scope-drift','budget-drift','authority-budget-exceeded','source-drift','runtime-failed','revoked','recovery-required','replay-cap-exhausted','issue-context-unavailable','question-answer-rejected'))
    AND revision >= 0
    AND tool_call_count BETWEEN 0 AND 1000000
    AND patch_byte_count BETWEEN 0 AND 1073741824
    AND model_request_count BETWEEN 0 AND 1000000
    AND length(run_id) BETWEEN 1 AND 128
    AND length(task_digest) BETWEEN 1 AND 128
    AND length(workspace_digest) BETWEEN 1 AND 128
    AND length(operator_digest) BETWEEN 1 AND 128
    AND length(authority_digest) BETWEEN 1 AND 128
    AND length(binding_digest) BETWEEN 1 AND 128
    AND length(provenance_digest) BETWEEN 1 AND 128
    AND (recovery_handle IS NULL OR length(recovery_handle) BETWEEN 1 AND 128)
  )
) STRICT;

INSERT INTO coding_runtime_snapshots_v30 (
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record
)
SELECT
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record
FROM coding_runtime_snapshots;

DROP TABLE coding_runtime_snapshots;

ALTER TABLE coding_runtime_snapshots_v30 RENAME TO coding_runtime_snapshots;

CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
  ON coding_runtime_snapshots((1))
  WHERE terminal_at IS NULL;
CREATE INDEX idx_coding_runtime_recent_active
  ON coding_runtime_snapshots(terminal_at, updated_at DESC, run_id);
CREATE INDEX idx_coding_runtime_settled_oldest
  ON coding_runtime_snapshots(terminal_at, updated_at, run_id)
  WHERE terminal_at IS NOT NULL;
`;

// V31 (#3401): bind durable generation to the accepted task, authority and optional delivery.
// Existing rendered results lack that proof and become stale, so an upgrade cannot bless them.
const V31_SQL = `
ALTER TABLE coding_runtime_description_jobs ADD COLUMN generation_binding TEXT
  CHECK (generation_binding IS NULL OR (length(generation_binding) <= 512 AND json_valid(generation_binding)));
UPDATE coding_runtime_description_jobs
  SET status_json = json_set(status_json, '$.state', 'stale', '$.reason', 'stale-snapshot')
  WHERE status_json IS NOT NULL AND json_extract(status_json, '$.state') IN ('current', 'partial', 'fallback');
`;

// V33: admits `delivery-not-evidenced`, the terminal failure code an issue-bound run settles with
// when it reports success while holding neither a verified-commit receipt nor a draft delivery
// record (codingRuntimeOrchestrator's `deliveryTruthfulOutcome`). Without this the contract admits
// the literal, the orchestrator writes it, and the V30 CHECK — frozen at 21 members — refuses the
// terminal row, so a run that already failed to deliver would also fail to record WHY. The
// co-located `codingRuntimeSnapshotStore` round-trip over
// `CODING_WORKBENCH_RUNTIME_FAILURE_CODES` is the pin that catches exactly this drift; it was red
// on the added literal before this migration and green after.
//
// Mechanically identical to V30 (and V20 before it): SQLite cannot ALTER a table-level CHECK, so
// the table is rebuilt. No column is added or removed and no other CHECK clause changes, so this
// needs no `legacySchemaTestFixture.ts` rollback fragment, and no sibling table is touched.
// `coding_runtime_snapshots` still has no foreign-key child, so the create/copy/drop/rename
// sequence is safe under `PRAGMA foreign_keys = ON`.
const V33_SQL = `
CREATE TABLE coding_runtime_snapshots_v33 (
  run_id TEXT NOT NULL PRIMARY KEY,
  schema_version TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  requested_mode TEXT NOT NULL,
  runtime_source TEXT NOT NULL,
  model_source TEXT NOT NULL,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  terminal_at TEXT,
  recovery_acknowledged_at TEXT,
  predecessor_run_id TEXT,
  task_digest TEXT NOT NULL,
  workspace_digest TEXT NOT NULL,
  operator_digest TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  provenance_digest TEXT NOT NULL,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  patch_byte_count INTEGER NOT NULL DEFAULT 0,
  model_request_count INTEGER NOT NULL DEFAULT 0,
  recovery_handle TEXT,
  result_status TEXT
    CHECK (result_status IS NULL OR result_status IN ('cancelled','failed','signalled','succeeded')),
  exit_code INTEGER
    CHECK (exit_code IS NULL OR exit_code BETWEEN 0 AND 255),
  stdout_byte_count INTEGER
    CHECK (stdout_byte_count IS NULL OR stdout_byte_count BETWEEN 0 AND 1073741824),
  stdout_line_count INTEGER
    CHECK (stdout_line_count IS NULL OR stdout_line_count BETWEEN 0 AND 1000000),
  stdout_sha256 TEXT
    CHECK (stdout_sha256 IS NULL OR length(stdout_sha256) = 64),
  stdout_truncated INTEGER
    CHECK (stdout_truncated IS NULL OR stdout_truncated IN (0,1)),
  stderr_byte_count INTEGER
    CHECK (stderr_byte_count IS NULL OR stderr_byte_count BETWEEN 0 AND 1073741824),
  stderr_line_count INTEGER
    CHECK (stderr_line_count IS NULL OR stderr_line_count BETWEEN 0 AND 1000000),
  stderr_sha256 TEXT
    CHECK (stderr_sha256 IS NULL OR length(stderr_sha256) = 64),
  stderr_truncated INTEGER
    CHECK (stderr_truncated IS NULL OR stderr_truncated IN (0,1)),
  issue_repository_id TEXT
    CHECK (issue_repository_id IS NULL OR length(issue_repository_id) BETWEEN 1 AND 128),
  issue_remote_digest TEXT
    CHECK (issue_remote_digest IS NULL OR length(issue_remote_digest) = 64),
  issue_number INTEGER
    CHECK (issue_number IS NULL OR issue_number BETWEEN 1 AND 1000000000),
  issue_id_digest TEXT
    CHECK (issue_id_digest IS NULL OR length(issue_id_digest) = 64),
  issue_default_base_ref TEXT
    CHECK (issue_default_base_ref IS NULL OR length(issue_default_base_ref) BETWEEN 1 AND 255),
  issue_content_revision_digest TEXT
    CHECK (issue_content_revision_digest IS NULL OR length(issue_content_revision_digest) = 64),
  issue_binding_digest TEXT
    CHECK (issue_binding_digest IS NULL OR length(issue_binding_digest) = 64),
  verified_commit_result TEXT
    CHECK (verified_commit_result IS NULL OR (length(verified_commit_result) <= 8192 AND json_valid(verified_commit_result))),
  draft_delivery_record TEXT
    CHECK (draft_delivery_record IS NULL OR (length(draft_delivery_record) <= 8192 AND json_valid(draft_delivery_record))),
  draft_delivery_source_receipt TEXT
    CHECK (draft_delivery_source_receipt IS NULL OR (length(draft_delivery_source_receipt) <= 8192 AND json_valid(draft_delivery_source_receipt))),
  last_successful_verified_commit TEXT
    CHECK (last_successful_verified_commit IS NULL OR (length(last_successful_verified_commit) <= 8192 AND json_valid(last_successful_verified_commit))),
  ci_observation_revision INTEGER NOT NULL DEFAULT 0
    CHECK (ci_observation_revision BETWEEN 0 AND 1000000),
  ci_readiness_record TEXT
    CHECK (ci_readiness_record IS NULL OR (length(ci_readiness_record) <= 8192 AND json_valid(ci_readiness_record))),
  CHECK (
    schema_version = '1'
    AND state IN ('starting','ready','running','paused','awaiting-approval','stopping','succeeded','failed','cancelled','taken-over','recovery-required')
    AND requested_mode IN ('governed-assist','supervised-coding','autonomous-delivery')
    AND runtime_source IN ('keiko-sidecar','codex-cli-adapter','delivery-runner')
    AND model_source IN ('keiko-model-gateway','openai-api-key-through-gateway','chatgpt-codex-subscription-profile')
    AND (failure_code IS NULL OR failure_code IN ('runtime-unavailable','active-run-conflict','invalid-intent','approval-activation-failed','authority-resolution-failed','authority-expired','authority-replayed','task-drift','workspace-drift','project-drift','branch-drift','scope-drift','budget-drift','authority-budget-exceeded','source-drift','runtime-failed','revoked','recovery-required','replay-cap-exhausted','issue-context-unavailable','question-answer-rejected','delivery-not-evidenced'))
    AND revision >= 0
    AND tool_call_count BETWEEN 0 AND 1000000
    AND patch_byte_count BETWEEN 0 AND 1073741824
    AND model_request_count BETWEEN 0 AND 1000000
    AND length(run_id) BETWEEN 1 AND 128
    AND length(task_digest) BETWEEN 1 AND 128
    AND length(workspace_digest) BETWEEN 1 AND 128
    AND length(operator_digest) BETWEEN 1 AND 128
    AND length(authority_digest) BETWEEN 1 AND 128
    AND length(binding_digest) BETWEEN 1 AND 128
    AND length(provenance_digest) BETWEEN 1 AND 128
    AND (recovery_handle IS NULL OR length(recovery_handle) BETWEEN 1 AND 128)
  )
) STRICT;

INSERT INTO coding_runtime_snapshots_v33 (
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record
)
SELECT
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record
FROM coding_runtime_snapshots;

DROP TABLE coding_runtime_snapshots;

ALTER TABLE coding_runtime_snapshots_v33 RENAME TO coding_runtime_snapshots;

CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
  ON coding_runtime_snapshots((1))
  WHERE terminal_at IS NULL;
CREATE INDEX idx_coding_runtime_recent_active
  ON coding_runtime_snapshots(terminal_at, updated_at DESC, run_id);
CREATE INDEX idx_coding_runtime_settled_oldest
  ON coding_runtime_snapshots(terminal_at, updated_at, run_id)
  WHERE terminal_at IS NOT NULL;
`;

// V34: `coding_runtime_snapshots.pause_reason` — why a paused run is paused, when a governed tool
// asked for a decision only a local human can make (ADR-0137 D3). Durable because a BFF restart
// must not leave the operator looking at a paused run with nothing saying what it waits for. A
// plain ADD COLUMN: no table-level CHECK changes, so unlike V20/V30/V33 no rebuild is needed. NULL
// on every existing row is the correct reading of history — every pause recorded before this column
// existed was operator-initiated, which is exactly what NULL means.
const V34_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN pause_reason TEXT
  CHECK (pause_reason IS NULL OR pause_reason IN ('workspace-script-trust'));
UPDATE coding_runtime_snapshots SET pause_reason = NULL WHERE state <> 'paused';
`;

// Coding History reuses chats/messages and adds only workspace, run and capture identities.
const V35_SQL = `
CREATE TABLE coding_history_tasks (
  chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  operator_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed'))
) STRICT;
CREATE INDEX idx_coding_history_operator ON coding_history_tasks(operator_digest);
CREATE TABLE coding_history_runs (
  run_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES coding_history_tasks(chat_id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_coding_history_runs_chat ON coding_history_runs(chat_id, sequence DESC);
CREATE TABLE coding_history_message_bindings (
  run_id TEXT NOT NULL REFERENCES coding_history_runs(run_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  PRIMARY KEY (run_id, source_id)
) STRICT;
`;

// The same content-free identity columns can bind context without requiring delivery receipts.
const V36_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN issue_purpose TEXT NOT NULL DEFAULT 'delivery'
  CHECK (issue_purpose IN ('context', 'delivery'));
`;

// V37 (#3565 Observation 17): admits `model-unavailable` and `workspace-unqualified`, the codes a
// refused run start answers with instead of the generic `authority-resolution-failed`. A refused
// start never persists a snapshot, but the contract admits the literals and the co-located
// `codingRuntimeSnapshotStore` round-trip over `CODING_WORKBENCH_RUNTIME_FAILURE_CODES` pins that
// the CHECK admits every one of them; it was red on the two added literals before this migration.
//
// Mechanically identical to V33: SQLite cannot ALTER a table-level CHECK, so the table is rebuilt
// with its current shape — the V33 columns plus V34 `pause_reason` and V36 `issue_purpose`, whose
// own CHECKs are carried over unchanged. No column is added or removed, so this needs no
// `legacySchemaTestFixture.ts` rollback fragment, and no sibling table is touched.
const V37_SQL = `
CREATE TABLE coding_runtime_snapshots_v37 (
  run_id TEXT NOT NULL PRIMARY KEY,
  schema_version TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  requested_mode TEXT NOT NULL,
  runtime_source TEXT NOT NULL,
  model_source TEXT NOT NULL,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  terminal_at TEXT,
  recovery_acknowledged_at TEXT,
  predecessor_run_id TEXT,
  task_digest TEXT NOT NULL,
  workspace_digest TEXT NOT NULL,
  operator_digest TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  provenance_digest TEXT NOT NULL,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  patch_byte_count INTEGER NOT NULL DEFAULT 0,
  model_request_count INTEGER NOT NULL DEFAULT 0,
  recovery_handle TEXT,
  result_status TEXT
    CHECK (result_status IS NULL OR result_status IN ('cancelled','failed','signalled','succeeded')),
  exit_code INTEGER
    CHECK (exit_code IS NULL OR exit_code BETWEEN 0 AND 255),
  stdout_byte_count INTEGER
    CHECK (stdout_byte_count IS NULL OR stdout_byte_count BETWEEN 0 AND 1073741824),
  stdout_line_count INTEGER
    CHECK (stdout_line_count IS NULL OR stdout_line_count BETWEEN 0 AND 1000000),
  stdout_sha256 TEXT
    CHECK (stdout_sha256 IS NULL OR length(stdout_sha256) = 64),
  stdout_truncated INTEGER
    CHECK (stdout_truncated IS NULL OR stdout_truncated IN (0,1)),
  stderr_byte_count INTEGER
    CHECK (stderr_byte_count IS NULL OR stderr_byte_count BETWEEN 0 AND 1073741824),
  stderr_line_count INTEGER
    CHECK (stderr_line_count IS NULL OR stderr_line_count BETWEEN 0 AND 1000000),
  stderr_sha256 TEXT
    CHECK (stderr_sha256 IS NULL OR length(stderr_sha256) = 64),
  stderr_truncated INTEGER
    CHECK (stderr_truncated IS NULL OR stderr_truncated IN (0,1)),
  issue_repository_id TEXT
    CHECK (issue_repository_id IS NULL OR length(issue_repository_id) BETWEEN 1 AND 128),
  issue_remote_digest TEXT
    CHECK (issue_remote_digest IS NULL OR length(issue_remote_digest) = 64),
  issue_number INTEGER
    CHECK (issue_number IS NULL OR issue_number BETWEEN 1 AND 1000000000),
  issue_id_digest TEXT
    CHECK (issue_id_digest IS NULL OR length(issue_id_digest) = 64),
  issue_default_base_ref TEXT
    CHECK (issue_default_base_ref IS NULL OR length(issue_default_base_ref) BETWEEN 1 AND 255),
  issue_content_revision_digest TEXT
    CHECK (issue_content_revision_digest IS NULL OR length(issue_content_revision_digest) = 64),
  issue_binding_digest TEXT
    CHECK (issue_binding_digest IS NULL OR length(issue_binding_digest) = 64),
  verified_commit_result TEXT
    CHECK (verified_commit_result IS NULL OR (length(verified_commit_result) <= 8192 AND json_valid(verified_commit_result))),
  draft_delivery_record TEXT
    CHECK (draft_delivery_record IS NULL OR (length(draft_delivery_record) <= 8192 AND json_valid(draft_delivery_record))),
  draft_delivery_source_receipt TEXT
    CHECK (draft_delivery_source_receipt IS NULL OR (length(draft_delivery_source_receipt) <= 8192 AND json_valid(draft_delivery_source_receipt))),
  last_successful_verified_commit TEXT
    CHECK (last_successful_verified_commit IS NULL OR (length(last_successful_verified_commit) <= 8192 AND json_valid(last_successful_verified_commit))),
  ci_observation_revision INTEGER NOT NULL DEFAULT 0
    CHECK (ci_observation_revision BETWEEN 0 AND 1000000),
  ci_readiness_record TEXT
    CHECK (ci_readiness_record IS NULL OR (length(ci_readiness_record) <= 8192 AND json_valid(ci_readiness_record))),
  pause_reason TEXT
    CHECK (pause_reason IS NULL OR pause_reason IN ('workspace-script-trust')),
  issue_purpose TEXT NOT NULL DEFAULT 'delivery'
    CHECK (issue_purpose IN ('context', 'delivery')),
  CHECK (
    schema_version = '1'
    AND state IN ('starting','ready','running','paused','awaiting-approval','stopping','succeeded','failed','cancelled','taken-over','recovery-required')
    AND requested_mode IN ('governed-assist','supervised-coding','autonomous-delivery')
    AND runtime_source IN ('keiko-sidecar','codex-cli-adapter','delivery-runner')
    AND model_source IN ('keiko-model-gateway','openai-api-key-through-gateway','chatgpt-codex-subscription-profile')
    AND (failure_code IS NULL OR failure_code IN ('runtime-unavailable','active-run-conflict','invalid-intent','approval-activation-failed','authority-resolution-failed','authority-expired','authority-replayed','task-drift','workspace-drift','project-drift','branch-drift','scope-drift','budget-drift','authority-budget-exceeded','source-drift','runtime-failed','revoked','recovery-required','replay-cap-exhausted','issue-context-unavailable','question-answer-rejected','delivery-not-evidenced','model-unavailable','workspace-unqualified'))
    AND revision >= 0
    AND tool_call_count BETWEEN 0 AND 1000000
    AND patch_byte_count BETWEEN 0 AND 1073741824
    AND model_request_count BETWEEN 0 AND 1000000
    AND length(run_id) BETWEEN 1 AND 128
    AND length(task_digest) BETWEEN 1 AND 128
    AND length(workspace_digest) BETWEEN 1 AND 128
    AND length(operator_digest) BETWEEN 1 AND 128
    AND length(authority_digest) BETWEEN 1 AND 128
    AND length(binding_digest) BETWEEN 1 AND 128
    AND length(provenance_digest) BETWEEN 1 AND 128
    AND (recovery_handle IS NULL OR length(recovery_handle) BETWEEN 1 AND 128)
  )
) STRICT;

INSERT INTO coding_runtime_snapshots_v37 (
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record,
  pause_reason, issue_purpose
)
SELECT
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record,
  pause_reason, issue_purpose
FROM coding_runtime_snapshots;

DROP TABLE coding_runtime_snapshots;

ALTER TABLE coding_runtime_snapshots_v37 RENAME TO coding_runtime_snapshots;

CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
  ON coding_runtime_snapshots((1))
  WHERE terminal_at IS NULL;
CREATE INDEX idx_coding_runtime_recent_active
  ON coding_runtime_snapshots(terminal_at, updated_at DESC, run_id);
CREATE INDEX idx_coding_runtime_settled_oldest
  ON coding_runtime_snapshots(terminal_at, updated_at, run_id)
  WHERE terminal_at IS NOT NULL;
`;

// The active pointer can also reference the selected local checkout. Existing rows remain managed.
const V38_SQL = `
ALTER TABLE task_workspace_instances ADD COLUMN execution_location TEXT NOT NULL DEFAULT 'worktree'
  CHECK (execution_location IN ('local', 'worktree'));
`;

// Checkpoints survive append-only turns but are invalidated by edits, completion-state changes,
// regeneration, or deletion. A new user turn is an INSERT and does not invalidate a saved prefix.
const V39_SQL = `
ALTER TABLE chats ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0;
CREATE TRIGGER chat_history_revision_update AFTER UPDATE ON chat_messages
WHEN OLD.content IS NOT NEW.content OR OLD.role IS NOT NEW.role
  OR OLD.timestamp IS NOT NEW.timestamp
  OR (OLD.client_turn_id IS NOT NEW.client_turn_id AND NOT (
    OLD.role = 'assistant' AND OLD.client_turn_id IS NULL AND NEW.client_turn_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM chat_messages AS owner
      WHERE owner.chat_id = NEW.chat_id AND owner.client_turn_id = NEW.client_turn_id
        AND owner.role = 'user' AND owner.client_turn_state = 'pending')
  ))
  OR (OLD.client_turn_state IS NOT NEW.client_turn_state AND OLD.client_turn_state IS NOT 'pending')
BEGIN
  UPDATE chats SET history_revision = history_revision + 1 WHERE id = OLD.chat_id;
END;
CREATE TRIGGER chat_history_revision_backdated_insert AFTER INSERT ON chat_messages
WHEN EXISTS (SELECT 1 FROM chat_messages WHERE chat_id = NEW.chat_id AND timestamp > NEW.timestamp)
BEGIN
  UPDATE chats SET history_revision = history_revision + 1 WHERE id = NEW.chat_id;
END;
CREATE TRIGGER chat_history_revision_delete AFTER DELETE ON chat_messages BEGIN
  UPDATE chats SET history_revision = history_revision + 1 WHERE id = OLD.chat_id;
END;
`;

// V40 (F9 and F5, #3873 live Gemma qualification): admits the causes a failed run now settles with
// instead of the `runtime-failed` the Workbench renders as an internal error, or of a loop an operator
// had to stop. F9: `prompt-allowance-exhausted`, `envelope-duration-exhausted`,
// `output-exhausted-repeated`, `provider-unavailable` and `model-turn-failed` — its prompt allowance
// refused its last model call, its Authority Envelope ran out of time, its model exhausted the
// output budget again after a repair, the provider could not be reached, or its last model call
// failed for a cause the failed turn names. F5: `edits-blocked` and `edit-retries-exhausted` — its
// governed edits were refused again and again with the same closed reason. Each change first added
// a V40 rebuild of its own; they are folded into this one migration so no installation can reach a
// V40 that admits only half of the codes. The `codingRuntimeSnapshotStore` round-trip over
// `CODING_WORKBENCH_RUNTIME_FAILURE_CODES` was red on the seven literals before this migration.
//
// Mechanically identical to V37: SQLite cannot ALTER a table-level CHECK, so the table is rebuilt
// with its current shape and every column CHECK carried over unchanged. No column is added or
// removed, so this needs no `legacySchemaTestFixture.ts` rollback fragment, and no sibling table is
// touched.
const V40_SQL = `
CREATE TABLE coding_runtime_snapshots_v40 (
  run_id TEXT NOT NULL PRIMARY KEY,
  schema_version TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  requested_mode TEXT NOT NULL,
  runtime_source TEXT NOT NULL,
  model_source TEXT NOT NULL,
  failure_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  terminal_at TEXT,
  recovery_acknowledged_at TEXT,
  predecessor_run_id TEXT,
  task_digest TEXT NOT NULL,
  workspace_digest TEXT NOT NULL,
  operator_digest TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  provenance_digest TEXT NOT NULL,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  patch_byte_count INTEGER NOT NULL DEFAULT 0,
  model_request_count INTEGER NOT NULL DEFAULT 0,
  recovery_handle TEXT,
  result_status TEXT
    CHECK (result_status IS NULL OR result_status IN ('cancelled','failed','signalled','succeeded')),
  exit_code INTEGER
    CHECK (exit_code IS NULL OR exit_code BETWEEN 0 AND 255),
  stdout_byte_count INTEGER
    CHECK (stdout_byte_count IS NULL OR stdout_byte_count BETWEEN 0 AND 1073741824),
  stdout_line_count INTEGER
    CHECK (stdout_line_count IS NULL OR stdout_line_count BETWEEN 0 AND 1000000),
  stdout_sha256 TEXT
    CHECK (stdout_sha256 IS NULL OR length(stdout_sha256) = 64),
  stdout_truncated INTEGER
    CHECK (stdout_truncated IS NULL OR stdout_truncated IN (0,1)),
  stderr_byte_count INTEGER
    CHECK (stderr_byte_count IS NULL OR stderr_byte_count BETWEEN 0 AND 1073741824),
  stderr_line_count INTEGER
    CHECK (stderr_line_count IS NULL OR stderr_line_count BETWEEN 0 AND 1000000),
  stderr_sha256 TEXT
    CHECK (stderr_sha256 IS NULL OR length(stderr_sha256) = 64),
  stderr_truncated INTEGER
    CHECK (stderr_truncated IS NULL OR stderr_truncated IN (0,1)),
  issue_repository_id TEXT
    CHECK (issue_repository_id IS NULL OR length(issue_repository_id) BETWEEN 1 AND 128),
  issue_remote_digest TEXT
    CHECK (issue_remote_digest IS NULL OR length(issue_remote_digest) = 64),
  issue_number INTEGER
    CHECK (issue_number IS NULL OR issue_number BETWEEN 1 AND 1000000000),
  issue_id_digest TEXT
    CHECK (issue_id_digest IS NULL OR length(issue_id_digest) = 64),
  issue_default_base_ref TEXT
    CHECK (issue_default_base_ref IS NULL OR length(issue_default_base_ref) BETWEEN 1 AND 255),
  issue_content_revision_digest TEXT
    CHECK (issue_content_revision_digest IS NULL OR length(issue_content_revision_digest) = 64),
  issue_binding_digest TEXT
    CHECK (issue_binding_digest IS NULL OR length(issue_binding_digest) = 64),
  verified_commit_result TEXT
    CHECK (verified_commit_result IS NULL OR (length(verified_commit_result) <= 8192 AND json_valid(verified_commit_result))),
  draft_delivery_record TEXT
    CHECK (draft_delivery_record IS NULL OR (length(draft_delivery_record) <= 8192 AND json_valid(draft_delivery_record))),
  draft_delivery_source_receipt TEXT
    CHECK (draft_delivery_source_receipt IS NULL OR (length(draft_delivery_source_receipt) <= 8192 AND json_valid(draft_delivery_source_receipt))),
  last_successful_verified_commit TEXT
    CHECK (last_successful_verified_commit IS NULL OR (length(last_successful_verified_commit) <= 8192 AND json_valid(last_successful_verified_commit))),
  ci_observation_revision INTEGER NOT NULL DEFAULT 0
    CHECK (ci_observation_revision BETWEEN 0 AND 1000000),
  ci_readiness_record TEXT
    CHECK (ci_readiness_record IS NULL OR (length(ci_readiness_record) <= 8192 AND json_valid(ci_readiness_record))),
  pause_reason TEXT
    CHECK (pause_reason IS NULL OR pause_reason IN ('workspace-script-trust')),
  issue_purpose TEXT NOT NULL DEFAULT 'delivery'
    CHECK (issue_purpose IN ('context', 'delivery')),
  CHECK (
    schema_version = '1'
    AND state IN ('starting','ready','running','paused','awaiting-approval','stopping','succeeded','failed','cancelled','taken-over','recovery-required')
    AND requested_mode IN ('governed-assist','supervised-coding','autonomous-delivery')
    AND runtime_source IN ('keiko-sidecar','codex-cli-adapter','delivery-runner')
    AND model_source IN ('keiko-model-gateway','openai-api-key-through-gateway','chatgpt-codex-subscription-profile')
    AND (failure_code IS NULL OR failure_code IN ('runtime-unavailable','active-run-conflict','invalid-intent','approval-activation-failed','authority-resolution-failed','authority-expired','authority-replayed','task-drift','workspace-drift','project-drift','branch-drift','scope-drift','budget-drift','authority-budget-exceeded','source-drift','runtime-failed','revoked','recovery-required','replay-cap-exhausted','issue-context-unavailable','question-answer-rejected','delivery-not-evidenced','model-unavailable','workspace-unqualified','prompt-allowance-exhausted','envelope-duration-exhausted','output-exhausted-repeated','provider-unavailable','model-turn-failed','edits-blocked','edit-retries-exhausted'))
    AND revision >= 0
    AND tool_call_count BETWEEN 0 AND 1000000
    AND patch_byte_count BETWEEN 0 AND 1073741824
    AND model_request_count BETWEEN 0 AND 1000000
    AND length(run_id) BETWEEN 1 AND 128
    AND length(task_digest) BETWEEN 1 AND 128
    AND length(workspace_digest) BETWEEN 1 AND 128
    AND length(operator_digest) BETWEEN 1 AND 128
    AND length(authority_digest) BETWEEN 1 AND 128
    AND length(binding_digest) BETWEEN 1 AND 128
    AND length(provenance_digest) BETWEEN 1 AND 128
    AND (recovery_handle IS NULL OR length(recovery_handle) BETWEEN 1 AND 128)
  )
) STRICT;

INSERT INTO coding_runtime_snapshots_v40 (
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record,
  pause_reason, issue_purpose
)
SELECT
  run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
  failure_code, created_at, updated_at, terminal_at, recovery_acknowledged_at,
  predecessor_run_id, task_digest, workspace_digest, operator_digest, authority_digest,
  binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
  recovery_handle, result_status, exit_code, stdout_byte_count, stdout_line_count,
  stdout_sha256, stdout_truncated, stderr_byte_count, stderr_line_count, stderr_sha256,
  stderr_truncated, issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
  issue_default_base_ref, issue_content_revision_digest, issue_binding_digest,
  verified_commit_result, draft_delivery_record, draft_delivery_source_receipt,
  last_successful_verified_commit, ci_observation_revision, ci_readiness_record,
  pause_reason, issue_purpose
FROM coding_runtime_snapshots;

DROP TABLE coding_runtime_snapshots;

ALTER TABLE coding_runtime_snapshots_v40 RENAME TO coding_runtime_snapshots;

CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
  ON coding_runtime_snapshots((1))
  WHERE terminal_at IS NULL;
CREATE INDEX idx_coding_runtime_recent_active
  ON coding_runtime_snapshots(terminal_at, updated_at DESC, run_id);
CREATE INDEX idx_coding_runtime_settled_oldest
  ON coding_runtime_snapshots(terminal_at, updated_at, run_id)
  WHERE terminal_at IS NOT NULL;
`;

// V41 (#3895): retain V40's complete table and indexes while admitting truthful verification
// settlement. Reusing the frozen rebuild avoids a second copy of every column and CHECK.
const V41_SQL = V40_SQL.replaceAll(
  "coding_runtime_snapshots_v40",
  "coding_runtime_snapshots_v41",
).replace("'edit-retries-exhausted'))", "'edit-retries-exhausted','verification-not-evidenced'))");

// V81 (#4068, Windows): admits the closed causes a refused Windows launch now settles with instead
// of the internal `runtime-failed`: `runtime-supervisor-grants-acl`, `-grants-directory`,
// `-grants-capability`, `-gateway-connect`, `-gateway-admit` and `-refused`. It is V41's rebuild
// again (SQLite cannot ALTER a table-level CHECK), with the one index later migrations added.
// Unlike the earlier rebuilds, `coding_runtime_snapshots` now has foreign-key children (every
// `coding_run_id ... ON DELETE CASCADE` column), so the migration is flagged
// `rebuildsReferencedTable`: the runner switches foreign keys off around it, and the `DROP TABLE`
// cascades nothing. No column is added or removed.
const V81_SQL = `${V41_SQL.replaceAll(
  "coding_runtime_snapshots_v41",
  "coding_runtime_snapshots_v81",
).replace(
  "'verification-not-evidenced'))",
  "'verification-not-evidenced','runtime-supervisor-grants-acl','runtime-supervisor-grants-directory','runtime-supervisor-grants-capability','runtime-supervisor-gateway-connect','runtime-supervisor-gateway-admit','runtime-supervisor-refused'))",
)}
CREATE INDEX idx_coding_runtime_predecessor
  ON coding_runtime_snapshots(predecessor_run_id);
`;

// V82: admits `output-limit-reached`, the cause a run settles with when the gateway itself ended its
// model call at the output bound of one step. V81's rebuild again (SQLite cannot ALTER a
// table-level CHECK) with the one new code; the indexes are recreated and no column changes.
const V82_SQL = V81_SQL.replaceAll(
  "coding_runtime_snapshots_v81",
  "coding_runtime_snapshots_v82",
).replace(
  "'runtime-supervisor-refused'))",
  "'runtime-supervisor-refused','output-limit-reached'))",
);

// V83: `coding_runtime_snapshots.verification_gap` — why a run that settled
// `verification-not-evidenced` has no passing check after its last change (#4491). Durable so a
// reload or restart still names the concrete gap. A plain ADD COLUMN: NULL on every existing row is
// the correct reading of history, which carries no recorded gap and shows the generic sentence.
const V83_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN verification_gap TEXT
  CHECK (verification_gap IS NULL OR verification_gap IN ('no-check-run','check-failed','check-not-started','budget-exhausted'));
`;

// V84 (#4495, Windows): admits `runtime-supervisor-no-desktop` (Keiko runs without a signed-in
// desktop session) and `runtime-supervisor-image-path` (Keiko's folder path is too long). V82's
// rebuild again (SQLite cannot ALTER a table-level CHECK), carrying V83's `verification_gap` column
// with its own CHECK; the indexes are recreated and no column is added or removed.
const VERIFICATION_GAP_COLUMN =
  "verification_gap TEXT CHECK (verification_gap IS NULL OR verification_gap IN ('no-check-run','check-failed','check-not-started','budget-exhausted')),";
const V84_SQL = V82_SQL.replaceAll("coding_runtime_snapshots_v82", "coding_runtime_snapshots_v84")
  .replace(
    "'runtime-supervisor-gateway-admit','runtime-supervisor-refused'",
    "'runtime-supervisor-gateway-admit','runtime-supervisor-no-desktop','runtime-supervisor-image-path','runtime-supervisor-refused'",
  )
  .replace(
    "\n  CHECK (\n    schema_version = '1'",
    `\n  ${VERIFICATION_GAP_COLUMN}\n  CHECK (\n    schema_version = '1'`,
  )
  .replace(
    "  pause_reason, issue_purpose\n)\nSELECT",
    "  pause_reason, issue_purpose, verification_gap\n)\nSELECT",
  )
  .replace(
    "  pause_reason, issue_purpose\nFROM",
    "  pause_reason, issue_purpose, verification_gap\nFROM",
  );

// V85 (U-31): `coding_runtime_snapshots.stop_cause` — why a `cancelled` run ended when the person did
// not press Stop: Keiko was closed. Durable so a restart can say so instead of a bare "Stopped". A
// plain ADD COLUMN: NULL on every existing row is the correct reading of history, which carries no
// recorded cause and shows the plain sentence.
const V85_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN stop_cause TEXT
  CHECK (stop_cause IS NULL OR stop_cause IN ('server-shutdown-waiting','server-shutdown-working'));
`;

// V86 (U-38): `coding_runtime_snapshots.verification_gap_detail` — what the `check-failed` gap adds
// when Keiko asked the model to look at the failing check and the model changed no code afterwards.
// A plain ADD COLUMN: NULL on every existing row is the correct reading of history.
const V86_SQL = `
ALTER TABLE coding_runtime_snapshots ADD COLUMN verification_gap_detail TEXT
  CHECK (verification_gap_detail IS NULL OR verification_gap_detail IN ('unchanged-after-continuation'));
`;

// V97 (#4682): widen the closed failure vocabulary for native resource settlement. Reuse the
// frozen V84 rebuild with every column and index added through V96.
const V97_SQL = V84_SQL.replaceAll("coding_runtime_snapshots_v84", "coding_runtime_snapshots_v97")
  .replace(
    "'output-limit-reached'))",
    "'output-limit-reached','native-memory-bound','native-process-bound','native-resource-monitor-unavailable'))",
  )
  .replace(
    VERIFICATION_GAP_COLUMN,
    `${VERIFICATION_GAP_COLUMN}
  stop_cause TEXT CHECK (stop_cause IS NULL OR stop_cause IN ('server-shutdown-waiting','server-shutdown-working')),
  verification_gap_detail TEXT CHECK (verification_gap_detail IS NULL OR verification_gap_detail IN ('unchanged-after-continuation')),
  workbench_slot INTEGER NOT NULL DEFAULT 0 CHECK (workbench_slot BETWEEN 0 AND 15),
  workspace_id TEXT CHECK (workspace_id IS NULL OR length(workspace_id) BETWEEN 1 AND 128),`,
  )
  .replaceAll(
    "pause_reason, issue_purpose, verification_gap",
    "pause_reason, issue_purpose, verification_gap, stop_cause, verification_gap_detail, workbench_slot, workspace_id",
  )
  .replace("ON coding_runtime_snapshots((1))", "ON coding_runtime_snapshots(workbench_slot)");

// V106 (#4774, Windows): admits `runtime-path-lookup-denied`. V97's rebuild again (SQLite cannot ALTER
// a table-level CHECK), carrying the columns V98 to V104 appended; no column is added or removed.
const WORKSPACE_ID_COLUMN =
  "workspace_id TEXT CHECK (workspace_id IS NULL OR length(workspace_id) BETWEEN 1 AND 128),";
const V106_SQL = V97_SQL.replaceAll("coding_runtime_snapshots_v97", "coding_runtime_snapshots_v106")
  .replace(
    "'native-resource-monitor-unavailable'))",
    "'native-resource-monitor-unavailable','runtime-path-lookup-denied'))",
  )
  .replace(
    WORKSPACE_ID_COLUMN,
    `${WORKSPACE_ID_COLUMN}
  start_selection TEXT CHECK (start_selection IS NULL OR (json_valid(start_selection) AND length(start_selection) <= 65536)),
  allowed_mode TEXT CHECK (allowed_mode IS NULL OR allowed_mode IN ('governed-assist', 'supervised-coding', 'autonomous-delivery')),
  admitted_identities TEXT CHECK (admitted_identities IS NULL OR (json_valid(admitted_identities) AND length(admitted_identities) <= 65536)),
  fresh_session_reason TEXT CHECK (fresh_session_reason IS NULL OR fresh_session_reason IN ('previous-session-not-kept', 'runtime-changed', 'workspace-changed', 'previous-session-unusable', 'memory-changed', 'model-keeps-no-history', 'wake-predecessor-fenced')),
  fresh_history_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (fresh_history_dispatched = 0 OR (fresh_history_dispatched = 1 AND fresh_session_reason IS NOT NULL)),`,
  )
  .replaceAll(
    "verification_gap_detail, workbench_slot, workspace_id",
    "verification_gap_detail, workbench_slot, workspace_id, start_selection, allowed_mode, admitted_identities, fresh_session_reason, fresh_history_dispatched",
  );

// V110: admit the closed session read failures. Keep the migration vocabulary fixed even when
// the runtime contract grows again. V108 and V109 appended the two process tracking flags.
const V110_SQL = V106_SQL.replaceAll(
  "coding_runtime_snapshots_v106",
  "coding_runtime_snapshots_v110",
)
  .replace(
    "'runtime-path-lookup-denied'))",
    "'runtime-path-lookup-denied','session-read-unavailable','session-read-timeout','session-read-incomplete','session-read-invalid','session-read-oversized'))",
  )
  .replace(
    "\n  CHECK (\n    schema_version = '1'",
    "\n  process_guard_unavailable INTEGER NOT NULL DEFAULT 0 CHECK (process_guard_unavailable IN (0, 1)),\n  windows_process_tracking INTEGER NOT NULL DEFAULT 0 CHECK (windows_process_tracking = 0 OR (windows_process_tracking = 1 AND process_guard_unavailable = 1)),$&",
  )
  .replaceAll(
    "fresh_session_reason, fresh_history_dispatched",
    "fresh_session_reason, fresh_history_dispatched, process_guard_unavailable, windows_process_tracking",
  );

// KEIKO-0573: exported so a co-located test can assert strict ascending version order across the
// array. Not re-exported through packages/keiko-server/src/store/index.ts, so no packaged surface
// change.
const V42_SQL = `
CREATE TABLE markdown_skills (
  id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1)
) STRICT;
CREATE TABLE markdown_skill_revisions (
  skill_id TEXT NOT NULL REFERENCES markdown_skills(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  byte_count INTEGER NOT NULL CHECK (byte_count BETWEEN 1 AND 131072),
  created_at INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (skill_id, revision)
) STRICT;
CREATE INDEX idx_markdown_skill_digest ON markdown_skill_revisions(digest);
`;

const V43_SQL = `
CREATE TABLE markdown_skill_selections (
  chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  skill_id TEXT,
  skill_revision INTEGER CHECK (skill_revision >= 1),
  digest TEXT CHECK (length(digest) = 64),
  CHECK ((skill_id IS NULL AND skill_revision IS NULL AND digest IS NULL)
    OR (skill_id IS NOT NULL AND skill_revision IS NOT NULL AND digest IS NOT NULL))
) STRICT;
CREATE TABLE markdown_skill_turn_bindings (
  message_id TEXT PRIMARY KEY REFERENCES chat_messages(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  skill_revision INTEGER NOT NULL CHECK (skill_revision >= 1),
  digest TEXT NOT NULL CHECK (length(digest) = 64)
) STRICT;
`;

// The first Workbench preview at 112 had only the cleanup id rename. Finish that
// exact shape in the same migration transaction as any later schema versions.
const WORKBENCH_RECOVERY_SQL = `
    ALTER TABLE coding_runtime_snapshots ADD COLUMN rollback_incomplete INTEGER NOT NULL DEFAULT 0 CHECK (rollback_incomplete IN (0, 1));
    CREATE TABLE coding_windows_runtime_recovery (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE,
      pid INTEGER CHECK (pid BETWEEN 1 AND 4294967295),
      created_at TEXT CHECK (created_at IS NULL OR (pid IS NOT NULL AND
        CAST(CAST(created_at AS INTEGER) AS TEXT) = created_at AND CAST(created_at AS INTEGER) >= 0)),
      boot_time TEXT CHECK (boot_time IS NULL OR (created_at IS NOT NULL AND
        CAST(CAST(boot_time AS INTEGER) AS TEXT) = boot_time AND
        CAST(boot_time AS INTEGER) BETWEEN 0 AND CAST(created_at AS INTEGER))),
      cleanup TEXT CHECK (cleanup IN ('pending', 'unconfirmed', 'done')),
      CHECK (pid IS NOT NULL OR cleanup IS NOT NULL)
    ) STRICT;
    CREATE TRIGGER coding_windows_pending_recovery
      BEFORE UPDATE OF state, recovery_acknowledged_at, terminal_at ON coding_runtime_snapshots
      WHEN (NEW.state <> 'recovery-required' OR NEW.recovery_acknowledged_at IS NOT NULL OR
        NEW.terminal_at IS NOT NULL) AND EXISTS (
          SELECT 1 FROM coding_windows_runtime_recovery WHERE run_id = OLD.run_id AND cleanup = 'pending'
        )
      BEGIN
        SELECT RAISE(ABORT, 'Windows cleanup is pending');
      END;`;

// V112 keeps private restart locators separate from digest-only cleanup receipts.
// The two available 112 previews may have shipped to test machines without this table.
const WINDOWS_PATCH_INTENTS_SQL = `CREATE TABLE coding_patch_cleanup_intents (
 cleanup_id TEXT PRIMARY KEY NOT NULL CHECK (length(cleanup_id) = 36),
 scope TEXT NOT NULL CHECK(length(scope)=64),
 workspace_root TEXT NOT NULL,
 target TEXT NOT NULL,
 write_pid INTEGER NOT NULL CHECK(write_pid >= 0),
 identity_digest TEXT NOT NULL CHECK(length(identity_digest)=64),
 pair_digest TEXT NOT NULL CHECK(length(pair_digest)=64),
 byte_count INTEGER NOT NULL CHECK(byte_count>=0),
 other_byte_count INTEGER NOT NULL CHECK(other_byte_count>=-1),
 checksum TEXT NOT NULL CHECK(length(checksum)=64)
) STRICT;
CREATE INDEX coding_patch_cleanup_intents_scope ON coding_patch_cleanup_intents(scope);`;

function needsPreviewCleanupIntents(db: DatabaseSync): boolean {
  return (
    db
      .prepare(
        `SELECT 1 WHERE
    EXISTS (SELECT 1 FROM pragma_table_info('coding_patch_cleanup') WHERE name = 'cleanup_id') AND
    NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'coding_patch_cleanup_intents')`,
      )
      .get() !== undefined
  );
}

function needsPreviewRecovery(db: DatabaseSync): boolean {
  return (
    db
      .prepare(
        `SELECT 1 WHERE
    EXISTS (SELECT 1 FROM pragma_table_info('coding_patch_cleanup') WHERE name = 'cleanup_id') AND
    NOT EXISTS (SELECT 1 FROM pragma_table_info('coding_runtime_snapshots') WHERE name = 'rollback_incomplete') AND
    NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'coding_windows_runtime_recovery')`,
      )
      .get() !== undefined
  );
}

// Without it, the cascade from every deleted message scans the bindings of every Coding task.
const HISTORY_MESSAGE_INDEX_SQL = `CREATE INDEX idx_coding_history_bindings_message
  ON coding_history_message_bindings(message_id);`;

// V120 gained the index before its first release: a development database may have run it without.
function needsHistoryMessageIndex(db: DatabaseSync): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'idx_coding_history_bindings_message'",
      )
      .get() === undefined
  );
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: V1_SQL },
  { version: 2, sql: V2_SQL },
  { version: 3, sql: V3_SQL },
  { version: 4, sql: V4_SQL },
  { version: 5, sql: V5_SQL },
  { version: 6, sql: V6_SQL },
  { version: 7, sql: V7_SQL },
  { version: 8, sql: V8_SQL },
  { version: 9, sql: V9_SQL },
  { version: 10, sql: V10_SQL },
  { version: 11, sql: V11_SQL },
  { version: 12, sql: V12_SQL },
  { version: 13, sql: V13_SQL },
  { version: 14, sql: V14_SQL },
  { version: 15, sql: V15_SQL, apply: migrateLegacyProjectManifests },
  { version: 16, sql: V16_SQL },
  { version: 17, sql: V17_SQL, apply: migrateWorkspaceRootObjectIdentities },
  { version: 18, sql: V18_SQL },
  { version: 19, sql: V19_SQL },
  { version: 20, sql: V20_SQL },
  { version: 21, sql: V21_SQL },
  { version: 22, sql: V22_SQL },
  { version: 23, sql: V23_SQL },
  { version: 24, sql: V24_SQL },
  { version: 25, sql: V25_SQL },
  { version: 26, sql: V26_SQL },
  { version: 27, sql: V27_SQL },
  { version: 28, sql: V28_SQL },
  { version: 29, sql: V29_SQL },
  { version: 30, sql: V30_SQL },
  { version: 31, sql: V31_SQL },
  { version: 32, sql: "", apply: migrateJourneyOutcomeProjection },
  { version: 33, sql: V33_SQL },
  { version: 34, sql: V34_SQL },
  { version: 35, sql: V35_SQL },
  { version: 36, sql: V36_SQL },
  { version: 37, sql: V37_SQL },
  { version: 38, sql: V38_SQL },
  { version: 39, sql: V39_SQL },
  { version: 40, sql: V40_SQL },
  { version: 41, sql: V41_SQL },
  { version: 42, sql: V42_SQL },
  { version: 43, sql: V43_SQL },
  {
    version: 44,
    sql: `CREATE TABLE chat_drafts (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1)
    ) STRICT;`,
  },
  {
    version: 45,
    sql: `CREATE TABLE browser_approval_installation (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      installation_id TEXT NOT NULL CHECK (length(installation_id) = 32),
      observed_at INTEGER NOT NULL DEFAULT 0 CHECK (observed_at >= 0)
    ) STRICT;
    CREATE TABLE browser_approvals (
      approval_id TEXT PRIMARY KEY CHECK (length(approval_id) = 36),
      public_x TEXT NOT NULL CHECK (length(public_x) = 43),
      public_y TEXT NOT NULL CHECK (length(public_y) = 43),
      origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 128),
      approved_at INTEGER NOT NULL CHECK (approved_at >= 0),
      expires_at INTEGER NOT NULL CHECK (expires_at > approved_at),
      last_used_at INTEGER NOT NULL CHECK (last_used_at >= approved_at AND last_used_at < expires_at)
    ) STRICT;`,
  },
  {
    version: 46,
    sql: `CREATE TABLE chat_creation_intents (
      request_key TEXT PRIMARY KEY CHECK (length(request_key) = 64),
      intent_sha256 TEXT NOT NULL CHECK (length(intent_sha256) = 64),
      chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL
    ) STRICT;`,
  },
  {
    version: 47,
    sql: `CREATE TABLE chat_tool_mutations (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT NOT NULL CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER NOT NULL CHECK (binding_generation > 0),
      authentication_generation INTEGER NOT NULL CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR (http_status IS NOT NULL AND http_status BETWEEN 200 AND 299)),
      CHECK (phase != 'prepared' OR http_status IS NULL),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR (http_status IS NOT NULL AND http_status BETWEEN 200 AND 299)),
      CHECK (outcome != 'not-dispatched' OR http_status IS NULL)
    ) STRICT;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase IN ('dispatched','acknowledged');`,
  },
  {
    version: 48,
    // A response can be replaced after commit. Repair retained observations before work resumes.
    sql: `UPDATE chat_tool_mutations SET outcome = 'unknown'
      WHERE phase = 'settled' AND outcome = 'rejected' AND http_status IS NOT NULL;`,
  },
  {
    version: 49,
    sql: "ALTER TABLE chats ADD COLUMN jira_state_json TEXT;",
  },
  {
    version: 50,
    sql: `ALTER TABLE chat_messages ADD COLUMN tool_transcript_json TEXT;
      CREATE TRIGGER chat_tool_transcript_revision AFTER UPDATE OF tool_transcript_json ON chat_messages
      WHEN OLD.tool_transcript_json IS NOT NEW.tool_transcript_json
      BEGIN UPDATE chats SET history_revision = history_revision + 1 WHERE id = OLD.chat_id; END;`,
  },
  {
    version: 51,
    sql: `CREATE TABLE chat_tool_read_grants (
      grant_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      entry_json TEXT NOT NULL CHECK (length(entry_json) BETWEEN 1 AND 8192)
    ) STRICT;
    CREATE INDEX idx_chat_tool_read_grants_chat ON chat_tool_read_grants(chat_id);`,
  },
  {
    version: 52,
    sql: `CREATE TABLE chat_tool_mutations_next (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_next (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,correlation_id,phase,outcome,http_status,created_at,updated_at,source_kind)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,correlation_id,phase,outcome,http_status,created_at,updated_at,'jira'
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_next RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase IN ('dispatched','acknowledged');`,
  },
  {
    version: 53,
    // Coding uses the same effect journal and its existing real History message/run owners.
    sql: `ALTER TABLE coding_history_runs ADD COLUMN active_native_turn_ref TEXT;
      ALTER TABLE coding_history_runs ADD COLUMN active_user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL;
      ALTER TABLE chat_tool_mutations ADD COLUMN consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding'));
      ALTER TABLE chat_tool_mutations ADD COLUMN coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL));
      ALTER TABLE chat_tool_mutations ADD COLUMN native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256));
      ALTER TABLE chat_tool_mutations ADD COLUMN native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256));
      ALTER TABLE chat_tool_mutations ADD COLUMN native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256));
      ALTER TABLE chat_tool_mutations ADD COLUMN native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64));
      CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
        WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 54,
    // Chat keeps its single active effect; native observed replies await one persisted parent call.
    sql: `DROP INDEX chat_tool_mutations_active;
      CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
        WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
      ALTER TABLE chat_tool_mutations ADD COLUMN native_mcp_action_digest TEXT
      CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*'));`,
  },
  {
    version: 55,
    sql: `CREATE TABLE chat_continuity_checkpoints (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
      history_revision INTEGER NOT NULL CHECK (history_revision >= 0),
      through_message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      record_json TEXT NOT NULL CHECK (json_valid(record_json)
        AND length(CAST(record_json AS BLOB)) BETWEEN 1 AND 262144),
      record_digest TEXT NOT NULL CHECK (length(record_digest) = 64
        AND record_digest NOT GLOB '*[^0-9a-f]*')
    ) STRICT;
    CREATE TRIGGER chat_continuity_revision_invalidated
      AFTER UPDATE OF history_revision ON chats
      WHEN OLD.history_revision IS NOT NEW.history_revision
      BEGIN DELETE FROM chat_continuity_checkpoints WHERE chat_id = NEW.id; END;
    CREATE TRIGGER chat_history_revision_late_completion
      AFTER UPDATE OF client_turn_state ON chat_messages
      WHEN NEW.role = 'user' AND OLD.client_turn_state = 'pending'
        AND NEW.client_turn_state = 'completed'
        AND EXISTS (SELECT 1 FROM chat_messages later
          WHERE later.chat_id = NEW.chat_id AND later.role = 'user'
            AND (later.client_turn_state = 'completed' OR later.client_turn_id IS NULL)
            AND (later.timestamp > NEW.timestamp
              OR (later.timestamp = NEW.timestamp AND later.rowid > NEW.rowid)))
      BEGIN UPDATE chats SET history_revision = history_revision + 1 WHERE id = NEW.chat_id; END;`,
  },
  { version: 56, sql: CHAT_HISTORY_SEARCH_SCHEMA },
  {
    version: 57,
    // A SQLite CHECK cannot be widened in place: the journal admits `jira.attach` (#4176) by
    // rebuilding the table with the operation list extended and every other constraint, column
    // and index of v52..v54 carried over unchanged.
    sql: `CREATE TABLE chat_tool_mutations_next (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_next (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_next RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 58,
    // An approved backlog draft authorizes exactly its own items as one bounded batch (#4178): the
    // items of one draft share the digest of the approved draft action, and the per-turn bound on
    // single writes does not count them.
    sql: `ALTER TABLE chat_tool_mutations ADD COLUMN batch_digest TEXT
      CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*'));`,
  },
  {
    version: 59,
    // #4157: attachment text belongs to its admitted user turn and follows chat retention.
    sql: `ALTER TABLE chat_messages ADD COLUMN document_context_json TEXT;
      ${CHAT_DOCUMENT_HISTORY_SEARCH_SCHEMA}`,
  },
  {
    version: 60,
    // #4271: the unsent Coding Workbench composer text survives a reload, keyed by its window.
    sql: `CREATE TABLE coding_workbench_drafts (
      window_id TEXT PRIMARY KEY CHECK (length(window_id) BETWEEN 1 AND 64),
      text TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1)
    ) STRICT;`,
  },
  {
    version: 61,
    // #4271: the retention sweep asks "has this run no successor" with a NOT EXISTS probe on
    // predecessor_run_id for every settled run; without an index each probe scans the table.
    sql: `CREATE INDEX idx_coding_runtime_predecessor
      ON coding_runtime_snapshots(predecessor_run_id);`,
  },
  {
    version: 62,
    // #4293..#4295: the existing durable journal admits the closed project and Agile writes.
    // Preserve all v57 constraints, foreign keys and indexes and the v58 batch digest while
    // widening only native operations. Composite drafts still journal each concrete native item.
    sql: `CREATE TABLE chat_tool_mutations_v62 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v62 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v62 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 63,
    // #4297: component/version metadata writes use the same durable journal. The table rebuild
    // changes only the closed native operation list; every existing column, constraint and index
    // remains identical, including batch ownership and Coding/MCP dispatch identities.
    sql: `CREATE TABLE chat_tool_mutations_v63 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v63 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v63 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 64,
    // #4298: native comment updates retain the same durable identity and no-replay discipline.
    // Preserve every V63 column, CHECK, foreign key and index; only this explicit write is added.
    sql: `CREATE TABLE chat_tool_mutations_v64 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v64 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v64 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 65,
    // #4298: worklog and current-user watch/vote effects share the existing durable journal.
    // Preserve every V64 column, constraint, index and foreign key; extend only native operations.
    sql: `CREATE TABLE chat_tool_mutations_v65 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v65 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v65 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 66,
    // #4287: reviewed comment, attachment and worklog deletion use the existing durable journal.
    // Preserve V65 rows, columns, ownership constraints, indexes and foreign keys verbatim.
    sql: `CREATE TABLE chat_tool_mutations_v66 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v66 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v66 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 67,
    // #4287: reviewed native screen-tab create, rename and deletion use the existing durable journal.
    // Preserve V66 rows, columns, ownership constraints, indexes and foreign keys verbatim.
    sql: `CREATE TABLE chat_tool_mutations_v67 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v67 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v67 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 68,
    // #4287: four governed monitoring changes reuse the existing durable journal.
    // Preserve V67 rows, columns, ownership constraints, indexes and foreign keys verbatim.
    sql: `CREATE TABLE chat_tool_mutations_v68 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v68 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v68 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 69,
    // #4287: sixteen fixed native entity-property writes reuse the existing durable journal.
    // Preserve V68 rows, columns, ownership constraints, indexes and foreign keys verbatim.
    sql: `CREATE TABLE chat_tool_mutations_v69 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v69 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v69 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 70,
    // #4287: ten fixed native saved-filter and preference writes reuse the existing durable journal.
    // Preserve V69 rows, columns, ownership constraints, indexes and foreign keys verbatim.
    sql: `CREATE TABLE chat_tool_mutations_v70 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v70 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v70 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 71,
    // #4287: six issue-link and remote-link effects plus four release lifecycle effects.
    // Preserve V70 rows, acknowledgement/ownership constraints, columns, indexes and foreign keys.
    sql: `CREATE TABLE chat_tool_mutations_v71 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference',
          'jira.create-issue-link','jira.delete-issue-link','jira.upsert-remote-link',
          'jira.update-remote-link','jira.delete-remote-link','jira.delete-remote-link-by-global-id',
          'jira.delete-component','jira.merge-version','jira.move-version','jira.remove-and-swap-version')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v71 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v71 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 72,
    // #4287: thirteen closed screen/board/sprint configuration effects reuse the same journal.
    // Historical V71 is unchanged; preserve all columns, evidence, ownership and durability rules.
    sql: `CREATE TABLE chat_tool_mutations_v72 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference',
          'jira.create-issue-link','jira.delete-issue-link','jira.upsert-remote-link',
          'jira.update-remote-link','jira.delete-remote-link','jira.delete-remote-link-by-global-id',
          'jira.delete-component','jira.merge-version','jira.move-version','jira.remove-and-swap-version',
          'jira.add-default-screen-field','jira.add-screen-tab-field','jira.remove-screen-tab-field',
          'jira.move-screen-tab-field','jira.set-screen-field-show-when-empty','jira.move-screen-tab',
          'jira.delete-board','jira.set-board-refined-velocity',
          'jira.replace-sprint','jira.delete-sprint','jira.swap-sprints','jira.unmap-sprints','jira.unmap-all-sprints')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v72 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v72 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 73,
    // #4287: eleven native Agile planning, version-link and category effects reuse this journal.
    // Historical V72 is unchanged; preserve columns, evidence, ownership and durability rules.
    sql: `CREATE TABLE chat_tool_mutations_v73 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference',
          'jira.create-issue-link','jira.delete-issue-link','jira.upsert-remote-link',
          'jira.update-remote-link','jira.delete-remote-link','jira.delete-remote-link-by-global-id',
          'jira.delete-component','jira.merge-version','jira.move-version','jira.remove-and-swap-version',
          'jira.add-default-screen-field','jira.add-screen-tab-field','jira.remove-screen-tab-field',
          'jira.move-screen-tab-field','jira.set-screen-field-show-when-empty','jira.move-screen-tab',
          'jira.delete-board','jira.set-board-refined-velocity',
          'jira.replace-sprint','jira.delete-sprint','jira.swap-sprints','jira.unmap-sprints','jira.unmap-all-sprints',
          'jira.epic-remove-issues','jira.rank-epic','jira.rank-issues','jira.set-issue-estimation',
          'jira.upsert-version-remote-link','jira.upsert-version-remote-link-by-global-id',
          'jira.delete-version-remote-link','jira.delete-version-remote-links',
          'jira.create-project-category','jira.update-project-category','jira.delete-project-category')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v73 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v73 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 74,
    // #4287: fifteen native role and permission configuration effects reuse this journal.
    // Historical V73 is unchanged; preserve columns, evidence, ownership and durability rules.
    sql: `CREATE TABLE chat_tool_mutations_v74 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference',
          'jira.create-issue-link','jira.delete-issue-link','jira.upsert-remote-link',
          'jira.update-remote-link','jira.delete-remote-link','jira.delete-remote-link-by-global-id',
          'jira.delete-component','jira.merge-version','jira.move-version','jira.remove-and-swap-version',
          'jira.add-default-screen-field','jira.add-screen-tab-field','jira.remove-screen-tab-field',
          'jira.move-screen-tab-field','jira.set-screen-field-show-when-empty','jira.move-screen-tab',
          'jira.delete-board','jira.set-board-refined-velocity',
          'jira.replace-sprint','jira.delete-sprint','jira.swap-sprints','jira.unmap-sprints','jira.unmap-all-sprints',
          'jira.epic-remove-issues','jira.rank-epic','jira.rank-issues','jira.set-issue-estimation',
          'jira.upsert-version-remote-link','jira.upsert-version-remote-link-by-global-id',
          'jira.delete-version-remote-link','jira.delete-version-remote-links',
          'jira.create-project-category','jira.update-project-category','jira.delete-project-category',
          'jira.create-role','jira.update-role','jira.replace-role','jira.delete-role',
          'jira.add-role-default-actors','jira.delete-role-default-actor',
          'jira.add-project-role-actors','jira.set-project-role-actors','jira.delete-project-role-actor',
          'jira.create-permission-scheme','jira.update-permission-scheme','jira.delete-permission-scheme',
          'jira.add-permission-grant','jira.delete-permission-grant','jira.set-permission-scheme-attribute')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v74 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v74 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 75,
    // #4287: thirty-five workflow, option-scheme and instance configuration effects.
    // Historical V74 is unchanged; only the closed operation vocabulary grows.
    sql: `CREATE TABLE chat_tool_mutations_v75 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference',
          'jira.create-issue-link','jira.delete-issue-link','jira.upsert-remote-link',
          'jira.update-remote-link','jira.delete-remote-link','jira.delete-remote-link-by-global-id',
          'jira.delete-component','jira.merge-version','jira.move-version','jira.remove-and-swap-version',
          'jira.add-default-screen-field','jira.add-screen-tab-field','jira.remove-screen-tab-field',
          'jira.move-screen-tab-field','jira.set-screen-field-show-when-empty','jira.move-screen-tab',
          'jira.delete-board','jira.set-board-refined-velocity',
          'jira.replace-sprint','jira.delete-sprint','jira.swap-sprints','jira.unmap-sprints','jira.unmap-all-sprints',
          'jira.epic-remove-issues','jira.rank-epic','jira.rank-issues','jira.set-issue-estimation',
          'jira.upsert-version-remote-link','jira.upsert-version-remote-link-by-global-id',
          'jira.delete-version-remote-link','jira.delete-version-remote-links',
          'jira.create-project-category','jira.update-project-category','jira.delete-project-category',
          'jira.create-role','jira.update-role','jira.replace-role','jira.delete-role',
          'jira.add-role-default-actors','jira.delete-role-default-actor',
          'jira.add-project-role-actors','jira.set-project-role-actors','jira.delete-project-role-actor',
          'jira.create-permission-scheme','jira.update-permission-scheme','jira.delete-permission-scheme',
          'jira.add-permission-grant','jira.delete-permission-grant','jira.set-permission-scheme-attribute',
          'jira.create-issue-type-scheme','jira.update-issue-type-scheme','jira.delete-issue-type-scheme',
          'jira.add-issue-type-scheme-projects','jira.set-issue-type-scheme-projects',
          'jira.clear-issue-type-scheme-projects','jira.remove-issue-type-scheme-project',
          'jira.create-priority-scheme','jira.update-priority-scheme','jira.delete-priority-scheme',
          'jira.create-workflow-scheme','jira.update-workflow-scheme','jira.delete-workflow-scheme',
          'jira.create-workflow-scheme-draft','jira.update-workflow-scheme-draft','jira.delete-workflow-scheme-draft',
          'jira.set-workflow-scheme-default','jira.delete-workflow-scheme-default',
          'jira.set-workflow-scheme-draft-default','jira.delete-workflow-scheme-draft-default',
          'jira.set-workflow-scheme-issue-type','jira.delete-workflow-scheme-issue-type',
          'jira.set-workflow-scheme-draft-issue-type','jira.delete-workflow-scheme-draft-issue-type',
          'jira.set-workflow-scheme-workflow','jira.delete-workflow-scheme-workflow',
          'jira.set-workflow-scheme-draft-workflow','jira.delete-workflow-scheme-draft-workflow',
          'jira.set-application-property','jira.set-system-columns','jira.set-instance-base-url','jira.set-read-only-mode',
          'jira.upload-email-template-pack','jira.apply-email-template-pack','jira.revert-email-template-pack')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v75 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v75 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 76,
    // #4287: thirty-five maintenance, directory, schema and issue actions.
    // Historical V75 is unchanged; only the closed operation vocabulary grows.
    sql: `CREATE TABLE chat_tool_mutations_v76 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference',
          'jira.create-issue-link','jira.delete-issue-link','jira.upsert-remote-link',
          'jira.update-remote-link','jira.delete-remote-link','jira.delete-remote-link-by-global-id',
          'jira.delete-component','jira.merge-version','jira.move-version','jira.remove-and-swap-version',
          'jira.add-default-screen-field','jira.add-screen-tab-field','jira.remove-screen-tab-field',
          'jira.move-screen-tab-field','jira.set-screen-field-show-when-empty','jira.move-screen-tab',
          'jira.delete-board','jira.set-board-refined-velocity',
          'jira.replace-sprint','jira.delete-sprint','jira.swap-sprints','jira.unmap-sprints','jira.unmap-all-sprints',
          'jira.epic-remove-issues','jira.rank-epic','jira.rank-issues','jira.set-issue-estimation',
          'jira.upsert-version-remote-link','jira.upsert-version-remote-link-by-global-id',
          'jira.delete-version-remote-link','jira.delete-version-remote-links',
          'jira.create-project-category','jira.update-project-category','jira.delete-project-category',
          'jira.create-role','jira.update-role','jira.replace-role','jira.delete-role',
          'jira.add-role-default-actors','jira.delete-role-default-actor',
          'jira.add-project-role-actors','jira.set-project-role-actors','jira.delete-project-role-actor',
          'jira.create-permission-scheme','jira.update-permission-scheme','jira.delete-permission-scheme',
          'jira.add-permission-grant','jira.delete-permission-grant','jira.set-permission-scheme-attribute',
          'jira.create-issue-type-scheme','jira.update-issue-type-scheme','jira.delete-issue-type-scheme',
          'jira.add-issue-type-scheme-projects','jira.set-issue-type-scheme-projects',
          'jira.clear-issue-type-scheme-projects','jira.remove-issue-type-scheme-project',
          'jira.create-priority-scheme','jira.update-priority-scheme','jira.delete-priority-scheme',
          'jira.create-workflow-scheme','jira.update-workflow-scheme','jira.delete-workflow-scheme',
          'jira.create-workflow-scheme-draft','jira.update-workflow-scheme-draft','jira.delete-workflow-scheme-draft',
          'jira.set-workflow-scheme-default','jira.delete-workflow-scheme-default',
          'jira.set-workflow-scheme-draft-default','jira.delete-workflow-scheme-draft-default',
          'jira.set-workflow-scheme-issue-type','jira.delete-workflow-scheme-issue-type',
          'jira.set-workflow-scheme-draft-issue-type','jira.delete-workflow-scheme-draft-issue-type',
          'jira.set-workflow-scheme-workflow','jira.delete-workflow-scheme-workflow',
          'jira.set-workflow-scheme-draft-workflow','jira.delete-workflow-scheme-draft-workflow',
          'jira.set-application-property','jira.set-system-columns','jira.set-instance-base-url','jira.set-read-only-mode',
          'jira.upload-email-template-pack','jira.apply-email-template-pack','jira.revert-email-template-pack',
          'jira.create-group','jira.delete-group','jira.add-group-user','jira.remove-group-user',
          'jira.pin-comment','jira.notify-issue',
          'jira.request-cluster-index-snapshot','jira.delete-cluster-node','jira.mark-cluster-node-offline',
          'jira.approve-cluster-upgrade','jira.cancel-cluster-upgrade','jira.retry-cluster-upgrade','jira.start-cluster-upgrade',
          'jira.create-index-snapshot','jira.start-reindex','jira.reindex-issues','jira.process-reindex-requests','jira.run-upgrade',
          'jira.create-custom-field','jira.delete-custom-fields','jira.create-issue-type','jira.update-issue-type','jira.delete-issue-type',
          'jira.create-link-type','jira.update-link-type','jira.delete-link-type','jira.reset-link-type-order','jira.move-link-type','jira.set-terminology',
          'jira.set-application-role','jira.set-application-roles','jira.add-user-application','jira.remove-user-application',
          'jira.set-user-columns','jira.reset-user-columns')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v76 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v76 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 77,
    // #4287: final forty-two implemented issue/project/avatar/account writes.
    // Three private validation POSTs remain reads; unlock requires one-use human shutdown input.
    // Historical V76 and every journal phase/ownership constraint remain unchanged.
    sql: `CREATE TABLE chat_tool_mutations_v77 (
      invocation_id TEXT PRIMARY KEY CHECK (length(invocation_id) BETWEEN 1 AND 128),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
      turn_ref TEXT NOT NULL CHECK (length(turn_ref) BETWEEN 1 AND 256),
      actor_id TEXT NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
      pod_id TEXT CHECK (length(pod_id) BETWEEN 1 AND 128),
      binding_generation INTEGER CHECK (binding_generation > 0),
      authentication_generation INTEGER CHECK (authentication_generation > 0),
      authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
      action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
      operation TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 128),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
      configuration_digest TEXT CHECK (configuration_digest IS NULL OR length(configuration_digest) = 64),
      server_name TEXT CHECK (server_name IS NULL OR length(server_name) BETWEEN 1 AND 64),
      tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) BETWEEN 1 AND 64),
      protocol_outcome TEXT CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
      correlation_id TEXT NOT NULL CHECK (length(correlation_id) BETWEEN 1 AND 128),
      phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
      http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
      created_at INTEGER NOT NULL CHECK (created_at >= 0),
      updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
      consumer_kind TEXT NOT NULL DEFAULT 'chat' CHECK (consumer_kind IN ('chat','coding')),
      coding_run_id TEXT REFERENCES coding_runtime_snapshots(run_id) ON DELETE CASCADE
        CHECK ((consumer_kind = 'chat' AND coding_run_id IS NULL) OR (consumer_kind = 'coding' AND coding_run_id IS NOT NULL)),
      native_session_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_session_id IS NULL) OR (consumer_kind = 'coding' AND native_session_id IS NOT NULL AND length(native_session_id) BETWEEN 1 AND 256)),
      native_message_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_message_id IS NULL) OR (consumer_kind = 'coding' AND native_message_id IS NOT NULL AND length(native_message_id) BETWEEN 1 AND 256)),
      native_call_id TEXT
        CHECK ((consumer_kind = 'chat' AND native_call_id IS NULL) OR (consumer_kind = 'coding' AND native_call_id IS NOT NULL AND length(native_call_id) BETWEEN 1 AND 256)),
      native_arguments_digest TEXT
        CHECK ((consumer_kind = 'chat' AND native_arguments_digest IS NULL) OR (consumer_kind = 'coding' AND native_arguments_digest IS NOT NULL AND length(native_arguments_digest) = 64)),
      native_mcp_action_digest TEXT
        CHECK (native_mcp_action_digest IS NULL OR (consumer_kind = 'coding'
        AND length(native_mcp_action_digest) = 64 AND native_mcp_action_digest NOT GLOB '*[^0-9a-f]*')),
      batch_digest TEXT
        CHECK (batch_digest IS NULL OR (length(batch_digest) = 64 AND batch_digest NOT GLOB '*[^0-9a-f]*')),
      UNIQUE(chat_id, turn_ref, action_digest),
      CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
      CHECK (phase != 'acknowledged' OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (phase != 'prepared' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK (outcome NOT IN ('succeeded','succeeded-unconfirmed') OR ((http_status IS NOT NULL AND http_status BETWEEN 200 AND 299) OR (protocol_outcome IS NOT NULL AND protocol_outcome = 'success'))),
      CHECK (outcome != 'not-dispatched' OR (http_status IS NULL AND protocol_outcome IS NULL)),
      CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation IS NOT NULL AND authentication_generation IS NOT NULL
        AND operation IN ('jira.create','jira.edit','jira.assign','jira.comment','jira.transition','jira.attach',
          'jira.create-project','jira.update-project','jira.board-create','jira.sprint-create',
          'jira.sprint-update','jira.sprint-move-issues','jira.backlog-move-issues',
          'jira.epic-update','jira.epic-move-issues','jira.create-component','jira.update-component',
          'jira.create-version','jira.update-version','jira.update-comment',
          'jira.create-worklog','jira.update-worklog','jira.watch','jira.unwatch','jira.vote','jira.unvote',
          'jira.delete-comment','jira.delete-attachment','jira.delete-worklog',
          'jira.create-screen-tab','jira.rename-screen-tab','jira.delete-screen-tab',
          'jira.set-app-monitoring','jira.set-ipd-monitoring','jira.start-jmx-metrics','jira.stop-jmx-metrics',
          'jira.set-board-property','jira.delete-board-property',
          'jira.set-sprint-property','jira.delete-sprint-property',
          'jira.set-comment-property','jira.delete-comment-property',
          'jira.set-dashboard-item-property','jira.delete-dashboard-item-property',
          'jira.set-issue-property','jira.delete-issue-property',
          'jira.set-issue-type-property','jira.delete-issue-type-property',
          'jira.set-project-property','jira.delete-project-property',
          'jira.set-user-property','jira.delete-user-property',
          'jira.create-filter','jira.update-filter','jira.delete-filter','jira.set-filter-share-scope',
          'jira.set-filter-columns','jira.reset-filter-columns',
          'jira.add-filter-permission','jira.delete-filter-permission',
          'jira.set-my-preference','jira.delete-my-preference',
          'jira.create-issue-link','jira.delete-issue-link','jira.upsert-remote-link',
          'jira.update-remote-link','jira.delete-remote-link','jira.delete-remote-link-by-global-id',
          'jira.delete-component','jira.merge-version','jira.move-version','jira.remove-and-swap-version',
          'jira.add-default-screen-field','jira.add-screen-tab-field','jira.remove-screen-tab-field',
          'jira.move-screen-tab-field','jira.set-screen-field-show-when-empty','jira.move-screen-tab',
          'jira.delete-board','jira.set-board-refined-velocity',
          'jira.replace-sprint','jira.delete-sprint','jira.swap-sprints','jira.unmap-sprints','jira.unmap-all-sprints',
          'jira.epic-remove-issues','jira.rank-epic','jira.rank-issues','jira.set-issue-estimation',
          'jira.upsert-version-remote-link','jira.upsert-version-remote-link-by-global-id',
          'jira.delete-version-remote-link','jira.delete-version-remote-links',
          'jira.create-project-category','jira.update-project-category','jira.delete-project-category',
          'jira.create-role','jira.update-role','jira.replace-role','jira.delete-role',
          'jira.add-role-default-actors','jira.delete-role-default-actor',
          'jira.add-project-role-actors','jira.set-project-role-actors','jira.delete-project-role-actor',
          'jira.create-permission-scheme','jira.update-permission-scheme','jira.delete-permission-scheme',
          'jira.add-permission-grant','jira.delete-permission-grant','jira.set-permission-scheme-attribute',
          'jira.create-issue-type-scheme','jira.update-issue-type-scheme','jira.delete-issue-type-scheme',
          'jira.add-issue-type-scheme-projects','jira.set-issue-type-scheme-projects',
          'jira.clear-issue-type-scheme-projects','jira.remove-issue-type-scheme-project',
          'jira.create-priority-scheme','jira.update-priority-scheme','jira.delete-priority-scheme',
          'jira.create-workflow-scheme','jira.update-workflow-scheme','jira.delete-workflow-scheme',
          'jira.create-workflow-scheme-draft','jira.update-workflow-scheme-draft','jira.delete-workflow-scheme-draft',
          'jira.set-workflow-scheme-default','jira.delete-workflow-scheme-default',
          'jira.set-workflow-scheme-draft-default','jira.delete-workflow-scheme-draft-default',
          'jira.set-workflow-scheme-issue-type','jira.delete-workflow-scheme-issue-type',
          'jira.set-workflow-scheme-draft-issue-type','jira.delete-workflow-scheme-draft-issue-type',
          'jira.set-workflow-scheme-workflow','jira.delete-workflow-scheme-workflow',
          'jira.set-workflow-scheme-draft-workflow','jira.delete-workflow-scheme-draft-workflow',
          'jira.set-application-property','jira.set-system-columns','jira.set-instance-base-url','jira.set-read-only-mode',
          'jira.upload-email-template-pack','jira.apply-email-template-pack','jira.revert-email-template-pack',
          'jira.create-group','jira.delete-group','jira.add-group-user','jira.remove-group-user',
          'jira.pin-comment','jira.notify-issue',
          'jira.request-cluster-index-snapshot','jira.delete-cluster-node','jira.mark-cluster-node-offline',
          'jira.approve-cluster-upgrade','jira.cancel-cluster-upgrade','jira.retry-cluster-upgrade','jira.start-cluster-upgrade',
          'jira.create-index-snapshot','jira.start-reindex','jira.reindex-issues','jira.process-reindex-requests','jira.run-upgrade',
          'jira.create-custom-field','jira.delete-custom-fields','jira.create-issue-type','jira.update-issue-type','jira.delete-issue-type',
          'jira.create-link-type','jira.update-link-type','jira.delete-link-type','jira.reset-link-type-order','jira.move-link-type','jira.set-terminology',
          'jira.set-application-role','jira.set-application-roles','jira.add-user-application','jira.remove-user-application',
          'jira.set-user-columns','jira.reset-user-columns',
          'jira.archive-issues','jira.delete-issue','jira.archive-issue','jira.restore-issue','jira.move-subtask',
          'jira.create-issues','jira.create-reciprocal-remote-link',
          'jira.delete-project','jira.archive-project','jira.restore-project','jira.update-project-type',
          'jira.set-project-permission-scheme','jira.set-project-priority-scheme','jira.remove-project-priority-scheme',
          'jira.create-user','jira.update-user','jira.delete-user','jira.invalidate-user-session',
          'jira.schedule-user-anonymization','jira.rerun-user-anonymization',
          'jira.upload-temporary-avatar','jira.crop-temporary-avatar',
          'jira.upload-issue-type-avatar','jira.create-issue-type-avatar',
          'jira.upload-project-avatar','jira.create-project-avatar','jira.set-project-avatar','jira.delete-project-avatar',
          'jira.upload-owned-avatar','jira.create-owned-avatar','jira.delete-owned-avatar',
          'jira.upload-user-avatar','jira.create-user-avatar','jira.set-user-avatar','jira.delete-user-avatar',
          'jira.update-myself','jira.update-my-password','jira.update-user-password',
          'jira.login','jira.logout','jira.release-websudo','jira.unlock-user-anonymization')
        AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
        OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
        AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL
        AND (outcome != 'rejected' OR protocol_outcome IS NULL)))
    ) STRICT;
    INSERT INTO chat_tool_mutations_v77 (
      invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest)
    SELECT invocation_id,chat_id,user_message_id,turn_ref,actor_id,pod_id,binding_generation,authentication_generation,
      authority_digest,action_digest,operation,source_kind,configuration_digest,server_name,tool_name,protocol_outcome,
      correlation_id,phase,outcome,http_status,created_at,updated_at,consumer_kind,coding_run_id,native_session_id,
      native_message_id,native_call_id,native_arguments_digest,native_mcp_action_digest,batch_digest
    FROM chat_tool_mutations;
    DROP TABLE chat_tool_mutations;
    ALTER TABLE chat_tool_mutations_v77 RENAME TO chat_tool_mutations;
    CREATE INDEX chat_tool_mutations_turn ON chat_tool_mutations(chat_id, turn_ref);
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase = 'dispatched' OR (phase = 'acknowledged' AND consumer_kind = 'chat');
    CREATE INDEX chat_tool_mutations_native_dispatch ON chat_tool_mutations(coding_run_id, native_session_id, server_name, tool_name, native_arguments_digest)
      WHERE consumer_kind = 'coding' AND phase = 'prepared';`,
  },
  {
    version: 78,
    // #4213: learning runs later, in passes. A message records whether memory was on when it was
    // written (every earlier message stays unmarked, so it is never learned), and a Chat records
    // how far it has been learned. The text itself stays in chat_messages only.
    sql: `ALTER TABLE chat_messages ADD COLUMN memory_learning TEXT
        CHECK (memory_learning IS NULL OR memory_learning IN ('desktop', 'voice'));
      ALTER TABLE chat_messages ADD COLUMN memory_learning_mode TEXT
        CHECK (memory_learning_mode IS NULL OR memory_learning_mode IN
          ('governed-assist', 'supervised-coding', 'autonomous-delivery'));
      CREATE INDEX idx_messages_memory_learning ON chat_messages(chat_id, timestamp)
        WHERE memory_learning IS NOT NULL;
      CREATE TABLE chat_memory_learning (
        chat_id TEXT NOT NULL PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        learned_timestamp INTEGER NOT NULL,
        learned_rowid INTEGER NOT NULL
      ) STRICT;`,
  },
  {
    version: 79,
    // #4390: completed local report exports survive restart without persisting remote authority.
    sql: `CREATE TABLE jira_report_exports (
      report_id TEXT PRIMARY KEY CHECK (length(report_id) = 36),
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      last_used_at INTEGER NOT NULL CHECK (last_used_at >= 0),
      report_digest TEXT NOT NULL CHECK (length(report_digest) = 64),
      markdown TEXT NOT NULL,
      csv TEXT NOT NULL,
      content_digest TEXT NOT NULL CHECK (length(content_digest) = 64),
      byte_count INTEGER NOT NULL CHECK (byte_count >= 256)
    ) STRICT;
    CREATE INDEX jira_report_exports_owner ON jira_report_exports(chat_id, last_used_at);`,
  },
  {
    version: 80,
    // Both Memory's pronoun context and a person's explicit forget seek preceding user rows.
    // Include unmarked users: they are a consent barrier for learning, not rows to skip.
    sql: `CREATE INDEX idx_messages_user_chat_ts ON chat_messages(chat_id, timestamp)
      WHERE role = 'user';`,
  },
  { version: 81, sql: V81_SQL, rebuildsReferencedTable: true },
  { version: 82, sql: V82_SQL, rebuildsReferencedTable: true },
  { version: 83, sql: V83_SQL },
  { version: 84, sql: V84_SQL, rebuildsReferencedTable: true },
  { version: 85, sql: V85_SQL },
  { version: 86, sql: V86_SQL },
  {
    version: 87,
    // Recover preview builds' GitHub binding without adding a field to the released Jira state.
    sql: `ALTER TABLE chats ADD COLUMN github_pod_state_json TEXT;
      UPDATE chats
      SET github_pod_state_json = json_extract(jira_state_json, '$.github'),
          jira_state_json = json_remove(jira_state_json, '$.github')
      WHERE CASE WHEN json_valid(jira_state_json)
        THEN json_type(jira_state_json, '$.github') = 'object' ELSE FALSE END;`,
  },
  {
    version: 88,
    // Historical fingerprint used by earlier GitHub review preview builds.
    sql: `ALTER TABLE chat_tool_mutations ADD COLUMN github_review_history_fingerprint TEXT
      CHECK (github_review_history_fingerprint IS NULL OR
        (length(github_review_history_fingerprint) BETWEEN 66 AND 81 AND github_review_history_fingerprint NOT GLOB '*[^0-9a-f:]*'));`,
  },
  {
    version: 89,
    // A native creation acknowledgement binds the exact receipt to its dispatch. A history
    // fingerprint cannot establish which client made a concurrent write.
    sql: `ALTER TABLE chat_tool_mutations DROP COLUMN github_review_history_fingerprint;
      ALTER TABLE chat_tool_mutations ADD COLUMN github_native_effect_id INTEGER
        CHECK (github_native_effect_id IS NULL OR github_native_effect_id BETWEEN 1 AND 9007199254740991);`,
  },
  {
    version: 90,
    // Keep provider-specific receipt data with the owning invocation and preserve the shared
    // journal shape. Retain acknowledgements already saved by V89 installations.
    sql: `CREATE TABLE chat_tool_github_receipts (
      invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_tool_mutations(invocation_id) ON DELETE CASCADE,
      native_effect_id INTEGER NOT NULL CHECK (native_effect_id BETWEEN 1 AND 9007199254740991)
    ) STRICT;
    INSERT INTO chat_tool_github_receipts (invocation_id, native_effect_id)
      SELECT invocation_id, github_native_effect_id FROM chat_tool_mutations
      WHERE github_native_effect_id IS NOT NULL AND source_kind = 'configured-mcp'
        AND server_name = 'keiko-github' AND protocol_outcome = 'success';
    ALTER TABLE chat_tool_mutations DROP COLUMN github_native_effect_id;`,
  },
  {
    version: GROUNDED_MEMORY_PURGE_SCHEMA_VERSION,
    // #4215: a grounded answer is no longer stored with the memory result of its turn. Remove what
    // rows written before this version already hold. The one new table records a scrub of the
    // store files that is still owed, so a later open can finish it.
    sql: PENDING_SCRUBS_TABLE_SQL,
    applyDeferred: (db, activityLog): (() => void) => {
      const result = beginGroundedMemoryPurge(db);
      return (): void => {
        finishGroundedMemoryPurge(db, result, activityLog);
      };
    },
  },
  {
    version: 92,
    // Archive a completed attempt and its private receipt together when a later turn repeats it.
    sql: `ALTER TABLE chat_tool_github_receipts RENAME TO chat_tool_github_receipts_v90;
      CREATE TABLE chat_tool_github_receipts (
        invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_tool_mutations(invocation_id) ON DELETE CASCADE ON UPDATE CASCADE,
        native_effect_id INTEGER NOT NULL CHECK (native_effect_id BETWEEN 1 AND 9007199254740991),
        native_resource_number INTEGER CHECK (native_resource_number IS NULL OR native_resource_number BETWEEN 1 AND 9007199254740991)
      ) STRICT;
      INSERT INTO chat_tool_github_receipts (invocation_id, native_effect_id)
        SELECT invocation_id, native_effect_id FROM chat_tool_github_receipts_v90;
      DROP TABLE chat_tool_github_receipts_v90;`,
  },
  {
    version: 93,
    // #4214: keep a closed origin on new learning marks. Earlier chat rows and vault records
    // are preserved. A missing origin on a historical mark is allowed.
    sql: `ALTER TABLE chat_messages ADD COLUMN memory_learning_source TEXT
      CHECK (memory_learning_source IS NULL OR memory_learning_source IN (
        'plain', 'knowledge-pod', 'connected-folder', 'hybrid', 'tool', 'attachment',
        'voice', 'coding', 'editor-context', 'git-description', 'workflow'
      ));`,
  },
  {
    version: 94,
    // #4214: the person's switch and a durable block on pending learning. Keep the mark so a
    // pending forget can still be replayed. Existing rows and preferences keep their values.
    sql: `CREATE TABLE memory_person_setting (
      id TEXT PRIMARY KEY NOT NULL CHECK (id = 'person'),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
    ) STRICT;
    ALTER TABLE chat_messages ADD COLUMN memory_learning_suppressed INTEGER NOT NULL DEFAULT 0
      CHECK (memory_learning_suppressed IN (0, 1));`,
  },
  {
    version: 95,
    // Owner decision 2026-12-12: parallel Coding Workbenches. Each Workbench slot beyond the first
    // keeps its own content-free active-workspace pointer; slot 0 stays the V8 singleton row.
    sql: `CREATE TABLE task_workspace_slot_pointer (
      slot          INTEGER NOT NULL PRIMARY KEY CHECK (slot BETWEEN 1 AND 15),
      workspace_id  TEXT NOT NULL,
      set_by        TEXT NOT NULL,
      set_at        TEXT NOT NULL,
      updated_at    TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES task_workspace_instances(workspace_id) ON DELETE CASCADE
    ) STRICT;
    -- One live run per Workbench slot instead of one per process. Rows written before V95 belong to
    -- slot 0, the Workbench that existed then.
    DROP INDEX uniq_coding_runtime_active_slot;
    ALTER TABLE coding_runtime_snapshots ADD COLUMN workbench_slot INTEGER NOT NULL DEFAULT 0
      CHECK (workbench_slot BETWEEN 0 AND 15);
    CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
      ON coding_runtime_snapshots(workbench_slot)
      WHERE terminal_at IS NULL;`,
  },
  {
    version: 96,
    // #4682: bind a run to the workspace it was admitted against. The Workbench's
    // selection can change; it provides no evidence of an older run's workspace id.
    // Keep this opaque reference even after the workspace is removed.
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN workspace_id TEXT
      CHECK (workspace_id IS NULL OR length(workspace_id) BETWEEN 1 AND 128);`,
    apply: backfillCodingRunWorkspaceIds,
  },
  { version: 97, sql: V97_SQL, rebuildsReferencedTable: true },
  {
    version: 98,
    // #4698 R6: the consent a run was admitted with (Project Memory, Pods, scopes, MCP servers),
    // frozen at admission so a recovery Retry inherits it. Rows written before stay NULL.
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN start_selection TEXT
      CHECK (start_selection IS NULL OR (json_valid(start_selection) AND length(start_selection) <= 65536));`,
  },
  {
    version: 99,
    // #4698 lab audit: the mode a run was last allowed (a Resume may narrow it), durable so a
    // Retry and a scheduled wake after a restart never start broader. Rows written before stay
    // NULL; they prove no granted mode, so `lastAllowedCodingRunMode` caps them at governed-assist.
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN allowed_mode TEXT
      CHECK (allowed_mode IS NULL OR allowed_mode IN ('governed-assist', 'supervised-coding', 'autonomous-delivery'));`,
  },
  {
    version: 100,
    // #4698 review: the configured MCP servers a run admitted, as name and definition digest, so a
    // Retry refuses a server changed under the same name. Rows written before stay NULL.
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN admitted_identities TEXT
      CHECK (admitted_identities IS NULL OR (json_valid(admitted_identities) AND length(admitted_identities) <= 65536));`,
  },
  {
    version: 101,
    // #4698 review: a person's named Forget is kept for the learning pass whatever the memory switch
    // said when they wrote it, so the pass can erase a pending fact it names before storing it.
    // Written before, the flag stays at 0 until v105 checks the pending admission marks.
    sql: `ALTER TABLE chat_messages ADD COLUMN memory_learning_erasure INTEGER NOT NULL DEFAULT 0
      CHECK (memory_learning_erasure IN (0, 1));`,
  },
  {
    version: FRESH_SESSION_REASON_SCHEMA_VERSION,
    // #4698 review: why a run that asked to continue its task's session works in a fresh one,
    // written only once that fresh session exists, so the notice survives a restart and stays with
    // the run's own row. Rows written before stay NULL.
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN fresh_session_reason TEXT
      CHECK (fresh_session_reason IS NULL OR fresh_session_reason IN ('previous-session-not-kept', 'runtime-changed', 'workspace-changed', 'previous-session-unusable', 'memory-changed', 'model-keeps-no-history'));`,
  },
  {
    version: WAKE_FENCE_REASON_SCHEMA_VERSION,
    // Preserve all v102 reasons and the existing run custody while admitting the Wake fence.
    sql: `ALTER TABLE coding_runtime_snapshots RENAME COLUMN fresh_session_reason TO fresh_session_reason_v102;
      ${ADD_WAKE_FENCE_REASON_COLUMN_SQL}
      UPDATE coding_runtime_snapshots
        SET fresh_session_reason = fresh_session_reason_v102
        WHERE fresh_session_reason_v102 IS NOT NULL;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN fresh_session_reason_v102;`,
  },
  {
    version: 104,
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN fresh_history_dispatched INTEGER NOT NULL DEFAULT 0
      CHECK (fresh_history_dispatched = 0 OR (fresh_history_dispatched = 1 AND fresh_session_reason IS NOT NULL));`,
  },
  // Backfill the existing erasure flag after V101, even in databases already upgraded past it.
  { version: 105, sql: "", apply: backfillPendingMemoryLearningErasures },
  { version: 106, sql: V106_SQL, rebuildsReferencedTable: true },
  {
    version: 107,
    // Older settlements have no issue binding. Never infer one from a later search.
    sql: `CREATE TABLE chat_tool_jira_draft_receipts (
      invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_tool_mutations(invocation_id) ON DELETE CASCADE,
      issue_key TEXT NOT NULL CHECK (length(issue_key) BETWEEN 1 AND 128 AND issue_key NOT GLOB '*[^A-Za-z0-9._~-]*'),
      issue_id TEXT NOT NULL CHECK (length(issue_id) BETWEEN 1 AND 32 AND issue_id NOT GLOB '*[^0-9]*')
    ) STRICT;`,
  },
  {
    version: 108,
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN process_guard_unavailable INTEGER NOT NULL DEFAULT 0
      CHECK (process_guard_unavailable IN (0, 1));`,
  },
  {
    version: 109,
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN windows_process_tracking INTEGER NOT NULL DEFAULT 0
      CHECK (windows_process_tracking = 0 OR (windows_process_tracking = 1 AND process_guard_unavailable = 1));`,
  },
  { version: 110, sql: V110_SQL, rebuildsReferencedTable: true },
  {
    version: 111,
    sql: `CREATE TABLE coding_patch_cleanup (
      position INTEGER PRIMARY KEY,
      token TEXT UNIQUE NOT NULL CHECK (length(token) = 36),
      scope TEXT NOT NULL CHECK (length(scope) = 64),
      identity_digest TEXT NOT NULL CHECK (length(identity_digest) = 64),
      content_digest TEXT NOT NULL CHECK (length(content_digest) = 64)
    ) STRICT;
    CREATE INDEX coding_patch_cleanup_scope ON coding_patch_cleanup(scope);`,
  },
  {
    version: 112,
    sql: `ALTER TABLE coding_patch_cleanup RENAME COLUMN token TO cleanup_id;
    ${WORKBENCH_RECOVERY_SQL}
    ${WINDOWS_PATCH_INTENTS_SQL}`,
  },
  {
    version: WORKSPACE_SLOT_PLACE_SCHEMA_VERSION,
    sql: WORKSPACE_SLOT_PLACE_SQL,
    applyDeferred: (db, activityLog): (() => void) => {
      const recorded = settleWorkspaceSlotPlaces(db);
      return (): void => {
        logWorkspaceSlotPlaces(recorded, activityLog);
      };
    },
  },
  {
    version: 114,
    // Which images were sent with a user turn: descriptors with their name, never their bytes.
    sql: "ALTER TABLE chat_messages ADD COLUMN turn_images_json TEXT;",
  },
  {
    version: 115,
    // FU-1221-08.1: a Build run that succeeded without one tool call says so in its stored result.
    sql: `ALTER TABLE coding_runtime_snapshots ADD COLUMN no_tools_used INTEGER
      CHECK (no_tools_used IS NULL OR no_tools_used = 1);`,
  },
  {
    // Keyed by the content-free repository id. No row means Keiko's sandbox, so nothing is seeded.
    // `project_path` names the registered project the choice was made for and ends with;
    // `folder_identity` is the digest of the folder itself, the only one the choice counts for.
    version: 116,
    sql: `CREATE TABLE windows_run_choice (
      repository_id TEXT PRIMARY KEY NOT NULL
        CHECK (length(repository_id) > 0 AND length(repository_id) <= 128),
      project_path TEXT NOT NULL CHECK (length(project_path) > 0),
      folder_identity TEXT CHECK (length(folder_identity) = 64),
      standalone INTEGER NOT NULL DEFAULT 0
        CHECK (standalone = 0 OR (standalone = 1 AND folder_identity IS NOT NULL)),
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      updated_at TEXT NOT NULL
    ) STRICT;
    ALTER TABLE coding_runtime_snapshots ADD COLUMN windows_sandbox_declined INTEGER NOT NULL DEFAULT 0
      CHECK (windows_sandbox_declined = 0 OR (windows_sandbox_declined = 1 AND process_guard_unavailable = 1));`,
  },
  {
    version: 117,
    sql: `ALTER TABLE chat_drafts ADD COLUMN composer_write_id TEXT;
    ALTER TABLE chat_drafts ADD COLUMN retained_chars INTEGER;
    ALTER TABLE chat_messages ADD COLUMN composer_write_id TEXT;
    ALTER TABLE chat_messages ADD COLUMN composer_revision INTEGER;
    CREATE INDEX chat_messages_composer_write ON chat_messages(chat_id, composer_write_id)
      WHERE composer_write_id IS NOT NULL AND role = 'user';
    CREATE INDEX chat_messages_composer_revision ON chat_messages(chat_id, composer_revision)
      WHERE composer_revision IS NOT NULL AND role = 'user';
    CREATE TABLE chat_draft_fallbacks (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      PRIMARY KEY(chat_id, message_id)
    ) STRICT;`,
  },
  { version: 118, sql: ASK_HUMAN_SCHEMA_SQL },
  {
    version: 119,
    // These outlive history deletion. A lost session cannot certify process termination.
    sql: `CREATE TABLE coding_native_checks (
      checkout_digest TEXT NOT NULL CHECK (length(checkout_digest) = 64),
      reservation TEXT NOT NULL CHECK (length(reservation) = 36),
      run_id TEXT NOT NULL CHECK (length(run_id) BETWEEN 1 AND 256),
      host_uptime INTEGER NOT NULL CHECK (host_uptime >= 0),
      boot_digest TEXT CHECK (boot_digest IS NULL OR length(boot_digest) = 64),
      PRIMARY KEY (checkout_digest, reservation)
    ) STRICT, WITHOUT ROWID;`,
  },
  {
    version: 120,
    // Existing checks have no trusted process instance. Preserve their original recovery rules.
    sql: `ALTER TABLE coding_native_checks ADD COLUMN owner_pid INTEGER;
      ALTER TABLE coding_native_checks ADD COLUMN owner_started TEXT;
      ALTER TABLE coding_native_checks ADD COLUMN owner_unique TEXT;
      ${HISTORY_MESSAGE_INDEX_SQL}`,
  },
  {
    version: 121,
    // Older summaries can include tool payloads. The existing revision trigger retires only
    // derived context. Stored messages, exchanges and visible answers keep their original bytes.
    sql: `UPDATE chats SET history_revision = history_revision + 1
      WHERE id IN (SELECT chat_id FROM chat_messages WHERE tool_transcript_json IS NOT NULL);`,
  },
];

function backfillCodingRunWorkspaceIds(db: DatabaseSync): void {
  const runs = db.prepare("SELECT run_id, binding_digest FROM coding_runtime_snapshots").all() as {
    run_id: string;
    binding_digest: string;
  }[];
  if (runs.length === 0) return;
  const needed = new Set(runs.map((run) => run.binding_digest));
  const matches = new Map<string, string>();
  const workspaces = db.prepare("SELECT workspace_id FROM task_workspace_instances");
  for (const { workspace_id } of workspaces.iterate()) {
    if (
      typeof workspace_id !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(workspace_id)
    )
      continue;
    // V95's durable binding digest was computed from the workspace id at admission.
    const digest = createHash("sha256").update(workspace_id).digest("hex");
    if (needed.has(digest)) matches.set(digest, workspace_id);
  }
  const bind = db.prepare("UPDATE coding_runtime_snapshots SET workspace_id = ? WHERE run_id = ?");
  for (const run of runs) {
    const workspaceId = matches.get(run.binding_digest);
    if (workspaceId !== undefined) bind.run(workspaceId, run.run_id);
  }
}

function currentUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

function setUserVersion(db: DatabaseSync, v: number): void {
  // user_version cannot be parameterized; v is a server-controlled integer constant from MIGRATIONS.
  db.exec(`PRAGMA user_version = ${String(v)}`);
}

function planPendingMigrations(db: DatabaseSync, start: number): readonly Migration[] {
  const pending = MIGRATIONS.filter(({ version }) => version > start);
  if (start === 112) {
    const preview = [
      needsPreviewRecovery(db) ? WORKBENCH_RECOVERY_SQL : "",
      needsPreviewCleanupIntents(db) ? WINDOWS_PATCH_INTENTS_SQL : "",
    ].filter(Boolean);
    if (preview.length > 0) return [{ version: 112, sql: preview.join("\n") }, ...pending];
  }
  if (start === 120 && needsHistoryMessageIndex(db)) {
    return [{ version: 120, sql: HISTORY_MESSAGE_INDEX_SQL }, ...pending];
  }
  if (start >= FRESH_SESSION_REASON_SCHEMA_VERSION) return pending;
  // When both steps are pending, no database has committed the old column. Add the final
  // constraint once without a rename, row copy, or drop in the same migration transaction.
  return pending
    .filter(({ version }) => version !== FRESH_SESSION_REASON_SCHEMA_VERSION)
    .map((migration) =>
      migration.version === WAKE_FENCE_REASON_SCHEMA_VERSION
        ? { ...migration, sql: ADD_WAKE_FENCE_REASON_COLUMN_SQL }
        : migration,
    );
}

function ensureChatAnswerChunks(db: DatabaseSync): void {
  // Reserve room for the terminal rows and their indexes with the first chunk.
  // Updating the pending question can rewrite all its overflow pages before
  // SQLite frees the old ones, even though its status gets shorter.
  // Upgrade the original unconditional cleanup trigger once, before installing
  // the reserve. Terminal history can now refer to chunks left in place.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'chat_answer_reserve'").get())
    db.exec("DROP TRIGGER IF EXISTS clear_chat_answer_chunks");
  db.exec(`CREATE TABLE IF NOT EXISTS chat_answer_chunks (
      user_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      content TEXT NOT NULL,
      PRIMARY KEY (user_id, sequence)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS chat_answer_reserve (
      user_id TEXT PRIMARY KEY NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence = 0),
      space BLOB NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS release_chat_answer_space AFTER DELETE ON chat_answer_chunks
      WHEN OLD.sequence = 0
      BEGIN DELETE FROM chat_answer_reserve WHERE user_id = OLD.user_id; END;
    CREATE TRIGGER IF NOT EXISTS reserve_chat_answer_space AFTER INSERT ON chat_answer_chunks
      WHEN NEW.sequence = 0
      BEGIN
        INSERT INTO chat_answer_reserve VALUES (NEW.user_id, 0,
          zeroblob(8 * (SELECT page_size FROM pragma_page_size) +
            (SELECT octet_length(content) FROM chat_messages WHERE id = NEW.user_id)));
      END;
    CREATE TRIGGER IF NOT EXISTS clear_chat_answer_chunks AFTER UPDATE OF client_turn_state ON chat_messages
      WHEN OLD.role = 'user' AND OLD.client_turn_state = 'pending'
        AND NEW.client_turn_state IS NOT 'pending'
        AND NOT EXISTS (SELECT 1 FROM chat_messages
          WHERE id = 'interrupted-' || OLD.id AND chat_id = OLD.chat_id
            AND role = 'assistant' AND content = '…' AND client_turn_state = NEW.client_turn_state)
      BEGIN DELETE FROM chat_answer_chunks WHERE user_id = OLD.id; END;`);
}

// Applies pending migrations inside a single transaction. Throws (and rolls back) on any failure.
export function runMigrations(db: DatabaseSync, activityLog?: ServerLogSink): void {
  const start = currentUserVersion(db);
  if (start > SCHEMA_VERSION) {
    throw new UiStoreSchemaVersionError(start, SCHEMA_VERSION);
  }
  const pending = planPendingMigrations(db, start);
  // Wrap the caller's sink so any migration write that throws is best-effort — a failing sink
  // must not roll back a schema migration that already ran. The `store.opened` event has this
  // same "fail-closed on database, best-effort on sink" contract in `emitUiStoreOpenedEvent`;
  // apply the same guarantee to every migration event so `openNodeUiDatabase(path, sink)` still
  // returns a working database when `sink.write` throws.
  const safeLog: ServerLogSink | undefined =
    activityLog === undefined
      ? undefined
      : {
          write: (event): void => {
            try {
              activityLog.write(event);
            } catch {
              // See emitUiStoreOpenedEvent: the process warning channel is the last one there is,
              // and a report beyond that does not exist. A throwing sink is a caller defect that
              // must not break schema evolution.
            }
          },
        };
  if (pending.length > 0) {
    const upgrade = (): void => {
      applyPending(db, pending, safeLog);
    };
    if (start > 0) duringDataUpgrade(upgrade);
    else upgrade();
  }
  ensureChatCutAnswersTable(db);
  ensureChatAnswerChunks(db);
  if (start >= LEGACY_MANIFEST_BACKFILL_SCHEMA_VERSION) repairOrphanWorkspaceManifests(db, safeLog);
  // The open that migrates to the purge version scrubs the store files itself. Every later open
  // finishes a scrub that one still owes.
  if (start >= GROUNDED_MEMORY_PURGE_SCHEMA_VERSION) resumeGroundedMemoryScrub(db, safeLog);
}

function applyPending(
  db: DatabaseSync,
  pending: readonly Migration[],
  safeLog: ServerLogSink | undefined,
): void {
  const rebuilds = pending.some((m) => m.rebuildsReferencedTable === true);
  // What the store already violates before anything changes: a rebuild must not add to it.
  const violationsBefore = rebuilds ? foreignKeyViolationCounts(db) : undefined;
  if (!rebuilds || !foreignKeysEnabled(db)) {
    applyInTransaction(db, pending, safeLog, violationsBefore);
    return;
  }
  // The pragma is a no-op inside a transaction, so it is switched around the whole transaction.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    applyInTransaction(db, pending, safeLog, violationsBefore);
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function applyInTransaction(
  db: DatabaseSync,
  pending: readonly Migration[],
  safeLog: ServerLogSink | undefined,
  violationsBefore: ForeignKeyViolationCounts | undefined,
): void {
  db.exec("BEGIN");
  const afterCommit: (() => void)[] = [];
  try {
    for (const m of pending) {
      db.exec(m.sql);
      m.apply?.(db, safeLog);
      const deferred = m.applyDeferred?.(db, safeLog);
      if (deferred !== undefined) afterCommit.push(deferred);
      setUserVersion(db, m.version);
    }
    if (violationsBefore !== undefined) assertNoNewForeignKeyViolations(db, violationsBefore);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  for (const run of afterCommit) run();
}

function foreignKeysEnabled(db: DatabaseSync): boolean {
  const row = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
  return row?.foreign_keys === 1;
}

/** Foreign-key violations by child table, parent table and constraint; rowids are left out. */
type ForeignKeyViolationCounts = ReadonlyMap<string, number>;

interface ForeignKeyViolationRow {
  readonly table?: string | null;
  readonly parent?: string | null;
  readonly fkid?: number | null;
}

// Counted per constraint, not per row: a rebuild renumbers the rowids of the rebuilt table, so a
// row that already violated a constraint would otherwise look like a new violation.
function foreignKeyViolationCounts(db: DatabaseSync): ForeignKeyViolationCounts {
  const counts = new Map<string, number>();
  const rows = db.prepare("PRAGMA foreign_key_check").all() as readonly ForeignKeyViolationRow[];
  for (const row of rows) {
    const key = `${String(row.table)}\u0000${String(row.parent)}\u0000${String(row.fkid)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

// A rebuild must not break a reference. A violation the store carried before (a row written while
// its constraint was not yet enforced) is not this migration's doing and must not keep Keiko from
// starting, so only an increase refuses the migration.
function assertNoNewForeignKeyViolations(
  db: DatabaseSync,
  before: ForeignKeyViolationCounts,
): void {
  for (const [key, count] of foreignKeyViolationCounts(db)) {
    if (count > (before.get(key) ?? 0)) {
      throw new Error("ui-store-migration-foreign-key-violation");
    }
  }
}
