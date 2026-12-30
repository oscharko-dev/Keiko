import { join, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  assertSqliteStatePath,
  chmodIfPresent,
  FILE_MODE,
} from "@oscharko-dev/keiko-security/fs-hardening";
import { InputError } from "@oscharko-dev/keiko-security/owner-private-state";

// The first unpublished format contained a broader question contract.
const STATE_SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE runs (
  surface TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  record TEXT NOT NULL CHECK (json_valid(record)),
  PRIMARY KEY (surface, run_id)
) STRICT;

CREATE TABLE requests (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  surface TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  settled INTEGER NOT NULL CHECK (settled IN (0, 1)),
  repeat_digest TEXT NOT NULL,
  record TEXT NOT NULL CHECK (json_valid(record)),
  FOREIGN KEY (surface, run_id) REFERENCES runs(surface, run_id)
) STRICT;

CREATE UNIQUE INDEX one_open_request ON requests (surface, run_id) WHERE settled = 0;
CREATE INDEX open_requests ON requests (surface, sequence) WHERE settled = 0;
CREATE INDEX settled_repeats ON requests (surface, run_id, repeat_digest, sequence) WHERE settled = 1;

CREATE TABLE serving_process (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  instance TEXT NOT NULL,
  pid INTEGER NOT NULL CHECK (pid > 0),
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535)
) STRICT;

CREATE TABLE capabilities (
  purpose TEXT NOT NULL CHECK (purpose IN ('link', 'browser', 'elicitation')),
  digest TEXT NOT NULL,
  scope TEXT NOT NULL,
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL,
  verifier TEXT,
  PRIMARY KEY (purpose, digest)
) STRICT;
CREATE INDEX capability_expiry ON capabilities (expires);

CREATE TABLE credentials (
  purpose TEXT PRIMARY KEY NOT NULL CHECK (purpose IN ('http', 'elicitation')),
  value TEXT NOT NULL
) STRICT;
`;

export function withAskHumanTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = run();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function initialize(db: DatabaseSync): void {
  db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
  if (db.prepare("PRAGMA user_version").get()?.user_version === STATE_SCHEMA_VERSION) return;
  withAskHumanTransaction(db, () => {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === STATE_SCHEMA_VERSION) return;
    if (version !== 0)
      throw new InputError(
        "This Ask Human state uses an unsupported schema. Use a new private state folder.",
      );
    db.exec(SCHEMA);
    db.exec(`PRAGMA user_version=${String(STATE_SCHEMA_VERSION)}`);
  });
}

/** The caller first checks the directory using ownerPrivateState. */
export function openAskHumanDatabase(directory: string): DatabaseSync {
  const path = join(directory, "ask-human.sqlite");
  assertSqliteStatePath(path);
  const db = new DatabaseSync(toNamespacedPath(path), { timeout: 2500 });
  try {
    if (process.platform !== "win32") chmodIfPresent(path, FILE_MODE);
    initialize(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
