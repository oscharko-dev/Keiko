import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewindSchemaFixture } from "../store/legacySchemaTestFixture.js";
import { openNodeUiDatabase } from "../store/db.js";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { MIGRATIONS, runMigrations, SCHEMA_VERSION } from "../store/schema.js";

it("adds the Ask Human tables in one UI-store migration immediately after version 117", () => {
  const index = MIGRATIONS.findIndex(({ version }) => version === 118);
  expect(index).toBeGreaterThan(0);
  expect(MIGRATIONS[index - 1]?.version).toBe(117);
  expect(MIGRATIONS.filter(({ version }) => version === 118)).toHaveLength(1);

  const db = new DatabaseSync(":memory:");
  try {
    runMigrations(db);
    runMigrations(db);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ask_human_%'")
      .all()
      .map(({ name }) => name);
    expect(tables).toContain("ask_human_restart");
    expect(tables).toEqual(expect.arrayContaining(["ask_human_runs", "ask_human_requests"]));
  } finally {
    db.close();
  }
});

function createUpgradeFixture(file: string, version: 116 | 117): void {
  using db = openNodeUiDatabase(file);
  rewindSchemaFixture(db, version);
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
  db.exec(`INSERT INTO projects (path,name,created_at,last_opened_at)
      VALUES ('fixture','Fixture',1,1);
    INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at)
      VALUES ('conversation','fixture','Original','fixture-model',1,1);
    INSERT INTO chat_drafts (chat_id,text,revision)
      VALUES ('conversation','Saved draft',3);
    INSERT INTO chat_messages (id,chat_id,role,content,timestamp)
      VALUES ('message','conversation','user','Original turn',2);`);
  if (version === 117) {
    db.exec("INSERT INTO chat_draft_fallbacks VALUES ('conversation','message','Recovered text')");
  }
}

function inspectUpgrade(file: string, version: 116 | 117): void {
  using db = openNodeUiDatabase(file);
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(db.prepare("SELECT text,revision FROM chat_drafts").all()).toEqual([
    { text: "Saved draft", revision: 3 },
  ]);
  expect(db.prepare("SELECT content FROM chat_messages").all()).toEqual([
    { content: "Original turn" },
  ]);
  expect(db.prepare("SELECT text FROM chat_draft_fallbacks").all()).toEqual(
    version === 117 ? [{ text: "Recovered text" }] : [],
  );
  expect(db.prepare("SELECT * FROM ask_human_settings").all()).toEqual([]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
}

it.each([116, 117] as const)("carries the on-disk v%i store forward exactly once", (version) => {
  const temp = mkdtempSync(join(tmpdir(), "keiko-question-migration-"));
  try {
    const file = join(temp, "ui.db");
    createUpgradeFixture(file, version);
    inspectUpgrade(file, version);
    inspectUpgrade(file, version);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("leaves the 1.13.0 database intact after a conflict on the last Ask Human index", () => {
  const temp = mkdtempSync(join(tmpdir(), "keiko-1-13-upgrade-"));
  try {
    const file = join(temp, "ui.db");
    createUpgradeFixture(file, 116);
    {
      using db = new DatabaseSync(file);
      db.exec("CREATE INDEX ask_human_workbench_active ON chats(id)");
    }
    expect(() => openNodeUiDatabase(file)).toThrow(/ask_human_workbench_active already exists/u);
    {
      using db = new DatabaseSync(file);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 116 });
      expect(db.prepare("SELECT text FROM chat_drafts").all()).toEqual([{ text: "Saved draft" }]);
      expect(
        db
          .prepare("PRAGMA table_info(chat_drafts)")
          .all()
          .map((row) => row.name),
      ).toEqual(["chat_id", "text", "revision"]);
      expect(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'ask_human_*'")
          .all(),
      ).toEqual([]);
      db.exec("DROP INDEX ask_human_workbench_active");
    }
    inspectUpgrade(file, 116);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
