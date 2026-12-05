import { chmodSync, lstatSync, mkdirSync } from "node:fs";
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
import { durableJournalEvidence, journalEvidence } from "./activity.js";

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
  UNIQUE(chat_id, turn_ref, action_digest),
  CHECK ((phase = 'settled') = (outcome IS NOT NULL)),
  CHECK ((source_kind = 'jira' AND pod_id IS NOT NULL AND binding_generation > 0 AND authentication_generation > 0
    AND configuration_digest IS NULL AND server_name IS NULL AND tool_name IS NULL AND protocol_outcome IS NULL)
    OR (source_kind = 'configured-mcp' AND pod_id IS NULL AND binding_generation IS NULL AND authentication_generation IS NULL
    AND configuration_digest IS NOT NULL AND server_name IS NOT NULL AND tool_name IS NOT NULL AND http_status IS NULL))
) STRICT;
CREATE UNIQUE INDEX chat_tool_mutations_active ON chat_tool_mutations(chat_id, turn_ref)
  WHERE phase IN ('dispatched','acknowledged');
CREATE TABLE chat_tool_github_receipts (
  invocation_id TEXT PRIMARY KEY NOT NULL REFERENCES chat_tool_mutations(invocation_id) ON DELETE CASCADE,
  native_effect_id INTEGER NOT NULL CHECK (native_effect_id BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE INDEX chat_tool_mutations_standalone_action ON chat_tool_mutations(chat_id, action_digest);
`;
const DRAFT_SCHEMA = `
CREATE TABLE connector_drafts (
  id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, bytes INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL, digest TEXT NOT NULL, draft TEXT NOT NULL,
  completed_digest TEXT
) STRICT;
`;
const JIRA_EFFECT_SCHEMA = `
ALTER TABLE chat_tool_mutations ADD COLUMN jira_effect_digest TEXT
  CHECK (jira_effect_digest IS NULL OR length(jira_effect_digest) = 64);
CREATE INDEX chat_tool_mutations_jira_effect ON chat_tool_mutations(chat_id, operation, jira_effect_digest);
PRAGMA user_version=3;
`;
export interface ConnectorState {
  readonly db: DatabaseSync;
  readonly log: ServerLogSink;
  readonly journal: (current: CurrentMutationConsumer) => ChatToolMutationStore;
  readonly guardJiraWrite: () => DatabaseSync | undefined;
  readonly close: () => void;
}

function guardJiraWrite(directory: string): DatabaseSync | undefined {
  const path = join(directory, "jira-write.sqlite");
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
    if (version === 0) db.exec(SCHEMA + DRAFT_SCHEMA + JIRA_EFFECT_SCHEMA);
    else if (version === 2) db.exec(JIRA_EFFECT_SCHEMA);
    else if (version !== 3)
      throw new InputError("The standalone state database uses an unsupported version.");
  });
}

export function openConnectorState(directory: string): ConnectorState {
  const path = join(directory, "standalone-connector.sqlite");
  assertSqliteStatePath(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(directory, nullServerLogSink());
  const log = createFileServerLogSink(directory);
  let opened: DatabaseSync | undefined;
  try {
    assertSqliteStatePath(path);
    opened = new DatabaseSync(path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
    initialize(opened);
  } catch (error) {
    try {
      opened?.close();
    } finally {
      log.close?.();
    }
    throw error;
  }
  const db = opened;
  return {
    db,
    log,
    guardJiraWrite: () => guardJiraWrite(directory),
    journal: (current): ChatToolMutationStore =>
      createConnectorMutationStore(
        db,
        Date.now,
        journalEvidence(log),
        current,
        durableJournalEvidence(directory),
      ),
    close: (): void => {
      try {
        db.close();
      } finally {
        log.close?.();
      }
    },
  };
}
