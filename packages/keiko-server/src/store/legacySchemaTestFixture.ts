import { CHAT_HISTORY_SEARCH_SCHEMA, DROP_CHAT_HISTORY_SEARCH } from "./chatHistorySearchSchema.js";
import type { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, SCHEMA_VERSION } from "./schema.js";

const V13_SCHEMA_VERSION = 13;
const RELATIONSHIP_ENDPOINT_KINDS = `'memory','capsule','capsule-set','workflow-run','evidence-run',
  'workspace-path','chat','tool','patch-proposal','agent','connector','data-source','skill','mcp-tool'`;
const RELATIONSHIP_LIFECYCLES = `'draft','active','archived','superseded','revoked','blocked','stale'`;

function userVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

interface VersionRollback {
  readonly version: number;
  readonly sql: string;
}

// One rollback fragment per structural forward migration since V13, undoing what that
// migration's own `V<n>_SQL` in schema.ts added to reach it — never more, never less — so a rewind
// can stop at any intermediate version and leave every earlier version's data and shape untouched.
// Declared newest-first (descending): dropping the newest objects before older ones is always safe
// against a live FOREIGN KEY (mirrors the drop order every individual `V<n>_SQL` table rebuild
// already uses), while the reverse is not. `restoreV13SchemaFixture` and `rewindSchemaFixture`
// both compose from this ONE list — neither restates a migration's DDL of its own, and a future
// migration is covered the moment its own rollback fragment is appended here.
//
// V105 backfills the existing erasure flag. To test its migration, seed the historical admission
// before reopening the fixture. The v101 rollback below removes the flag for a pre-v101 fixture.
// V48 only conservatively repairs mutation outcomes; no structural rollback applies. V57 only
// widens the journal operation CHECK (no column added), as does V62 for project/Agile writes;
// V63 admits component/version metadata writes, V64 comment updates, and V65 worklog/watch/vote
// operations without a structural change. A rewind keeps
// the wider table; these rebuilds preserve the existing V58 batch digest.
// V20/V30/V33/V37/V40 have no fragments: they only widen a `failure_code` CHECK on
// `coding_runtime_snapshots` (no column added), so there is nothing to structurally undo at fixture
// granularity.
const ROLLBACKS: readonly VersionRollback[] = [
  {
    version: 120,
    sql: `DROP INDEX idx_coding_history_bindings_message;
      ALTER TABLE coding_native_checks DROP COLUMN owner_unique;
      ALTER TABLE coding_native_checks DROP COLUMN owner_started;
      ALTER TABLE coding_native_checks DROP COLUMN owner_pid;`,
  },
  { version: 119, sql: "DROP TABLE coding_native_checks;" },
  {
    version: 118,
    sql: `DROP TABLE ask_human_workbench;
      DROP TABLE ask_human_restart;
      DROP TABLE ask_human_context;
      DROP TABLE ask_human_requests;
      DROP TABLE ask_human_runs;
      DROP TABLE ask_human_settings;`,
  },
  {
    version: 117,
    sql: `DROP TABLE chat_draft_fallbacks;
      DROP INDEX chat_messages_composer_revision;
      DROP INDEX chat_messages_composer_write;
      ALTER TABLE chat_messages DROP COLUMN composer_revision;
      ALTER TABLE chat_messages DROP COLUMN composer_write_id;
      ALTER TABLE chat_drafts DROP COLUMN retained_chars;
      ALTER TABLE chat_drafts DROP COLUMN composer_write_id;`,
  },
  {
    version: 116,
    sql: `ALTER TABLE coding_runtime_snapshots DROP COLUMN windows_sandbox_declined;
          DROP TABLE windows_run_choice;`,
  },
  { version: 115, sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN no_tools_used;" },
  { version: 114, sql: "ALTER TABLE chat_messages DROP COLUMN turn_images_json;" },
  { version: 113, sql: "DROP TABLE task_workspace_slot_place;" },
  {
    version: 112,
    sql: `DROP TRIGGER coding_windows_pending_recovery;
          DROP TABLE coding_windows_runtime_recovery;
          DROP TABLE coding_patch_cleanup_intents;
          ALTER TABLE coding_runtime_snapshots DROP COLUMN rollback_incomplete;
          ALTER TABLE coding_patch_cleanup RENAME COLUMN cleanup_id TO token;`,
  },
  { version: 111, sql: "DROP TABLE coding_patch_cleanup;" },
  {
    version: 109,
    sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN windows_process_tracking;",
  },
  {
    version: 108,
    sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN process_guard_unavailable;",
  },
  { version: 107, sql: "DROP TABLE chat_tool_jira_draft_receipts;" },
  {
    version: 104,
    sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN fresh_history_dispatched;",
  },
  {
    version: 102,
    sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN fresh_session_reason;",
  },
  {
    version: 101,
    sql: "ALTER TABLE chat_messages DROP COLUMN memory_learning_erasure;",
  },
  {
    version: 100,
    sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN admitted_identities;",
  },
  {
    version: 99,
    sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN allowed_mode;",
  },
  {
    version: 96,
    sql: "ALTER TABLE coding_runtime_snapshots DROP COLUMN workspace_id;",
  },
  {
    version: 95,
    sql: `DROP TABLE task_workspace_slot_pointer;
      DROP INDEX uniq_coding_runtime_active_slot;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN workbench_slot;
      CREATE UNIQUE INDEX uniq_coding_runtime_active_slot
        ON coding_runtime_snapshots((1))
        WHERE terminal_at IS NULL;`,
  },
  {
    version: 94,
    sql: "ALTER TABLE chat_messages DROP COLUMN memory_learning_suppressed; DROP TABLE memory_person_setting;",
  },
  { version: 93, sql: "ALTER TABLE chat_messages DROP COLUMN memory_learning_source;" },
  {
    version: 92,
    sql: `ALTER TABLE chat_tool_github_receipts RENAME TO chat_tool_github_receipts_new;
      CREATE TABLE chat_tool_github_receipts (
        invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_tool_mutations(invocation_id) ON DELETE CASCADE,
        native_effect_id INTEGER NOT NULL CHECK (native_effect_id BETWEEN 1 AND 9007199254740991)
      ) STRICT;
      INSERT INTO chat_tool_github_receipts (invocation_id, native_effect_id)
        SELECT invocation_id, native_effect_id FROM chat_tool_github_receipts_new;
      DROP TABLE chat_tool_github_receipts_new;`,
  },
  // V91 removes the memory result from stored grounded answers (#4215); its one table records a
  // scrub of the store files that is still owed.
  { version: 91, sql: "DROP TABLE store_pending_scrubs;" },
  {
    version: 90,
    sql: `ALTER TABLE chat_tool_mutations ADD COLUMN github_native_effect_id INTEGER
      CHECK (github_native_effect_id IS NULL OR github_native_effect_id BETWEEN 1 AND 9007199254740991);
      UPDATE chat_tool_mutations SET github_native_effect_id = (
        SELECT native_effect_id FROM chat_tool_github_receipts
        WHERE chat_tool_github_receipts.invocation_id = chat_tool_mutations.invocation_id
      );
      DROP TABLE chat_tool_github_receipts;`,
  },
  {
    version: 89,
    sql: `ALTER TABLE chat_tool_mutations DROP COLUMN github_native_effect_id;
      ${migrationSql(88)}`,
  },
  {
    version: 88,
    sql: "ALTER TABLE chat_tool_mutations DROP COLUMN github_review_history_fingerprint;",
  },
  { version: 87, sql: "ALTER TABLE chats DROP COLUMN github_pod_state_json;" },
  { version: 80, sql: "DROP INDEX idx_messages_user_chat_ts;" },
  { version: 79, sql: "DROP TABLE jira_report_exports;" },
  {
    version: 62,
    sql: `DROP TABLE chat_memory_learning; DROP INDEX idx_messages_memory_learning;
    ALTER TABLE chat_messages DROP COLUMN memory_learning_mode;
    ALTER TABLE chat_messages DROP COLUMN memory_learning;`,
  },
  { version: 61, sql: "DROP INDEX idx_coding_runtime_predecessor;" },
  { version: 60, sql: "DROP TABLE coding_workbench_drafts;" },
  {
    version: 59,
    sql: `${DROP_CHAT_HISTORY_SEARCH} DROP VIEW chat_history_search_source; ALTER TABLE chat_messages DROP COLUMN document_context_json; ${CHAT_HISTORY_SEARCH_SCHEMA}`,
  },
  {
    version: 56,
    sql: `DROP TRIGGER chat_history_search_insert;
    DROP TRIGGER chat_history_search_delete;
    DROP TRIGGER chat_history_search_update;
    DROP TABLE chat_history_words;
    DROP TABLE chat_history_fragments;`,
  },
  {
    version: 55,
    sql: `DROP TRIGGER chat_history_revision_late_completion;
    DROP TRIGGER chat_continuity_revision_invalidated;
    DROP TABLE chat_continuity_checkpoints;`,
  },
  {
    version: 54,
    sql: `ALTER TABLE chat_tool_mutations DROP COLUMN native_mcp_action_digest;
    DROP INDEX chat_tool_mutations_active;
    CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
      WHERE phase IN ('dispatched','acknowledged');`,
  },
  {
    version: 53,
    sql: `DROP INDEX chat_tool_mutations_native_dispatch;
    ALTER TABLE chat_tool_mutations DROP COLUMN native_arguments_digest;
    ALTER TABLE chat_tool_mutations DROP COLUMN native_call_id;
    ALTER TABLE chat_tool_mutations DROP COLUMN native_message_id;
    ALTER TABLE chat_tool_mutations DROP COLUMN native_session_id;
    ALTER TABLE chat_tool_mutations DROP COLUMN coding_run_id;
    ALTER TABLE chat_tool_mutations DROP COLUMN consumer_kind;
    ALTER TABLE coding_history_runs DROP COLUMN active_user_message_id;
    ALTER TABLE coding_history_runs DROP COLUMN active_native_turn_ref;`,
  },
  { version: 51, sql: "DROP TABLE chat_tool_read_grants;" },
  {
    version: 50,
    sql: "DROP TRIGGER chat_tool_transcript_revision; ALTER TABLE chat_messages DROP COLUMN tool_transcript_json;",
  },
  { version: 49, sql: "ALTER TABLE chats DROP COLUMN jira_state_json;" },
  { version: 47, sql: "DROP TABLE chat_tool_mutations;" },
  { version: 46, sql: "DROP TABLE chat_creation_intents;" },
  { version: 45, sql: "DROP TABLE browser_approvals; DROP TABLE browser_approval_installation;" },
  { version: 44, sql: "DROP TABLE chat_drafts;" },
  {
    version: 43,
    sql: "DROP TABLE markdown_skill_turn_bindings; DROP TABLE markdown_skill_selections;",
  },
  { version: 42, sql: "DROP TABLE markdown_skill_revisions; DROP TABLE markdown_skills;" },
  {
    version: 39,
    sql: `
      DROP TRIGGER chat_history_revision_update;
      DROP TRIGGER chat_history_revision_backdated_insert;
      DROP TRIGGER chat_history_revision_delete;
      ALTER TABLE chats DROP COLUMN history_revision;
    `,
  },
  {
    version: 38,
    sql: `ALTER TABLE task_workspace_instances DROP COLUMN execution_location;`,
  },
  {
    version: 35,
    sql: `
      DROP TABLE coding_history_message_bindings;
      DROP TABLE coding_history_runs;
      DROP TABLE coding_history_tasks;
    `,
  },
  {
    version: 34,
    sql: `ALTER TABLE coding_runtime_snapshots DROP COLUMN pause_reason;`,
  },
  { version: 32, sql: `DROP TABLE git_journey_outcomes;\n${migrationSql(27)}` },
  {
    version: 31,
    sql: `ALTER TABLE coding_runtime_description_jobs DROP COLUMN generation_binding;`,
  },
  { version: 29, sql: `DROP TABLE coding_runtime_description_jobs;` },
  {
    version: 28,
    sql: `
      ALTER TABLE chats DROP COLUMN git_change_scope_json;
      ALTER TABLE relationships RENAME TO relationships_v28;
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
          AND lifecycle IN (${RELATIONSHIP_LIFECYCLES})
          AND scope_kind IN ('user','workspace','project','workflow','global')
          AND source_kind IN (${RELATIONSHIP_ENDPOINT_KINDS})
          AND target_kind IN (${RELATIONSHIP_ENDPOINT_KINDS})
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
      FROM relationships_v28;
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
      CREATE TABLE relationship_lifecycle_history_v13 (
        id              TEXT NOT NULL PRIMARY KEY,
        relationship_id TEXT NOT NULL REFERENCES relationships(id) ON DELETE CASCADE,
        from_state      TEXT NOT NULL,
        to_state        TEXT NOT NULL,
        occurred_at     INTEGER NOT NULL,
        summary         TEXT,
        CHECK (
          from_state IN (${RELATIONSHIP_LIFECYCLES})
          AND to_state IN (${RELATIONSHIP_LIFECYCLES})
          AND occurred_at >= 0
          AND (summary IS NULL OR length(summary) <= 240)
        )
      ) STRICT;
      INSERT INTO relationship_lifecycle_history_v13 (
        id, relationship_id, from_state, to_state, occurred_at, summary
      )
      SELECT id, relationship_id, from_state, to_state, occurred_at, summary
      FROM relationship_lifecycle_history;
      DROP TABLE relationship_lifecycle_history;
      ALTER TABLE relationship_lifecycle_history_v13 RENAME TO relationship_lifecycle_history;
      CREATE INDEX idx_relationship_lifecycle_relationship
        ON relationship_lifecycle_history(relationship_id, occurred_at);
      DROP TABLE relationships_v28;
    `,
  },
  { version: 27, sql: `DROP TABLE git_journey_outcomes;` },
  {
    version: 26,
    sql: `
      DROP TABLE coding_runtime_ci_repair_budgets;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN ci_observation_revision;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN ci_readiness_record;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN last_successful_verified_commit;
    `,
  },
  {
    version: 25,
    sql: `ALTER TABLE coding_runtime_snapshots DROP COLUMN draft_delivery_source_receipt;`,
  },
  { version: 24, sql: `ALTER TABLE coding_runtime_snapshots DROP COLUMN draft_delivery_record;` },
  { version: 23, sql: `ALTER TABLE coding_runtime_snapshots DROP COLUMN verified_commit_result;` },
  {
    version: 22,
    sql: `
      ALTER TABLE coding_runtime_snapshots DROP COLUMN issue_binding_digest;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN issue_content_revision_digest;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN issue_default_base_ref;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN issue_id_digest;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN issue_number;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN issue_remote_digest;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN issue_repository_id;
    `,
  },
  { version: 21, sql: `DROP TABLE github_issue_reader_authorization;` },
  {
    version: 19,
    sql: `
      ALTER TABLE coding_runtime_snapshots DROP COLUMN result_status;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN exit_code;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stdout_byte_count;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stdout_line_count;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stdout_sha256;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stdout_truncated;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stderr_byte_count;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stderr_line_count;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stderr_sha256;
      ALTER TABLE coding_runtime_snapshots DROP COLUMN stderr_truncated;
    `,
  },
  { version: 18, sql: `ALTER TABLE chat_messages DROP COLUMN assistant_response_versions_json;` },
  {
    version: 17,
    sql: `
      DROP INDEX uniq_workspace_manifest_root_object_identity;
      ALTER TABLE workspace_manifest_roots DROP COLUMN object_identity_digest;
    `,
  },
  { version: 16, sql: `ALTER TABLE memory_autonomy_policy DROP COLUMN revision;` },
  {
    version: 15,
    sql: `
      DROP TABLE workspace_manifest_roots;
      DROP TABLE workspace_manifests;
    `,
  },
  { version: 14, sql: `DROP TABLE workspace_trust_records;` },
];

function migrationSql(version: number): string {
  const migration = MIGRATIONS.find((entry) => entry.version === version);
  if (migration === undefined) throw new Error(`Missing migration ${String(version)}`);
  return migration.sql;
}

function assertJourneyRewindIsLossless(db: DatabaseSync, targetVersion: number): void {
  if (targetVersion < 27 || targetVersion >= 32) return;
  const row = db.prepare("SELECT COUNT(*) AS count FROM git_journey_outcomes").get();
  // V32 deliberately discards the full outcome. It cannot be reconstructed from the bounded
  // projection. Seed historical journey rows after rewinding instead of inventing lost facts.
  if (row?.count !== 0) throw new Error("Seed legacy journey rows after rewinding the schema");
}

/** Every rollback fragment for a migration strictly newer than `targetVersion`, newest first. */
function rollbackSqlAbove(targetVersion: number): string {
  return ROLLBACKS.filter((step) => step.version > targetVersion)
    .map((step) => step.sql)
    .join("\n");
}

/**
 * Rewinds a fully-migrated (current `SCHEMA_VERSION`) test database to an arbitrary older
 * `targetVersion` by applying exactly the rollback fragments above `targetVersion`, newest first —
 * never a full teardown-and-replay, which would destroy any data a test wrote into a column that
 * legitimately survives at `targetVersion` (#3389 wave: three migration tests populate a run
 * BEFORE rewinding to an older version and assert that data still exists after the *next* forward
 * migration; a full rewind to v13 and back up would erase it).
 *
 * Every migration test that needs an "already populated at version N" database should use this
 * instead of hand-writing its own inline `DROP TABLE`/`ALTER TABLE ... DROP COLUMN` rewind: a
 * restated inline rewind silently stops covering new tables/columns the moment a later migration
 * adds one — three such inline rewinds started failing with "table git_journey_outcomes already
 * exists" the moment V27 landed, because none of them knew to drop it. This fixture never restates
 * migration DDL of its own: it composes the SAME rollback fragments `restoreV13SchemaFixture` uses,
 * so a future migration is covered the moment its own fragment is appended to `ROLLBACKS` above.
 */
export function rewindSchemaFixture(db: DatabaseSync, targetVersion: number): void {
  if (
    !Number.isInteger(targetVersion) ||
    targetVersion < V13_SCHEMA_VERSION ||
    targetVersion > SCHEMA_VERSION
  ) {
    throw new RangeError(
      `rewindSchemaFixture: targetVersion must be an integer between ${String(V13_SCHEMA_VERSION)} and ${String(SCHEMA_VERSION)}, received ${String(targetVersion)}`,
    );
  }
  const actualVersion = userVersion(db);
  if (actualVersion !== SCHEMA_VERSION) {
    throw new Error(
      `legacy schema fixture requires current version ${String(SCHEMA_VERSION)}, received ${String(actualVersion)}`,
    );
  }
  if (targetVersion < SCHEMA_VERSION) {
    assertJourneyRewindIsLossless(db, targetVersion);
    db.exec(`${rollbackSqlAbove(targetVersion)}\nPRAGMA user_version = ${String(targetVersion)};`);
  }
  if (userVersion(db) !== targetVersion) {
    throw new Error(`legacy schema fixture did not reach version ${String(targetVersion)}`);
  }
}

// Test-only reverse fixture for the D9 migration pins. Production remains strictly forward-only:
// this helper starts from the current schema, removes every post-v13 object, and fails on any
// mismatch instead of letting a partially rewound database masquerade as a real v13 store. A thin
// wrapper over `rewindSchemaFixture` so it can never grow past this repository's per-function line
// bar again: every new migration's rollback lives in `ROLLBACKS`, never in this function body.
export function restoreV13SchemaFixture(db: DatabaseSync): void {
  rewindSchemaFixture(db, V13_SCHEMA_VERSION);
}
