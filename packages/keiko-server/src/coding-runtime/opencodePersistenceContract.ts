import { SCHEDULER_LEASE_KEY } from "./opencodeScheduleLease.js";

/**
 * The private SQLite schema the pinned OpenCode runtime's own migrations create, derived from the
 * producer: a fresh admitted server's `opencode.db`, every table (SQLite's internal `sqlite_*` tables
 * excepted) with its complete column set. `opencodeNativeSessionResume.real.test.ts` proves that the
 * database of a real settled run still has exactly this schema.
 *
 * Session retention carries a whole database forward (#3908 AC4), so a table or column the
 * contract does not name is state no audit has examined: a producer upgrade could persist
 * authority, credentials or pending input there. The audit therefore refuses any table, column,
 * view or trigger beyond the contract, and any that is missing, for the version the session was
 * built by. A new runtime version needs its own producer-derived entry before its state is
 * retained.
 */
type OpenCodePersistenceSchema = Readonly<Record<string, readonly string[]>>;

/**
 * What a retained copy may hold in a table. `session-state` is the session's own record; every
 * other class must be empty, because its rows could act with authority or state a later run does
 * not have. `unknown-state` names a table whose content Keiko does not model. `schedule-state`
 * holds the session's own time-driven automations: the audit admits a row only when it belongs to
 * the retained session and is a prompt to that session on a time, an interval or a cron
 * (`opencodeSessionRetention.ts`). Each
 * version classifies every table it creates, so an upgrade cannot add one nobody looked at.
 */
export type OpenCodePersistenceTableClass =
  "grant" | "credential" | "pending-input" | "unknown-state" | "schedule-state" | "session-state";

type OpenCodePersistenceTableClasses = Readonly<Record<string, OpenCodePersistenceTableClass>>;

const OPENCODE_BASE_PERSISTENCE_SCHEMA: OpenCodePersistenceSchema = Object.freeze({
  account: [
    "access_token",
    "email",
    "id",
    "refresh_token",
    "time_created",
    "time_updated",
    "token_expiry",
    "url",
  ],
  account_state: ["active_account_id", "active_org_id", "id"],
  control_account: [
    "access_token",
    "active",
    "email",
    "refresh_token",
    "time_created",
    "time_updated",
    "token_expiry",
    "url",
  ],
  credential: [
    "active",
    "connector_id",
    "id",
    "integration_id",
    "label",
    "method_id",
    "time_created",
    "time_updated",
    "value",
  ],
  event: ["aggregate_id", "created", "data", "id", "seq", "type"],
  event_sequence: ["aggregate_id", "owner_id", "seq"],
  instruction_blob: ["hash", "value"],
  instruction_entry: ["key", "removed", "session_id", "time_created", "time_updated", "value"],
  instruction_state: [
    "current_values",
    "epoch_start",
    "initial_values",
    "session_id",
    "through_seq",
  ],
  kv: ["key", "time_created", "time_updated", "value"],
  migration: ["id", "time_completed"],
  permission: ["action", "id", "project_id", "resource", "time_created", "time_updated"],
  project: [
    "commands",
    "icon_color",
    "icon_url",
    "icon_url_override",
    "id",
    "name",
    "sandboxes",
    "time_active",
    "time_archived",
    "time_created",
    "time_initialized",
    "time_updated",
    "vcs",
    "worktree",
  ],
  project_directory: ["directory", "project_id", "strategy", "time_created", "type"],
  session_inbox: [
    "delivery",
    "enqueued_seq",
    "id",
    "payload",
    "session_id",
    "time_created",
    "type",
  ],
  session_message: ["data", "id", "seq", "session_id", "time_created", "time_updated", "type"],
  session_v2: [
    "agent",
    "cost",
    "directory",
    "fork_boundary",
    "fork_session_id",
    "id",
    "idle_outcome",
    "metadata",
    "model",
    "parent_id",
    "path",
    "permission",
    "project_id",
    "resume_attempts",
    "revert",
    "share_url",
    "slug",
    "summary_additions",
    "summary_deletions",
    "summary_diffs",
    "summary_files",
    "time_archived",
    "time_compacting",
    "time_created",
    "time_idle",
    "time_suspended",
    "time_updated",
    "time_viewed",
    "title",
    "tokens_cache_read",
    "tokens_cache_write",
    "tokens_input",
    "tokens_output",
    "tokens_reasoning",
    "version",
    "workspace_id",
  ],
  workspace: ["binding", "created_at", "id", "last_used_at", "provider"],
  worktree: ["directory", "project_id", "strategy", "time_created"],
});

/**
 * The 2.4.2 schema: the tables below plus automations (2.3.1: they replace the schedules of 2.2.5),
 * linked machines (2.4.0), background jobs, session parts and attachment blobs. Queued input lives in session_inbox (an earlier producer's session_pending is gone, and
 * with it the earlier runtime: Keiko admits exactly one OpenCode, #4359).
 */
const OPENCODE_2_4_2_PERSISTENCE_SCHEMA: OpenCodePersistenceSchema = Object.freeze({
  ...OPENCODE_BASE_PERSISTENCE_SCHEMA,
  automation: [
    "action",
    "directory",
    "event_position",
    "expires_at",
    "failures",
    "id",
    "last_message_id",
    "last_outcome",
    "last_output",
    "last_run_at",
    "name",
    "next_due_at",
    "project_id",
    "retry_at",
    "run_count",
    "session_id",
    "state",
    "status",
    "time_created",
    "time_updated",
    "trigger",
    "tz",
  ],
  blob: ["bytes", "data", "hash", "height", "mime", "time_created", "width"],
  blob_ref: ["hash", "message_id", "seq", "session_id"],
  job: [
    "child_session_id",
    "error",
    "id",
    "kind",
    "notification_id",
    "output",
    "recovery",
    "session_id",
    "status",
    "time_created",
    "time_updated",
    "title",
  ],

  machine: ["id", "key", "time_created"],
  session_part: [
    "call_id",
    "data",
    "message_id",
    "ordinal",
    "session_id",
    "time_created",
    "time_updated",
    "type",
  ],
  session_v2: [
    "agent",
    "cost",
    "directory",
    "fork_boundary",
    "fork_session_id",
    "id",
    "idle_outcome",
    "metadata",
    "model",
    "parent_id",
    "path",
    "permission",
    "project_id",
    "resume_attempts",
    "revert",
    "share_url",
    "slug",
    "summary_additions",
    "summary_deletions",
    "summary_diffs",
    "summary_files",
    "time_archived",
    "time_busy",
    "time_compacting",
    "time_created",
    "time_idle",
    "time_suspended",
    "time_updated",
    "time_viewed",
    "title",
    "tokens_cache_read",
    "tokens_cache_write",
    "tokens_input",
    "tokens_output",
    "tokens_reasoning",
    "version",
    "workspace_id",
  ],
});

/**
 * The 2.5.1 schema: 2.4.2 plus published artifacts, the second blob catalog, the Code Mode REPL
 * state, project environment secrets and synchronized spaces (2.4.3 to 2.5.1), and the inbox's
 * wake-on-restart flag.
 */
const OPENCODE_2_5_1_PERSISTENCE_SCHEMA: OpenCodePersistenceSchema = Object.freeze({
  ...OPENCODE_2_4_2_PERSISTENCE_SCHEMA,
  artifact: [
    "destination",
    "directory",
    "entry",
    "id",
    "manifest",
    "project_id",
    "provider",
    "receipt",
    "session_id",
    "time_created",
    "time_updated",
    "title",
    "url",
    "visibility",
  ],
  blob_v2: [
    "bytes",
    "duration_ms",
    "hash",
    "height",
    "id",
    "metadata",
    "mime",
    "name",
    "session_id",
    "time_created",
    "time_updated",
    "width",
  ],
  codemode_repl_blob: ["bytes", "data", "hash"],
  codemode_repl_blob_ref: ["hash", "session_id"],
  codemode_repl_session: [
    "bytes",
    "metadata",
    "root_blob",
    "session_id",
    "time_updated",
    "visible_seq",
  ],
  env_secret: [
    "id",
    "name",
    "project_id",
    "scope",
    "scope_key",
    "time_created",
    "time_updated",
    "value",
  ],
  session_inbox: [
    "delivery",
    "enqueued_seq",
    "id",
    "payload",
    "session_id",
    "time_created",
    "type",
    "wake_on_restart",
  ],
  space: ["key", "revision", "space", "value"],
});

const sharedColumns = (table: string, added: string): readonly string[] =>
  [...(OPENCODE_2_5_1_PERSISTENCE_SCHEMA[table] ?? []), added].sort((left, right) =>
    left.localeCompare(right),
  );

/**
 * The 2.6.7 schema (#4940): 2.5.1 plus the second blob catalog's references, the session asset
 * index, an automation's time limit and the session's wake flag (2.6.0 to 2.6.7).
 */
const OPENCODE_2_6_7_PERSISTENCE_SCHEMA: OpenCodePersistenceSchema = Object.freeze({
  ...OPENCODE_2_5_1_PERSISTENCE_SCHEMA,
  automation: sharedColumns("automation", "timeout"),
  blob_ref_v2: ["blob_id", "message_id", "seq", "session_id"],
  session_asset: [
    "blob_id",
    "bytes",
    "call_id",
    "duration_ms",
    "environment_id",
    "height",
    "id",
    "key",
    "message_id",
    "mime",
    "name",
    "path",
    "position",
    "seq",
    "session_id",
    "source",
    "text",
    "time_created",
    "time_updated",
    "type",
    "width",
  ],
  session_v2: sharedColumns("session_v2", "doorbell"),
});

const OPENCODE_BASE_TABLE_CLASSES: OpenCodePersistenceTableClasses = Object.freeze({
  permission: "grant",
  credential: "credential",
  account: "credential",
  account_state: "credential",
  control_account: "credential",
  session_inbox: "pending-input",
  kv: "unknown-state",
  workspace: "unknown-state",
  event: "session-state",
  event_sequence: "session-state",
  instruction_blob: "session-state",
  instruction_entry: "session-state",
  instruction_state: "session-state",
  migration: "session-state",
  project: "session-state",
  project_directory: "session-state",
  session_message: "session-state",
  session_v2: "session-state",
  worktree: "session-state",
});

/**
 * Which rows refuse a retained 2.4.2 copy. Rows nothing in a settled native run writes stay
 * refused; an automation is the session's own pending wake, which Keiko resumes (ADR-0137 D10,
 * #4546). The machine table holds the keys of linked machines: any row refuses the copy.
 */
const OPENCODE_2_4_2_TABLE_CLASSES: OpenCodePersistenceTableClasses = Object.freeze({
  ...OPENCODE_BASE_TABLE_CLASSES,
  automation: "schedule-state",
  machine: "unknown-state",
  blob: "unknown-state",
  blob_ref: "unknown-state",
  job: "unknown-state",
  session_part: "session-state",
});

/**
 * Which rows refuse a retained 2.5.1 copy. An environment secret is a credential; published
 * artifacts, the second blob catalog, the Code Mode REPL state and spaces are state Keiko does not
 * model, so any row refuses the copy.
 */
const OPENCODE_2_5_1_TABLE_CLASSES: OpenCodePersistenceTableClasses = Object.freeze({
  ...OPENCODE_2_4_2_TABLE_CLASSES,
  artifact: "unknown-state",
  blob_v2: "unknown-state",
  codemode_repl_blob: "unknown-state",
  codemode_repl_blob_ref: "unknown-state",
  codemode_repl_session: "unknown-state",
  env_secret: "credential",
  space: "unknown-state",
});

/** As 2.5.1; the asset index is off and the blob references belong to the unused second catalog. */
const OPENCODE_2_6_7_TABLE_CLASSES: OpenCodePersistenceTableClasses = Object.freeze({
  ...OPENCODE_2_5_1_TABLE_CLASSES,
  blob_ref_v2: "unknown-state",
  session_asset: "unknown-state",
});

/**
 * Rows a runtime keeps for its own process, or re-derives at its next start, that a retained copy
 * drops before its audit; every other row of an `unknown-state` table still refuses the copy, so a
 * key a new release adds fails the real-binary retention suites at the upgrade, not a customer's
 * follow-up. Per pinned version, beside that version's schema:
 * - `automation:leader`: the scheduler lease, Keiko's own hold (`opencodeScheduleLease.ts`) or a
 *   lease left by an ended process; every checkout writes Keiko's hold afresh;
 * - `mcp/tools/<sha256>` (2.5.1): a lower-case hexadecimal digest names an MCP server's cached tool
 *   list, which the runtime lists again at its next connection;
 * - space `""`, key `epoch` (2.5.1): the database's sync identity, created again at start;
 * - `project.icon.discovery_version` (2.6.7): marks which icon search ran, so it runs again.
 */
export interface OpenCodeProcessLifetimeRows {
  readonly kvKeys: readonly string[];
  readonly kvSha256KeyPrefixes: readonly string[];
  readonly spaceKeys: readonly { readonly space: string; readonly key: string }[];
}

export const OPENCODE_PROCESS_LIFETIME_ROWS: Readonly<Record<string, OpenCodeProcessLifetimeRows>> =
  Object.freeze({
    "2.6.7": Object.freeze({
      kvKeys: Object.freeze([SCHEDULER_LEASE_KEY, "project.icon.discovery_version"]),
      kvSha256KeyPrefixes: Object.freeze(["mcp/tools/"]),
      spaceKeys: Object.freeze([Object.freeze({ space: "", key: "epoch" })]),
    }),
  });

export const OPENCODE_PERSISTENCE_TABLE_CLASSES: Readonly<
  Record<string, OpenCodePersistenceTableClasses>
> = Object.freeze({
  "2.6.7": OPENCODE_2_6_7_TABLE_CLASSES,
});

export const OPENCODE_PERSISTENCE_SCHEMAS: Readonly<Record<string, OpenCodePersistenceSchema>> =
  Object.freeze({
    "2.6.7": OPENCODE_2_6_7_PERSISTENCE_SCHEMA,
  });
