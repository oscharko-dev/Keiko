import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildUiStoreOverDatabase, openNodeUiDatabase } from "./db.js";
import { SCHEMA_VERSION } from "./schema.js";
import { rewindSchemaFixture } from "./legacySchemaTestFixture.js";

let directory: string;
let database: string;

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-workbench-migration-"));
  database = join(directory, "ui.sqlite");
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function legacyFile(version: 115 | 116): void {
  using db = openNodeUiDatabase(database);
  rewindSchemaFixture(db, version);
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
  expect(
    db
      .prepare("PRAGMA table_info(chat_drafts)")
      .all()
      .map(({ name }) => name),
  ).toEqual(["chat_id", "text", "revision"]);
  db.prepare(
    "INSERT INTO projects (path, name, created_at, last_opened_at) VALUES (?, 'Fixture', 1, 1)",
  ).run(dirname(database));
  db.exec(`INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at)
      SELECT 'chat-1', path, 'Before migration', 'model', 1, 1 FROM projects;
    INSERT INTO chat_messages (id, chat_id, role, content, timestamp)
      VALUES ('message-1', 'chat-1', 'user', 'Already sent', 1);
    INSERT INTO chat_drafts (chat_id, text, revision) VALUES ('chat-1', 'Private chat text', 6);
    INSERT INTO coding_workbench_drafts (window_id, text, revision)
      VALUES ('coding-slot-1', 'Private Workbench text', 2);
    INSERT INTO coding_runtime_snapshots (run_id, schema_version, state, revision,
      requested_mode, runtime_source, model_source, created_at, updated_at, task_digest,
      workspace_digest, operator_digest, authority_digest, binding_digest, provenance_digest,
      no_tools_used, process_guard_unavailable)
      VALUES ('run-1', '1', 'starting', 1, 'governed-assist', 'keiko-sidecar', 'keiko-model-gateway',
        'created', 'updated', 'task', 'workspace', 'operator', 'authority', 'binding', 'provenance',
        1, 1);`);
  if (version === 116) {
    db.prepare(
      `INSERT INTO windows_run_choice
      (repository_id, project_path, folder_identity, standalone, revision, updated_at)
      VALUES ('fixture-repo', ?, ?, 1, 3, 'updated')`,
    ).run(dirname(database), "a".repeat(64));
    db.exec("UPDATE coding_runtime_snapshots SET windows_sandbox_declined = 1");
  }
}

function persistedDatabase(db: DatabaseSync, version: 115 | 116): object {
  return {
    version: db.prepare("PRAGMA user_version").get(),
    schema: db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(),
    chats: db.prepare("SELECT * FROM chats").all(),
    messages: db.prepare("SELECT * FROM chat_messages").all(),
    drafts: db.prepare("SELECT * FROM chat_drafts").all(),
    workbenchDrafts: db.prepare("SELECT * FROM coding_workbench_drafts").all(),
    runs: db.prepare("SELECT * FROM coding_runtime_snapshots").all(),
    choice: version === 116 ? db.prepare("SELECT * FROM windows_run_choice").all() : [],
    obstacle: db.prepare("SELECT * FROM chat_draft_fallbacks").all(),
  };
}

function expectUpgradedFile(db: DatabaseSync, from: 115 | 116): void {
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  const store = buildUiStoreOverDatabase(db);
  expect(store.listMessages("chat-1")).toMatchObject([
    { id: "message-1", content: "Already sent" },
  ]);
  expect(store.readChatDraft("chat-1")).toEqual({ text: "Private chat text", revision: 6 });
  expect(store.readCodingWorkbenchDraft("coding-slot-1")).toEqual({
    text: "Private Workbench text",
    revision: 2,
  });
  expect(db.prepare("SELECT * FROM coding_runtime_snapshots").all()).toMatchObject([
    {
      run_id: "run-1",
      revision: 1,
      no_tools_used: 1,
      windows_sandbox_declined: from === 116 ? 1 : 0,
    },
  ]);
  const choice = db.prepare("SELECT * FROM windows_run_choice").all();
  if (from === 116) {
    expect(choice).toEqual([
      {
        repository_id: "fixture-repo",
        project_path: dirname(database),
        folder_identity: "a".repeat(64),
        standalone: 1,
        revision: 3,
        updated_at: "updated",
      },
    ]);
  } else {
    expect(choice).toEqual([]);
  }
  expect(db.prepare("SELECT * FROM chat_draft_fallbacks").all()).toEqual([]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

describe("Windows 116 and Chat 117 schema upgrade", () => {
  it("initializes a new on-disk database with the Windows and Chat migrations before Ask Human", () => {
    using db = openNodeUiDatabase(database);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(db.prepare("SELECT * FROM windows_run_choice").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM chat_draft_fallbacks").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it.each([115, 116] as const)(
    "upgrades a v%i file and preserves chat, drafts and runs",
    (from) => {
      legacyFile(from);
      using db = openNodeUiDatabase(database);
      expectUpgradedFile(db, from);
    },
  );

  it.each([115, 116] as const)(
    "rolls back the entire upgrade of a v%i file if the last statement of v117 fails",
    (from) => {
      legacyFile(from);
      const before = ((): object => {
        using db = new DatabaseSync(database);
        db.exec(`CREATE TABLE chat_draft_fallbacks (kept TEXT NOT NULL) STRICT;
          INSERT INTO chat_draft_fallbacks VALUES ('pre-existing data');`);
        return persistedDatabase(db, from);
      })();

      expect(() => openNodeUiDatabase(database)).toThrow(/chat_draft_fallbacks already exists/u);
      {
        using db = new DatabaseSync(database);
        expect(persistedDatabase(db, from)).toEqual(before);
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        db.exec("DROP TABLE chat_draft_fallbacks");
      }
      using db = openNodeUiDatabase(database);
      expectUpgradedFile(db, from);
    },
  );
});
