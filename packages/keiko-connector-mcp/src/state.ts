import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { join, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createFileServerLogSink,
  nullServerLogSink,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import {
  connectorTransaction,
  createConnectorMutationStore,
  type ChatToolMutationStore,
  type CurrentMutationConsumer,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import {
  assertSqliteStatePath,
  chmodIfPresent,
  FILE_MODE,
} from "@oscharko-dev/keiko-security/fs-hardening";
import { acquireSqliteFileGuard } from "@oscharko-dev/keiko-security/sqlite-file-guard";
import { secureWindowsVaultDirectory } from "@oscharko-dev/keiko-security";
import { InputError } from "./config.js";
import { durableJournalEvidence, durableLog, journalEvidence } from "./activity.js";

/** Storage for the shared journal. Standalone authority has no Chat or Coding foreign keys. */
const SCHEMA = `
CREATE TABLE chat_tool_mutations (
  invocation_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL, user_message_id TEXT NOT NULL, turn_ref TEXT NOT NULL,
  actor_id TEXT NOT NULL, pod_id TEXT, binding_generation INTEGER, authentication_generation INTEGER,
  authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64),
  action_digest TEXT NOT NULL CHECK (length(action_digest) = 64),
  operation TEXT NOT NULL, source_kind TEXT NOT NULL CHECK (source_kind IN ('jira','configured-mcp')),
  configuration_digest TEXT, server_name TEXT, tool_name TEXT, protocol_outcome TEXT
    CHECK (protocol_outcome IS NULL OR protocol_outcome IN ('success','error')),
  correlation_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('prepared','dispatched','acknowledged','settled')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('not-dispatched','rejected','succeeded','succeeded-unconfirmed','unknown')),
  http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  consumer_kind TEXT NOT NULL CHECK (consumer_kind = 'chat'),
  coding_run_id TEXT, native_session_id TEXT, native_message_id TEXT, native_call_id TEXT,
  native_arguments_digest TEXT, native_mcp_action_digest TEXT, batch_digest TEXT,
  jira_effect_digest TEXT CHECK (jira_effect_digest IS NULL OR length(jira_effect_digest) = 64),
  jira_no_effect_confirmed_at INTEGER CHECK (jira_no_effect_confirmed_at > 0),
  UNIQUE(chat_id, turn_ref, action_digest),
  CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
  CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation > 0 AND authentication_generation > 0
    AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
    OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
    AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL))
) STRICT;
CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
  WHERE phase IN ('dispatched','acknowledged');
CREATE INDEX chat_tool_mutations_standalone_action ON chat_tool_mutations(chat_id, action_digest);
CREATE INDEX chat_tool_mutations_jira_effect ON chat_tool_mutations(chat_id, operation, jira_effect_digest);
`;
const DRAFT_SCHEMA = `
CREATE TABLE connector_drafts (
  id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, bytes INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL, digest TEXT NOT NULL, draft TEXT NOT NULL,
  completed_digest TEXT
) STRICT;
`;
const GITHUB_RECEIPTS = `
CREATE TABLE chat_tool_github_receipts (
  invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_tool_mutations(invocation_id) ON DELETE CASCADE ON UPDATE CASCADE,
  native_effect_id INTEGER NOT NULL CHECK (native_effect_id BETWEEN 1 AND 9007199254740991),
  native_resource_number INTEGER CHECK (native_resource_number IS NULL OR native_resource_number BETWEEN 1 AND 9007199254740991)
) STRICT;
`;

export interface ConnectorState {
  readonly db: DatabaseSync;
  readonly log: ServerLogSink;
  readonly journal: (current: CurrentMutationConsumer) => ChatToolMutationStore;
  readonly guardJiraWrite: () => DatabaseSync | undefined;
  readonly close: () => void;
}
type Connector = "jira" | "github";

function sqliteGuard(directory: string, file: string): DatabaseSync | undefined {
  const path = join(directory, file);
  assertSqliteStatePath(path);
  return acquireSqliteFileGuard(toNamespacedPath(path), () => {
    chmodIfPresent(path, FILE_MODE);
  });
}

function assertPrivateDirectory(directory: string, log: ServerLogSink): void {
  if (process.platform === "win32") {
    secureWindowsVaultDirectory({ directory, sink: log });
    return;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new InputError("Choose an owner-private connector state directory.");
}

function initialize(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout=2500; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
  connectorTransaction(db, () => {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 4) return;
    if (version === 0) db.exec(SCHEMA + DRAFT_SCHEMA + GITHUB_RECEIPTS);
    else if (version === 3) {
      db.exec(`ALTER TABLE chat_tool_github_receipts RENAME TO chat_tool_github_receipts_v3;
        ${GITHUB_RECEIPTS}
        INSERT INTO chat_tool_github_receipts (invocation_id, native_effect_id)
          SELECT invocation_id, native_effect_id FROM chat_tool_github_receipts_v3;
        DROP TABLE chat_tool_github_receipts_v3;`);
    } else throw new InputError("The standalone state database uses an unsupported version.");
    db.exec("PRAGMA user_version=4");
  });
}

function connectorDatabasePath(directory: string, connector: Connector): string {
  const other = connector === "jira" ? "github" : "jira";
  if (existsSync(join(directory, `${other}.sqlite`)))
    throw new InputError("Use a separate state directory for each connector.");
  if (existsSync(join(directory, "standalone-connector.sqlite")))
    throw new InputError("The standalone state database uses an unsupported version.");
  return join(directory, `${connector}.sqlite`);
}

function openLockedState(
  directory: string,
  connector: Connector,
  writer: DatabaseSync,
): ConnectorState {
  const path = connectorDatabasePath(directory, connector);
  assertSqliteStatePath(path);
  const db = new DatabaseSync(path);
  try {
    if (process.platform !== "win32") chmodSync(path, 0o600);
    initialize(db);
    return connectorState(directory, db, writer);
  } catch (error) {
    db.close();
    throw error;
  }
}

function connectorState(directory: string, db: DatabaseSync, writer: DatabaseSync): ConnectorState {
  const log = createFileServerLogSink(directory);
  let closed = false;
  return {
    db,
    log,
    guardJiraWrite: () => sqliteGuard(directory, "jira-write.sqlite"),
    journal: (current): ChatToolMutationStore =>
      createConnectorMutationStore(
        db,
        Date.now,
        journalEvidence(log),
        current,
        durableJournalEvidence(directory),
      ),
    close: (): void => {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } finally {
        try {
          log.close?.();
        } finally {
          writer.close();
        }
      }
    },
  };
}

const UNOPENABLE_STATE = "The standalone state database cannot be opened. Restore or remove it.";
const BUSY_STATE =
  "The standalone state database is busy with a write of the running server. Run the check again.";
const UNFINISHED_STATE =
  "The standalone state database holds an unfinished write that the next server start completes. Start the server once, then run the check again. Keep the file and its journal.";
// SQLite's primary result codes for a held lock, and the extended read-only code for a hot journal
// (SQLITE_READONLY_ROLLBACK, 8 | 3 << 8) or a WAL that needs recovery (SQLITE_READONLY_RECOVERY).
const SQLITE_BUSY_CODES: ReadonlySet<number> = new Set([5, 6]);
const SQLITE_UNFINISHED_CODES: ReadonlySet<number> = new Set([264, 776]);
const CHECK_BUSY_TIMEOUT_MS = 2500;

/** What a read-only check says for an SQLite failure: only a damaged file is told to be replaced. */
function stateOpenGuidance(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "errcode" in error ? error.errcode : undefined;
  if (typeof code !== "number") return UNOPENABLE_STATE;
  if (SQLITE_BUSY_CODES.has(code & 0xff)) return BUSY_STATE;
  return SQLITE_UNFINISHED_CODES.has(code) ? UNFINISHED_STATE : UNOPENABLE_STATE;
}

function assertReadableState(db: DatabaseSync): void {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version !== 0 && version !== 3 && version !== 4)
    throw new InputError("The standalone state database uses an unsupported version.");
  if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
    throw new InputError(UNOPENABLE_STATE);
}

/**
 * Validates an existing state file the way `serve` would open it, without writing a byte: a
 * read-only handle, a structural check and the supported schema versions (0 is a fresh file that
 * `serve` initialises, 3 is migrated, 4 is current).
 */
function verifyExistingState(path: string): void {
  let db: DatabaseSync | undefined;
  try {
    // The same wait a server's own handle has, so a check beside a running write is not refused.
    db = new DatabaseSync(path, { readOnly: true, timeout: CHECK_BUSY_TIMEOUT_MS });
    assertReadableState(db);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(stateOpenGuidance(error));
  } finally {
    if (db?.isOpen === true) db.close();
  }
}

/**
 * A check beside a running server: the same schema in memory, so it neither takes the exclusive
 * state lock nor writes the state the running server owns. Its outcome is still recorded: one
 * body-free line appended durably, the way a process that does not own the writer logs.
 */
function openEphemeralState(directory: string, connector: Connector): ConnectorState {
  const path = connectorDatabasePath(directory, connector);
  assertSqliteStatePath(path);
  // An absent file is a first start: nothing to validate and nothing is created.
  if (existsSync(path)) verifyExistingState(path);
  const db = new DatabaseSync(":memory:");
  try {
    initialize(db);
  } catch (error) {
    db.close();
    throw error;
  }
  const log = durableLog(directory);
  return {
    db,
    log,
    guardJiraWrite: () => undefined,
    journal: (current): ChatToolMutationStore =>
      createConnectorMutationStore(
        db,
        Date.now,
        journalEvidence(log),
        current,
        durableJournalEvidence(directory),
      ),
    close: (): void => {
      if (db.isOpen) db.close();
    },
  };
}

/**
 * Opens the connector state. `serve` takes the exclusive writer lock, so a second server in the
 * directory is refused. `check` never takes it: it verifies on an in-memory copy, so a running
 * check does not stop a server from starting and a check never needs the server to stop.
 */
export function openConnectorState(
  directory: string,
  connector: Connector,
  mode: "serve" | "check" = "serve",
): ConnectorState {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(directory, nullServerLogSink());
  if (mode === "check") return openEphemeralState(directory, connector);
  const writer = sqliteGuard(directory, "state-writer.sqlite");
  if (writer === undefined)
    throw new InputError("The connector state directory is already in use.");
  try {
    return openLockedState(directory, connector, writer);
  } catch (error) {
    writer.close();
    throw error;
  }
}
