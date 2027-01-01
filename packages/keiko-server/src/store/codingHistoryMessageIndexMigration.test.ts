import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerLogEvent } from "../observability/index.js";
import { buildUiStoreOverDatabase, openNodeUiDatabase } from "./db.js";
import { SCHEMA_VERSION } from "./index.js";
import { rewindSchemaFixture } from "./legacySchemaTestFixture.js";

const INDEX = "idx_coding_history_bindings_message";
// The schema versions the last two releases write.
const RELEASED = [
  ["1.14.0", 117],
  ["1.15.0", 118],
] as const;

let directory: string;
let database: string;

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-history-index-"));
  database = join(directory, "ui.sqlite");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** Two repositories with one Coding task each, which holds one bound message. */
function seedTasks(db: DatabaseSync): void {
  for (const id of ["a", "b"]) {
    db.prepare(
      "INSERT INTO projects (path, name, created_at, last_opened_at) VALUES (?, ?, 1, 1)",
    ).run(join(directory, id), id);
    db.exec(`INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at)
        SELECT 'chat-${id}', path, 'Task', 'model', 1, 1 FROM projects WHERE name = '${id}';
      INSERT INTO chat_messages (id, chat_id, role, content, timestamp)
        VALUES ('message-${id}', 'chat-${id}', 'user', 'Stored text', 1);
      INSERT INTO coding_history_tasks (chat_id, workspace_id, task_id, operator_digest, status)
        VALUES ('chat-${id}', 'workspace', 'task-${id}', 'operator', 'completed');
      INSERT INTO coding_history_runs (run_id, chat_id, sequence) VALUES ('run-${id}', 'chat-${id}', 1);
      INSERT INTO coding_history_message_bindings (run_id, source_id, message_id)
        VALUES ('run-${id}', 'source', 'message-${id}');`);
  }
}

function releasedFile(version: number): void {
  using db = openNodeUiDatabase(database);
  rewindSchemaFixture(db, version);
  seedTasks(db);
  expect(indexes(db)).toEqual([]);
}

function indexes(db: DatabaseSync): readonly unknown[] {
  return db
    .prepare("SELECT tbl_name FROM sqlite_schema WHERE type = 'index' AND name = ?")
    .all(INDEX);
}

function persisted(db: DatabaseSync): object {
  return {
    version: db.prepare("PRAGMA user_version").get(),
    schema: db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all(),
    messages: db.prepare("SELECT * FROM chat_messages ORDER BY id").all(),
    bindings: db
      .prepare("SELECT * FROM coding_history_message_bindings ORDER BY run_id, source_id")
      .all(),
  };
}

/** SQLite reports the step a cascade takes in the plan of the parent's DELETE. */
function bindingSteps(db: DatabaseSync): readonly unknown[] {
  return db
    .prepare("EXPLAIN QUERY PLAN DELETE FROM chat_messages WHERE id = ?")
    .all("message-a")
    .map(({ detail }) => detail)
    .filter((detail) => String(detail).includes("coding_history_message_bindings"));
}

function expectIndexedCascade(db: DatabaseSync): void {
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(bindingSteps(db)).toEqual([
    `SEARCH coding_history_message_bindings USING COVERING INDEX ${INDEX} (message_id=?)`,
  ]);
  expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

describe("the index behind deleting messages", () => {
  it("is part of a new database", () => {
    using db = openNodeUiDatabase(database);
    expectIndexedCascade(db);
  });

  it.each(RELEASED)(
    "is added to a %s database once, and a removed repository takes only its own bindings",
    (_release, version) => {
      releasedFile(version);
      const events: ServerLogEvent[] = [];
      const upgraded = ((): object => {
        using db = openNodeUiDatabase(database, { write: (event) => void events.push(event) });
        expectIndexedCascade(db);
        return persisted(db);
      })();
      const opened = events.filter(({ op }) => op === "store.opened");
      expect(opened).toMatchObject([{ extra: { storeSchemaVersion: SCHEMA_VERSION } }]);
      expect(opened[0]?.durationMs).toBeGreaterThan(0);

      using db = openNodeUiDatabase(database);
      expect(persisted(db)).toEqual(upgraded);
      buildUiStoreOverDatabase(db).deleteProject(join(directory, "a"));
      expect(db.prepare("SELECT message_id FROM coding_history_message_bindings").all()).toEqual([
        { message_id: "message-b" },
      ]);
    },
  );

  it.each(RELEASED)(
    "leaves a %s database untouched when the index build fails, and the next start finishes",
    (_release, version) => {
      releasedFile(version);
      const before = ((): object => {
        using db = new DatabaseSync(database);
        // The build is the upgrade's last statement, so every earlier step has already run.
        db.exec(`CREATE TABLE ${INDEX} (kept TEXT) STRICT`);
        return persisted(db);
      })();

      expect(() => openNodeUiDatabase(database)).toThrow(new RegExp(INDEX, "u"));
      {
        using db = new DatabaseSync(database);
        expect(persisted(db)).toEqual(before);
        db.exec(`DROP TABLE ${INDEX}`);
      }
      using db = openNodeUiDatabase(database);
      expectIndexedCascade(db);
    },
  );

  it("is added to a development database that ran version 120 before the index joined it", () => {
    {
      using db = openNodeUiDatabase(database);
      seedTasks(db);
      db.exec(`DROP INDEX IF EXISTS ${INDEX}; PRAGMA user_version = 120;`);
    }
    using db = openNodeUiDatabase(database);
    expectIndexedCascade(db);
    expect(db.prepare("SELECT COUNT(*) AS n FROM coding_history_message_bindings").get()).toEqual({
      n: 2,
    });
  });
});
