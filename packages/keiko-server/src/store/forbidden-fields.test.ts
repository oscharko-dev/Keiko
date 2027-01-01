// B.2 — AC#5: Provider details and secrets are structurally absent from the SQLite schema.
//
// WHY this test exists:
//   ADR-0013 D8 states that the UI-local SQLite store persists only UI state (project paths, chat
//   metadata, message content, run status). It must NEVER persist API keys, base URLs, provider
//   names, deployment identifiers, or any form of credential. The store uses STRICT tables with a
//   fixed column list, making forbidden fields structurally impossible to add without a migration.
//
//   This test is the machine-readable proof of that invariant. It introspects the real on-disk DB
//   via `PRAGMA table_info` after `createNodeUiStore` runs all migrations, asserts the EXACT
//   allowed column set for each table (from schema.ts), and then asserts that none of the
//   forbidden substrings appear in any column name.
//
//   MUTATION ROBUSTNESS: if any migration adds an `api_key`, `base_url`, `provider`,
//   `deployment`, `secret`, `token`, `endpoint`, `azure`, or `credential` column to any table,
//   this test will fail. The exact-column-set assertions also catch unexpected column additions
//   even when the column name does not match a forbidden substring pattern.
//
//   Two layers make that claim hold for EVERY table, not only the ones listed by hand below:
//   1. The "every table" sweep enumerates the tables from `sqlite_master` after migration and
//      scans every column of every table for the forbidden substrings. A migration that creates
//      a new table cannot escape it, because nothing in this file has to be updated for the sweep
//      to see the table (PR #3394 finding: `github_issue_reader_authorization` shipped with a
//      schema comment citing this test while no assertion here introspected it, so adding
//      `api_key` and `provider_endpoint` columns left the suite green).
//   2. The table inventory and the per-table exact column sets force a conscious review of every
//      new table and column — content-class fields that carry no forbidden substring in their
//      name (`raw_prompt`, `manifest_bytes`) are caught by a human reading this file, not by a
//      pattern.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeUiStore } from "./index.js";
import { runMigrations } from "./schema.js";
import { createGitJourneyOutcomeStore } from "../gitDelivery/journeyOutcome.js";

// ── Allowed column sets (source of truth: src/ui/store/schema.ts) ──────────
// These sets are intentionally replicated verbatim from the schema rather than
// derived at runtime so that a schema change that adds a column forces this test
// to be updated consciously — not silently accepted.

const ALLOWED_PROJECTS_COLUMNS = new Set([
  "path",
  "name",
  "favorite",
  "created_at",
  "last_opened_at",
]);

const ALLOWED_CHATS_COLUMNS = new Set([
  "id",
  "project_path",
  "title",
  "selected_model",
  "branch_label",
  "status",
  // V3 adds connected_scope_paths + connected_scope_at (issue #184 additive migration).
  "connected_scope_paths",
  "connected_scope_at",
  // Issue #200 persists the local knowledge scope selection on the chat row.
  "local_knowledge_scope_json",
  // V28 (issue #3400): the third, sibling Git-change scope list — server-issued snapshot
  // reference and safe metadata only (contract correction 2). No path, diff, or credential.
  "git_change_scope_json",
  // V39: a body-free counter invalidating stale conversation compaction after history edits.
  "history_revision",
  // V49 retains the exact live-Pod binding generations and selected mode; never credentials.
  "jira_state_json",
  // V87 stores only the GitHub Pod binding identifier, generation, and connection time.
  "github_pod_state_json",
  "created_at",
  "updated_at",
]);

// V2 adds task_type (issue #66 additive migration).
const ALLOWED_CHAT_MESSAGES_COLUMNS = new Set([
  "id",
  "chat_id",
  "role",
  "content",
  "timestamp",
  "run_id",
  "workflow_id",
  "workflow_status",
  "short_result",
  "task_type",
  "grounded_answer_json",
  "grounded_preview_citations_json",
  "assistant_response_versions_json",
  // V12 stores only the scoped digest and lifecycle state of an opaque client turn identity.
  "client_turn_id",
  "client_turn_state",
  "client_turn_content_digest",
  // V50 retains redacted tool messages and closed approval/result projections.
  "tool_transcript_json",
  // V59 retains validated/redacted user attachment context under the same private Chat owner.
  // It follows chat deletion and is omitted from browser rows; no provider/credential metadata.
  "document_context_json",
  // V109 retains body-free descriptors (id, sealed reference, type, size, digest) of the images a
  // user turn gave the model. Never bytes or names; omitted from browser rows.
  "turn_images_json",
  // V62 (#4213) records only whether memory was on when the message was written: the closed
  // capture surface and autonomy mode. No text, provider or credential metadata.
  "memory_learning",
  "memory_learning_mode",
  // V93 adds only a closed source category for a pending learning mark.
  "memory_learning_source",
  // V94 keeps a single bit for whether the pending mark may still be learned.
  "memory_learning_suppressed",
  // V101 keeps a single bit for whether the message is a Forget the pass applies (#4698).
  "memory_learning_erasure",
  // V117 associates a user turn with the opaque composer write and the consumed draft revision.
  "composer_write_id",
  "composer_revision",
]);

// V44 retains private per-chat text and revision. V117 adds the write id and retained prefix length.
const ALLOWED_CHAT_DRAFTS_COLUMNS = new Set([
  "chat_id",
  "text",
  "revision",
  "composer_write_id",
  "retained_chars",
]);
// V117 keeps displaced private draft text under its conversation and user turn.
const ALLOWED_CHAT_DRAFT_FALLBACKS_COLUMNS = new Set(["chat_id", "message_id", "text"]);
const ALLOWED_CODING_WORKBENCH_DRAFTS_COLUMNS = new Set(["window_id", "text", "revision"]);

const ALLOWED_CODING_RUNTIME_SNAPSHOT_COLUMNS = new Set([
  "run_id",
  // V95: which parallel Coding Workbench owns the run (a small integer, no content).
  "workbench_slot",
  // V98: the selection a run was admitted with: Pod ids, Knowledge scope ids, MCP server names and
  // the Project Memory switch (#4698). Identifiers only, never a prompt, body or credential.
  "start_selection",
  // V99: the mode a run was last allowed (a closed mode name, #4698). No content.
  "allowed_mode",
  // V100: the configured MCP servers a run admitted, as server name and a SHA-256 of the definition,
  // and a SHA-256 of the bound Jira Pod's credential identity (#4698). Names and digests only, never
  // an endpoint, header, account or credential.
  "admitted_identities",
  // V102: why a run works in a fresh session instead of its task's earlier one (#4698). A closed
  // class name only.
  "fresh_session_reason",
  "fresh_history_dispatched",
  "process_guard_unavailable",
  "windows_process_tracking",
  "windows_sandbox_declined",
  "rollback_incomplete",
  // V115: whether a succeeded Build run called no tool at all. A closed flag only.
  "no_tools_used",
  // V96: immutable opaque workspace reference accepted when the run started.
  "workspace_id",
  "schema_version",
  "state",
  "revision",
  "requested_mode",
  "runtime_source",
  "model_source",
  "failure_code",
  // A closed one-member vocabulary naming WHICH human decision a paused run waits on. It carries no
  // path, manifest byte, workspace name or model text — the decision's subject is the run's own
  // workspace, which the row already identifies by digest.
  "pause_reason",
  "created_at",
  "updated_at",
  "terminal_at",
  "recovery_acknowledged_at",
  "predecessor_run_id",
  "task_digest",
  "workspace_digest",
  "operator_digest",
  "authority_digest",
  "binding_digest",
  "provenance_digest",
  "tool_call_count",
  "patch_byte_count",
  "model_request_count",
  "recovery_handle",
  "result_status",
  "exit_code",
  "stdout_byte_count",
  "stdout_line_count",
  "stdout_sha256",
  "stdout_truncated",
  "stderr_byte_count",
  "stderr_line_count",
  "stderr_sha256",
  "stderr_truncated",
  // V22 (issue #3385): the content-free projection of the accepted GitHub issue a run is bound to —
  // the repository id the task workspace already derives, four sha256 digests, the issue number
  // and the server-resolved default base ref. No title, body, URL, remote or owner/name pair.
  "issue_repository_id",
  "issue_remote_digest",
  "issue_number",
  "issue_id_digest",
  "issue_default_base_ref",
  "issue_content_revision_digest",
  "issue_binding_digest",
  // #3386 / schema v23: one bounded JSON receipt, guarded by the closed verified-commit validator.
  // The sibling snapshot-store tests reject nested bodies/claims both at write and durable read.
  "verified_commit_result",
  // V24: closed, bounded remote intent; V25: its original succeeded body-free commit proof.
  // Draft source read tests reject nested payloads and changed authority/head bindings.
  "draft_delivery_record",
  "draft_delivery_source_receipt",
  // V26: independent read-observation CAS and closed exact-head readiness, separate from accounting.
  "ci_observation_revision",
  "ci_readiness_record",
  // V26: the retained body-free VerifiedCommitResult (same shape as `verified_commit_result`,
  // packages/keiko-contracts/src/verified-commit.ts) for the last successful commit, kept so a
  // later failed/blocked proposal or recovery outcome never overwrites the run's durable HEAD
  // provenance (codingRuntimeVerifiedCommitAuthorityStore.ts). IDs, digests, shas, a status/reason
  // enum and a timestamp — no commit message, diff, or path.
  "last_successful_verified_commit",
  // V36 distinguishes context from delivery using a closed SQL vocabulary, never issue text.
  "issue_purpose",
  // V83 (#4491): one of four closed words naming why a run that changed code ended without a
  // passing check. No path, command, output or model text.
  "verification_gap",
  // V85 (U-31): one of two closed words naming why Keiko's shutdown cancelled a run. No text.
  "stop_cause",
  // V86 (U-38): one closed word refining the check-failed gap. No text.
  "verification_gap_detail",
]);

// V11 (issue #2521) persisted workspace-trust records. Content-free by construction: an opaque
// derived reference, a revision, a closed trust enum, the contract-validated record JSON, and a
// timestamp. No paths, no manifest bytes, no credential-class fields.
const ALLOWED_WORKSPACE_TRUST_COLUMNS = new Set([
  "root_ref",
  "revision",
  "trust",
  "record_json",
  "updated_at",
]);

// V21 (issue #3385, epic #3384) repository-scoped GitHub issue reader authorization. The row is a
// content-free repository identity, a boolean grant, a monotonic revision, and a timestamp. The
// credential keeps coming from the `gh` CLI boundary and never touches this table.
const ALLOWED_GITHUB_ISSUE_READER_AUTHORIZATION_COLUMNS = new Set([
  "repository_id",
  "authorized",
  "revision",
  "updated_at",
]);

// Every user table the migrations create, by name. A migration that adds a table must add it here
// (and, for a credential-adjacent table, an exact column set above) so its columns are reviewed
// consciously. The sweep below does NOT depend on this list — it reads `sqlite_master` — so a
// table missing here still fails the forbidden-substring scan; this pin only guarantees the
// human review happens too.
const EXPECTED_TABLES = new Set([
  "ask_human_context",
  "ask_human_requests",
  "ask_human_restart",
  "ask_human_runs",
  "ask_human_settings",
  "ask_human_workbench",
  "browser_approvals",
  "browser_approval_installation",
  "chat_creation_intents",
  "chat_continuity_checkpoints",
  "chat_history_words",
  "chat_history_words_data",
  "chat_history_words_idx",
  "chat_history_words_docsize",
  "chat_history_words_config",
  "chat_history_fragments",
  "chat_history_fragments_data",
  "chat_history_fragments_idx",
  "chat_history_fragments_docsize",
  "chat_history_fragments_config",
  "chat_tool_mutations",
  "chat_tool_github_receipts",
  "chat_tool_jira_draft_receipts",
  "chat_tool_read_grants",
  "chat_drafts",
  "chat_draft_fallbacks",
  // Which answers the model cut at its length limit: a fingerprint and a closed reason (#4885).
  "chat_answer_cuts",
  // Redacted answer text, owned by a pending question until settlement or deletion.
  "chat_answer_chunks",
  "chat_answer_reserve",
  "coding_workbench_drafts",
  // V62 (#4213): how far each Chat has been learned, as a message position; no text.
  "chat_memory_learning",
  "chat_messages",
  "chats",
  "coding_history_tasks",
  "coding_history_runs",
  "coding_history_message_bindings",
  "coding_native_checks",
  "coding_patch_cleanup",
  "coding_patch_cleanup_intents",
  "coding_runtime_snapshots",
  "coding_runtime_ci_repair_budgets",
  "coding_runtime_description_jobs",
  "coding_windows_runtime_recovery",
  "git_journey_outcomes",
  "github_issue_reader_authorization",
  "jira_report_exports",
  "memory_autonomy_policy",
  "memory_person_setting",
  "markdown_skills",
  "markdown_skill_revisions",
  "markdown_skill_selections",
  "markdown_skill_turn_bindings",
  "projects",
  "relationship_audit_entries",
  "relationship_lifecycle_history",
  "relationships",
  "store_pending_scrubs",
  "task_workspace_active_pointer",
  "task_workspace_instances",
  "task_workspace_slot_place",
  "task_workspace_slot_pointer",
  "windows_run_choice",
  "workspace_manifest_roots",
  "workspace_manifests",
  "workspace_trust_records",
]);

describe("forbidden-fields — browser public identity approval (#4043)", () => {
  it.each([
    ["memory_person_setting", ["id", "enabled"]],
    ["browser_approval_installation", ["singleton", "installation_id", "observed_at"]],
    [
      "browser_approvals",
      [
        "approval_id",
        "public_x",
        "public_y",
        "origin",
        "approved_at",
        "expires_at",
        "last_used_at",
      ],
    ],
  ] as const)("limits %s to public identity and bounded approval metadata", (table, columns) => {
    const inspector = openMigratedSchema(join(tmpDir, "browser-approval-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, table))).toEqual(new Set(columns));
    } finally {
      inspector.close();
    }
  });
});

describe("forbidden-fields — private chat continuity metadata", () => {
  it("stores only the scoped bounded continuity record and its revision/generation bindings", () => {
    const inspector = openMigratedSchema(join(tmpDir, "chat-continuity-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, "chat_continuity_checkpoints"))).toEqual(
        new Set([
          "chat_id",
          "generation",
          "history_revision",
          "through_message_id",
          "record_json",
          "record_digest",
        ]),
      );
    } finally {
      inspector.close();
    }
  });
});

describe("forbidden-fields — chat creation intent metadata", () => {
  it("stores only hashed intent identities and the nullable owned chat reference", () => {
    const inspector = openMigratedSchema(join(tmpDir, "chat-creation-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, "chat_creation_intents"))).toEqual(
        new Set(["request_key", "intent_sha256", "chat_id"]),
      );
    } finally {
      inspector.close();
    }
  });
});

describe("forbidden-fields — retained Jira report downloads (ADR-0128 / #4390)", () => {
  it("V79 retains only completed report files and their bounded ownership metadata", () => {
    const inspector = openMigratedSchema(join(tmpDir, "jira-report-inventory.db"));
    try {
      // Finished, content-projected downloads only; no Jira connection, grant or approval state.
      expect(new Set(columnNames(inspector, "jira_report_exports"))).toEqual(
        new Set([
          "report_id",
          "chat_id",
          "last_used_at",
          "report_digest",
          "markdown",
          "csv",
          "content_digest",
          "byte_count",
        ]),
      );
      expect(inspector.prepare("PRAGMA foreign_key_list(jira_report_exports)").all()).toMatchObject(
        [{ table: "chats", from: "chat_id", to: "id", on_delete: "CASCADE" }],
      );
    } finally {
      inspector.close();
    }
  });
});

// ── Forbidden substring patterns (case-insensitive) ─────────────────────────
// Any column whose name contains one of these substrings leaks a credential-class
// field into the UI DB in violation of ADR-0013 D8.
const FORBIDDEN_SUBSTRINGS = [
  "api_key",
  "apikey",
  "base_url",
  "baseurl",
  "provider",
  "deployment",
  "secret",
  "token",
  "endpoint",
  "azure",
  "credential",
] as const;

interface PragmaRow {
  readonly cid: number;
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as PragmaRow[]).map(
    (r) => r.name,
  );
}

interface SqliteMasterRow {
  readonly name: string;
}

// Every user table in the migrated database, read from the catalog rather than from any list in
// this file. SQLite's own bookkeeping tables (`sqlite_sequence`, `sqlite_stat*`) are excluded:
// they are not created by a migration and cannot carry a credential-class column.
function tableNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as unknown as SqliteMasterRow[]
  )
    .map((r) => r.name)
    .filter((name) => !name.startsWith("sqlite_"));
}

// Runs every migration through the real store, then reopens the on-disk file read-only so the
// schema is introspected exactly as it exists on disk, not through the store's public surface.
function openMigratedSchema(dbPath: string): DatabaseSync {
  const store = createNodeUiStore(dbPath);
  store.close();
  return new DatabaseSync(dbPath, { readOnly: true });
}

let tmpDir: string;
let projDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-forbidden-"));
  projDir = mkdtempSync(join(tmpDir, "proj-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("forbidden-fields — schema column set (AC#5 / ADR-0013 D8)", () => {
  it("projects table has exactly the allowed columns and no forbidden ones", () => {
    const dbPath = join(tmpDir, "test.db");
    const store = createNodeUiStore(dbPath);
    store.close();

    // Open a separate read-only DatabaseSync to introspect the on-disk schema without going
    // through the store's public surface (which does not expose PRAGMA).
    const inspector = new DatabaseSync(dbPath, { readOnly: true });

    const cols = columnNames(inspector, "projects");
    inspector.close();

    // Exact set assertion — unexpected columns fail this test even if they're not forbidden.
    expect(new Set(cols)).toEqual(ALLOWED_PROJECTS_COLUMNS);

    // Forbidden-substring assertion — belt-and-suspenders.
    for (const col of cols) {
      const lower = col.toLowerCase();
      for (const forbidden of FORBIDDEN_SUBSTRINGS) {
        expect(lower).not.toContain(forbidden);
      }
    }
  });

  it("chats table has exactly the allowed columns and no forbidden ones", () => {
    const dbPath = join(tmpDir, "test.db");
    const store = createNodeUiStore(dbPath);
    store.close();

    const inspector = new DatabaseSync(dbPath, { readOnly: true });
    const cols = columnNames(inspector, "chats");
    inspector.close();

    expect(new Set(cols)).toEqual(ALLOWED_CHATS_COLUMNS);

    for (const col of cols) {
      const lower = col.toLowerCase();
      for (const forbidden of FORBIDDEN_SUBSTRINGS) {
        expect(lower).not.toContain(forbidden);
      }
    }
  });

  it("chat_messages table has exactly the allowed columns and no forbidden ones", () => {
    const dbPath = join(tmpDir, "test.db");
    const store = createNodeUiStore(dbPath);
    store.close();

    const inspector = new DatabaseSync(dbPath, { readOnly: true });
    const cols = columnNames(inspector, "chat_messages");
    inspector.close();

    expect(new Set(cols)).toEqual(ALLOWED_CHAT_MESSAGES_COLUMNS);

    for (const col of cols) {
      const lower = col.toLowerCase();
      for (const forbidden of FORBIDDEN_SUBSTRINGS) {
        expect(lower).not.toContain(forbidden);
      }
    }
  });

  it("V26 CI repair accounting has only bounded identity and a closed receipt column", () => {
    const inspector = openMigratedSchema(join(tmpDir, "budget.db"));
    try {
      expect(columnNames(inspector, "coding_runtime_ci_repair_budgets")).toEqual([
        "task_digest",
        "remote_digest",
        "pr_number",
        "revision",
        "record_json",
      ]);
    } finally {
      inspector.close();
    }
  });

  // V27 (#3389) journey-outcome projection: only identity digests/ids, a sha, a closed state/reason
  // pair, a monotonic revision and timestamps — never a title, body, diff, provider URL, repository
  // name or branch ref, and never a serialized blob that could smuggle any of those past a
  // column-name check (PR #3394-wave finding: an earlier version of this table stored the entire
  // JourneyOutcome, including plaintext repository identity and a PR URL, as one `outcome_json`
  // TEXT column — content-free by column name only, not by content). This pin now also inspects
  // stored CONTENT, not only column names, so a future blob column cannot recur unnoticed.
  it("V27 journey outcome projection has only bounded identity, sha and closed-status columns", () => {
    const inspector = openMigratedSchema(join(tmpDir, "journey.db"));
    try {
      expect(columnNames(inspector, "git_journey_outcomes")).toEqual([
        "remote_digest",
        "pr_number",
        "run_id",
        "revision",
        "state",
        "reason",
        "head_sha",
        "evidence_ref",
        "observed_at",
        "updated_at",
      ]);
      for (const col of columnNames(inspector, "git_journey_outcomes")) {
        const lower = col.toLowerCase();
        for (const forbidden of [
          ...FORBIDDEN_SUBSTRINGS,
          "title",
          "body",
          "diff",
          "url",
          "owner",
          "json",
          "repo",
          "branch",
        ]) {
          expect(lower).not.toContain(forbidden);
        }
      }
    } finally {
      inspector.close();
    }
  });

  // Content-level guard: no column may hold a value that looks like a URL, a repository slug, or a
  // JSON object — the failure mode that a column-name-only pin cannot see (this wave's finding).
  it("V27 journey outcome projection never stores a URL, repository slug or serialized object as content", () => {
    const db = new DatabaseSync(join(tmpDir, "journey-content.db"));
    try {
      runMigrations(db);
      const store = createGitJourneyOutcomeStore(db);
      const outcome = {
        schemaVersion: "1" as const,
        binding: {
          runId: "run-content-check",
          remoteDigest: "a".repeat(64),
          issueBindingDigest: "b".repeat(64),
          issueIdDigest: "c".repeat(64),
          issueNumber: 1,
          repository: "octocat/hello-world",
          prNumber: 42,
          prExternalId: "pr-42",
          baseRef: "main",
          headRef: "feature/x",
          headSha: "d".repeat(40),
        },
        state: "blocked" as const,
        reason: "provider-unavailable" as const,
        observedAt: new Date(0).toISOString(),
        expiresAt: new Date(60_000).toISOString(),
        evidenceRef: `journey-${"e".repeat(64)}`,
        remote: null,
        observationFailure: null,
        readiness: null,
        description: null,
        keikoDescriptionApplied: false,
      };
      expect(store.record(outcome)).toBe(true);
      const row = db
        .prepare("SELECT * FROM git_journey_outcomes WHERE remote_digest = ? AND pr_number = ?")
        .get(outcome.binding.remoteDigest, outcome.binding.prNumber) as Record<string, unknown>;
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== "string") continue;
        expect(value, `column ${column}`).not.toMatch(/^https?:\/\//i);
        expect(value, `column ${column}`).not.toContain("octocat/hello-world");
        expect(value, `column ${column}`).not.toContain("feature/x");
        expect(value.startsWith("{") && value.endsWith("}")).toBe(false);
      }
    } finally {
      db.close();
    }
  });

  // V28 (issue #3400) rebuilds the `relationships` table (SQLite cannot ALTER a table-level CHECK)
  // to widen it for the new `git-change` object kind. This pins that the rebuild changed the CHECK
  // only — same table name, same column set, same order — and introduced no credential-class field.
  it("V28 relationships rebuild kept the exact pre-existing column set", () => {
    const inspector = openMigratedSchema(join(tmpDir, "relationships.db"));
    try {
      expect(columnNames(inspector, "relationships")).toEqual([
        "id",
        "schema_version",
        "workspace_scope_id",
        "scope_kind",
        "scope_coordinate",
        "type",
        "source_kind",
        "source_id",
        "target_kind",
        "target_id",
        "lifecycle",
        "created_at",
        "updated_at",
        "etag",
        "confidence",
        "summary",
      ]);
      expect(columnNames(inspector, "relationship_lifecycle_history")).toEqual([
        "id",
        "relationship_id",
        "from_state",
        "to_state",
        "occurred_at",
        "summary",
      ]);
    } finally {
      inspector.close();
    }
  });

  // V29 (#3401) automatic description job: only identity digests/ids, exact revision SHAs, a
  // monotonic version/CAS revision, a closed phase and one bounded validated JSON status — never a
  // title, body, diff, prompt or provider payload.
  it("V29 description job record has only bounded identity and a closed status column", () => {
    const inspector = openMigratedSchema(join(tmpDir, "description-job.db"));
    try {
      expect(columnNames(inspector, "coding_runtime_description_jobs")).toEqual([
        "run_id",
        "remote_digest",
        "base_sha",
        "head_sha",
        "generation_version",
        "revision",
        "phase",
        "status_json",
        "updated_at",
        // V31 stores only the four validated digests of the accepted generation binding.
        "generation_binding",
      ]);
      for (const col of columnNames(inspector, "coding_runtime_description_jobs")) {
        const lower = col.toLowerCase();
        for (const forbidden of [
          ...FORBIDDEN_SUBSTRINGS,
          "title",
          "body",
          "diff",
          "prompt",
          "url",
        ]) {
          expect(lower).not.toContain(forbidden);
        }
      }
    } finally {
      inspector.close();
    }
  });

  it("limits the Windows cleanup locator to the owned names, fingerprints and lengths", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    expect(columnNames(db, "task_workspace_slot_place")).toEqual([
      "slot",
      "repository_root",
      "place",
    ]);
    expect(columnNames(db, "coding_patch_cleanup_intents")).toEqual([
      "cleanup_id",
      "scope",
      "workspace_root",
      "target",
      "write_pid",
      "identity_digest",
      "pair_digest",
      "byte_count",
      "other_byte_count",
      "checksum",
    ]);
  });

  it("keeps the Windows recovery record private and limited to identity and cleanup", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    expect(columnNames(db, "coding_windows_runtime_recovery")).toEqual([
      "run_id",
      "pid",
      "created_at",
      "boot_time",
      "cleanup",
    ]);
  });

  it("coding runtime snapshots omit process details and credentials", () => {
    const dbPath = join(tmpDir, "runtime.db");
    const store = createNodeUiStore(dbPath);
    store.close();
    const inspector = new DatabaseSync(dbPath, { readOnly: true });
    const cols = columnNames(inspector, "coding_runtime_snapshots");
    const schema = inspector
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'coding_runtime_snapshots'")
      .get();
    expect(schema?.sql).toContain("CHECK (issue_purpose IN ('context', 'delivery'))");
    inspector.close();
    expect(new Set(cols)).toEqual(ALLOWED_CODING_RUNTIME_SNAPSHOT_COLUMNS);
    for (const col of cols) {
      const lower = col.toLowerCase();
      for (const forbidden of [
        ...FORBIDDEN_SUBSTRINGS,
        "prompt",
        "output",
        "diff",
        "path",
        "argv",
        "env",
        "approval",
        // #3385: the issue binding persists identity and digests, never the issue's text or
        // where it lives.
        "title",
        "body",
        "comment",
        "url",
        "remote_name",
        "owner",
      ]) {
        expect(lower).not.toContain(forbidden);
      }
    }
  });

  it("workspace trust records are content-free and carry no path, manifest, or credential fields", () => {
    const dbPath = join(tmpDir, "trust.db");
    const store = createNodeUiStore(dbPath);
    store.close();
    const inspector = new DatabaseSync(dbPath, { readOnly: true });
    const cols = columnNames(inspector, "workspace_trust_records");
    inspector.close();
    expect(new Set(cols)).toEqual(ALLOWED_WORKSPACE_TRUST_COLUMNS);
    for (const col of cols) {
      const lower = col.toLowerCase();
      for (const forbidden of [
        ...FORBIDDEN_SUBSTRINGS,
        "prompt",
        "output",
        "diff",
        "manifest",
        "package",
        "argv",
        "env",
      ]) {
        expect(lower).not.toContain(forbidden);
      }
    }
  });

  it("github issue reader authorization rows are content-free and carry no credential, path, or remote fields", () => {
    const dbPath = join(tmpDir, "github-authorization.db");
    const inspector = openMigratedSchema(dbPath);
    const cols = columnNames(inspector, "github_issue_reader_authorization");
    inspector.close();
    expect(new Set(cols)).toEqual(ALLOWED_GITHUB_ISSUE_READER_AUTHORIZATION_COLUMNS);
    for (const col of cols) {
      const lower = col.toLowerCase();
      // `repository_id` is a derived identity: never a path, a remote URL, or an owner/name pair.
      for (const forbidden of [...FORBIDDEN_SUBSTRINGS, "path", "url", "remote", "owner"]) {
        expect(lower).not.toContain(forbidden);
      }
    }
  });
});

describe("forbidden-fields — coding history identity tables", () => {
  it.each([
    ["coding_history_tasks", ["chat_id", "workspace_id", "task_id", "operator_digest", "status"]],
    [
      "coding_history_runs",
      ["run_id", "chat_id", "sequence", "active_native_turn_ref", "active_user_message_id"],
    ],
    ["coding_history_message_bindings", ["run_id", "source_id", "message_id"]],
    [
      "coding_native_checks",
      [
        "checkout_digest",
        "reservation",
        "run_id",
        "host_uptime",
        "boot_digest",
        "owner_pid",
        "owner_started",
        "owner_unique",
      ],
    ],
  ] as const)("keeps %s free of conversation bodies and credentials", (table, expected) => {
    const inspector = openMigratedSchema(join(tmpDir, "coding-history-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, table))).toEqual(new Set(expected));
    } finally {
      inspector.close();
    }
  });
});

describe("forbidden-fields — private chat drafts (ADR-0013 / ADR-0114)", () => {
  it.each([
    ["chat_drafts", ALLOWED_CHAT_DRAFTS_COLUMNS],
    ["chat_draft_fallbacks", ALLOWED_CHAT_DRAFT_FALLBACKS_COLUMNS],
  ] as const)("limits %s to reviewed draft content and ownership metadata", (table, expected) => {
    const inspector = openMigratedSchema(join(tmpDir, "chat-draft-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, table))).toEqual(expected);
    } finally {
      inspector.close();
    }
  });

  it("limits Coding Workbench drafts to reviewed text, window identity, and revision", () => {
    const inspector = openMigratedSchema(join(tmpDir, "workbench-draft-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, "coding_workbench_drafts"))).toEqual(
        ALLOWED_CODING_WORKBENCH_DRAFTS_COLUMNS,
      );
    } finally {
      inspector.close();
    }
  });
});

describe("forbidden-fields — private instruction library (ADR-0013)", () => {
  it.each([
    ["markdown_skill_selections", ["chat_id", "revision", "skill_id", "skill_revision", "digest"]],
    ["markdown_skill_turn_bindings", ["message_id", "skill_id", "skill_revision", "digest"]],
    ["markdown_skills", ["id", "revision"]],
    [
      "markdown_skill_revisions",
      ["skill_id", "revision", "digest", "name", "byte_count", "created_at", "body"],
    ],
  ] as const)("limits %s to reviewed private skill state", (table, expected) => {
    // The instruction body is intentionally private user content. No credentials or executable
    // capability metadata belong here; list/discovery/log projections never expose this body.
    const inspector = openMigratedSchema(join(tmpDir, "skill-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, table))).toEqual(new Set(expected));
    } finally {
      inspector.close();
    }
  });
});

describe("forbidden-fields — durable chat mutation metadata", () => {
  it("limits retained read consent to its identity and validated private record", () => {
    const inspector = openMigratedSchema(join(tmpDir, "consent-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, "chat_tool_read_grants"))).toEqual(
        new Set(["grant_id", "chat_id", "entry_json"]),
      );
    } finally {
      inspector.close();
    }
  });
  it("stores bounded identities, digests and numeric generations without requests or credentials", () => {
    const inspector = openMigratedSchema(join(tmpDir, "mutation-inventory.db"));
    try {
      expect(new Set(columnNames(inspector, "chat_tool_mutations"))).toEqual(
        new Set([
          "invocation_id",
          "chat_id",
          "user_message_id",
          "turn_ref",
          "actor_id",
          "pod_id",
          "binding_generation",
          "authentication_generation",
          "authority_digest",
          "action_digest",
          "operation",
          "correlation_id",
          "phase",
          "outcome",
          "http_status",
          "created_at",
          "updated_at",
          "source_kind",
          "configuration_digest",
          "server_name",
          "tool_name",
          "protocol_outcome",
          "consumer_kind",
          "coding_run_id",
          "native_session_id",
          "native_message_id",
          "native_call_id",
          "native_arguments_digest",
          "native_mcp_action_digest",
          "batch_digest",
        ]),
      );
      expect(columnNames(inspector, "chat_tool_github_receipts")).toEqual([
        "invocation_id",
        "native_effect_id",
        "native_resource_number",
      ]);
      expect(columnNames(inspector, "chat_tool_jira_draft_receipts")).toEqual([
        "invocation_id",
        "issue_key",
        "issue_id",
      ]);
      expect(inspector.prepare("PRAGMA foreign_key_list(chat_tool_github_receipts)").all()).toEqual(
        [
          expect.objectContaining({
            table: "chat_tool_mutations",
            from: "invocation_id",
            to: "invocation_id",
            on_delete: "CASCADE",
            on_update: "CASCADE",
          }),
        ],
      );
      // Authentication generation is an integer invalidation counter, never a credential value.
      const generation = inspector
        .prepare("PRAGMA table_info(chat_tool_mutations)")
        .all()
        .find((column) => column.name === "authentication_generation");
      expect(generation?.type).toBe("INTEGER");
    } finally {
      inspector.close();
    }
  });
});

it.each(["chat_history_words", "chat_history_fragments"])(
  "keeps %s an external index of canonical content",
  (table) => {
    const inspector = openMigratedSchema(join(tmpDir, "chat-index-inventory.db"));
    try {
      expect(columnNames(inspector, table)).toEqual(["content"]);
      const schema = inspector.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(table);
      expect(schema?.sql).toContain("content='chat_history_search_source'");
      const source = inspector
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type='view' AND name='chat_history_search_source'",
        )
        .get() as { sql: string } | undefined;
      expect(source?.sql).toContain("FROM chat_messages");
      expect(source?.sql).toContain("document_context_json");
    } finally {
      inspector.close();
    }
  },
);

describe("forbidden-fields — every table in the migrated store (AC#5 / ADR-0013 D8)", () => {
  it("creates exactly the expected tables, so a new table is reviewed before it ships", () => {
    const dbPath = join(tmpDir, "inventory.db");
    const inspector = openMigratedSchema(dbPath);
    const tables = tableNames(inspector);
    inspector.close();
    expect(new Set(tables)).toEqual(EXPECTED_TABLES);
  });

  it("has no credential-class column in any table enumerated from sqlite_master", () => {
    const dbPath = join(tmpDir, "sweep.db");
    const inspector = openMigratedSchema(dbPath);
    const tables = tableNames(inspector);
    // A sweep over zero tables would be vacuously green; the store must have migrated something.
    expect(tables.length).toBeGreaterThan(0);

    // Collect `<table>.<column>` for every offending column so a failure names every leak at once
    // rather than stopping at the first one. Column names are schema identifiers, not content.
    const offenders = tables.flatMap((table) =>
      columnNames(inspector, table)
        .filter((col) => FORBIDDEN_SUBSTRINGS.some((f) => col.toLowerCase().includes(f)))
        .map((col) => `${table}.${col}`),
    );
    inspector.close();
    expect(offenders).toEqual([]);
  });
});

describe("forbidden-fields — Chat object shape (AC#5 / ADR-0013 D8)", () => {
  // Proves that the Chat TypeScript object returned by the store's public surface carries
  // no credential-class properties — even if a future code change incorrectly mapped a
  // stored column to a camelCase credential key.
  it("createChat returns a Chat with no forbidden camelCase properties", () => {
    const dbPath = join(tmpDir, "shape.db");
    const store = createNodeUiStore(dbPath);

    store.createProject(projDir);
    const chat = store.createChat(projDir, "Secret test", "example-chat-model-fast");
    store.close();

    const chatKeys = Object.keys(chat);

    const forbiddenCamelCase = [
      "apiKey",
      "baseUrl",
      "provider",
      "deployment",
      "secret",
      "token",
      "endpoint",
      "azure",
      "credential",
    ];
    for (const forbidden of forbiddenCamelCase) {
      expect(chatKeys).not.toContain(forbidden);
    }
  });

  it("selectedModel on a reloaded Chat is the bare registry id, not a provider-enriched object", () => {
    // A regression guard: if selectedModel were ever changed to store a JSON blob containing
    // {id, provider, apiKey, ...}, this test would catch the type-level drift before it ships.
    const dbPath = join(tmpDir, "model.db");
    const s1 = createNodeUiStore(dbPath);

    s1.createProject(projDir);
    s1.createChat(projDir, "Model check", "example-chat-model-fast");
    s1.close();

    const s2 = createNodeUiStore(dbPath);
    const chats = s2.listChats(projDir);
    s2.close();

    expect(chats).toHaveLength(1);
    const reloadedChat = chats[0];
    // selectedModel must be the plain string registry id — a JSON-encoded object would start with '{'.
    expect(typeof reloadedChat?.selectedModel).toBe("string");
    expect(reloadedChat?.selectedModel).toBe("example-chat-model-fast");
    expect(reloadedChat?.selectedModel.startsWith("{")).toBe(false);
  });
});
