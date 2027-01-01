import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { defaultServerDiagnosticSink, type ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { ServerLogEvent, ServerLogSink } from "../observability/index.js";
import { buildUiStoreOverDatabase, openNodeUiDatabase } from "./db.js";
import {
  GROUNDED_MEMORY_PURGE_SCHEMA_VERSION,
  purgeStoredGroundedMemory,
} from "./groundedMemoryPurge.js";
import { rewindSchemaFixture } from "./legacySchemaTestFixture.js";
import { runMigrations, SCHEMA_VERSION } from "./schema.js";

const MARKER = "grounded-memory-physical-canary";
const PURGE_OP = "store.grounded-memory.purged";

let tmp: string;
let dbPath: string;
const open: DatabaseSync[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-grounded-purge-"));
  dbPath = join(tmp, "keiko-ui.db");
});

afterEach(() => {
  closeAll();
  rmSync(tmp, { recursive: true, force: true });
});

function track(db: DatabaseSync): DatabaseSync {
  open.push(db);
  return db;
}

function recordingSink(): { readonly sink: ServerLogSink; readonly events: ServerLogEvent[] } {
  const events: ServerLogEvent[] = [];
  return {
    sink: {
      write: (event): void => {
        events.push(event);
      },
    },
    events,
  };
}

function purgeLine(events: readonly ServerLogEvent[]): Record<string, unknown> {
  const event = events.find((candidate) => candidate.op === PURGE_OP);
  if (event === undefined) throw new Error("expected a purge event");
  return expectActivityLogProof(
    "store.grounded-memory.purged.count",
    formatActivityLogProofLine(event),
  );
}

function memoryPayload(): string {
  return JSON.stringify({ groundingKind: "connected-context", memory: { text: bigText() } });
}

function bigText(): string {
  return `${MARKER} `.repeat(4_000);
}

/** A real on-disk store file at schema 90 whose connection stays open, like a running process. */
function seedStoreAtV90(
  rows: readonly (readonly [string, string | null])[],
  checkpoint: boolean,
): DatabaseSync {
  const db = track(new DatabaseSync(dbPath));
  db.exec("PRAGMA journal_mode = WAL");
  runMigrations(db);
  rewindSchemaFixture(db, GROUNDED_MEMORY_PURGE_SCHEMA_VERSION - 1);
  db.exec(
    "INSERT INTO projects (path, name, favorite, created_at, last_opened_at) VALUES ('/p', 'p', 0, 1, 1)",
  );
  db.exec(
    "INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at) VALUES ('c1', '/p', 't', 'm', 1, 1)",
  );
  const insert = db.prepare(
    "INSERT INTO chat_messages (id, chat_id, role, content, timestamp, grounded_answer_json) VALUES (?, 'c1', 'assistant', 'x', ?, ?)",
  );
  db.exec("BEGIN");
  rows.forEach(([id, raw], index) => {
    insert.run(id, index + 2, raw);
  });
  db.exec("COMMIT");
  if (checkpoint) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return db;
}

function closeAll(): void {
  for (const db of open.splice(0)) {
    if (db.isOpen) db.close();
  }
}

/** How many scrubs the store on disk still owes, read on a connection of its own. */
function owedScrubs(): number {
  const db = new DatabaseSync(dbPath);
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM store_pending_scrubs").get()?.n);
  } finally {
    db.close();
  }
}

/** Migrates with a checkpoint that throws and returns what reached the diagnostic channel. */
function migrateWithFailingCheckpoint(
  db: DatabaseSync,
  sink: ServerLogSink,
): readonly ServerDiagnosticRecord[] {
  const records: ServerDiagnosticRecord[] = [];
  const record = vi
    .spyOn(defaultServerDiagnosticSink, "record")
    .mockImplementation((entry) => records.push(entry));
  const realPrepare = db.prepare.bind(db);
  const prepare = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql === "PRAGMA wal_checkpoint(TRUNCATE)") throw new Error("injected checkpoint failure");
    return realPrepare(sql);
  });
  try {
    runMigrations(db, sink);
  } finally {
    prepare.mockRestore();
    record.mockRestore();
  }
  return records;
}

function fileHas(path: string, marker: string): boolean {
  return existsSync(path) && readFileSync(path).includes(marker);
}

function rawAnswer(db: DatabaseSync, id: string): string | null {
  const row = db
    .prepare("SELECT grounded_answer_json AS raw FROM chat_messages WHERE id = ?")
    .get(id);
  return (row?.raw as string | null | undefined) ?? null;
}

describe("stored memory text leaves the files at the live store boundary (#4215)", () => {
  it("scrubs the database file and the log when the text started in the database file", () => {
    seedStoreAtV90([["a1", memoryPayload()]], true);
    expect(fileHas(dbPath, MARKER)).toBe(true);
    const { sink, events } = recordingSink();
    const live = track(openNodeUiDatabase(dbPath, sink));
    expect(live.isOpen).toBe(true);
    expect(fileHas(dbPath, MARKER)).toBe(false);
    expect(fileHas(`${dbPath}-wal`, MARKER)).toBe(false);
    expect(purgeLine(events)).toMatchObject({ purgedCount: 1, walCheckpoint: "complete" });
  });

  it("scrubs the database file and the log when the text started only in the log", () => {
    seedStoreAtV90([["a1", memoryPayload()]], false);
    expect(fileHas(`${dbPath}-wal`, MARKER)).toBe(true);
    expect(fileHas(dbPath, MARKER)).toBe(false);
    const { sink, events } = recordingSink();
    const live = track(openNodeUiDatabase(dbPath, sink));
    expect(live.isOpen).toBe(true);
    expect(fileHas(dbPath, MARKER)).toBe(false);
    expect(fileHas(`${dbPath}-wal`, MARKER)).toBe(false);
    expect(purgeLine(events)).toMatchObject({ purgedCount: 1, walCheckpoint: "complete" });
  });

  it("completes for thousands of rows and leaves the write-ahead log empty", () => {
    const rows = Array.from({ length: 5_000 }, (_, index): readonly [string, string] => [
      `a${String(index)}`,
      JSON.stringify({
        groundingKind: "connected-context",
        memory: { text: `${MARKER} ${"m".repeat(3_000)}` },
      }),
    ]);
    seedStoreAtV90(rows, false);
    const { sink, events } = recordingSink();
    const live = track(openNodeUiDatabase(dbPath, sink));
    expect(purgeLine(events)).toMatchObject({ purgedCount: 5_000, walCheckpoint: "complete" });
    expect(fileHas(dbPath, MARKER)).toBe(false);
    expect(statSync(`${dbPath}-wal`).size).toBe(0);
    expect(rawAnswer(live, "a4999")).toBe(JSON.stringify({ groundingKind: "connected-context" }));
  });

  it("reports a busy checkpoint instead of claiming the removal", () => {
    seedStoreAtV90([["a1", memoryPayload()]], false);
    const reader = track(new DatabaseSync(dbPath));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM chat_messages").get();
    const { sink, events } = recordingSink();
    const writer = track(new DatabaseSync(dbPath));
    runMigrations(writer, sink);
    expect(purgeLine(events)).toMatchObject({
      purgedCount: 1,
      walCheckpoint: "busy",
      phase: "migration",
    });
  });

  it("reports a checkpoint that throws as failed and keeps the committed migration", () => {
    const db = seedStoreAtV90([["a1", memoryPayload()]], false);
    const { sink, events } = recordingSink();
    migrateWithFailingCheckpoint(db, sink);
    // The purge stays committed and the failed checkpoint stops no later migration.
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(GROUNDED_MEMORY_PURGE_SCHEMA_VERSION);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(SCHEMA_VERSION);
    expect(purgeLine(events)).toMatchObject({ purgedCount: 1, walCheckpoint: "failed" });
  });

  it("records the cause of a failed checkpoint on the diagnostic channel", () => {
    const db = seedStoreAtV90([["a1", memoryPayload()]], false);
    const records = migrateWithFailingCheckpoint(db, recordingSink().sink);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      operation: PURGE_OP,
      source: "store.grounded-memory-purge.scrub-store-files",
      errorClass: "Error",
    });
    expect(JSON.stringify(records[0])).not.toContain("injected checkpoint failure");
  });

  it("does not checkpoint when no row changed", () => {
    seedStoreAtV90([["a1", JSON.stringify({ groundingKind: "connected-context" })]], false);
    const { sink, events } = recordingSink();
    track(openNodeUiDatabase(dbPath, sink));
    expect(purgeLine(events)).toMatchObject({
      purgedCount: 0,
      clearedInvalidCount: 0,
      walCheckpoint: "not-needed",
      phase: "migration",
    });
    expect(owedScrubs()).toBe(0);
  });
});

describe("a scrub the migrating open could not finish is finished by a later open (#4215)", () => {
  it("scrubs both files on the next open after a reader held the log", () => {
    seedStoreAtV90([["a1", memoryPayload()]], true);
    const reader = track(new DatabaseSync(dbPath));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM chat_messages").get();
    const writer = track(new DatabaseSync(dbPath));
    runMigrations(writer, recordingSink().sink);
    expect(owedScrubs()).toBe(1);
    // The rows are clean, the files are not: the old page is still in the database file.
    expect(fileHas(dbPath, MARKER)).toBe(true);
    reader.exec("COMMIT");
    closeAll();

    const { sink, events } = recordingSink();
    track(openNodeUiDatabase(dbPath, sink));
    expect(purgeLine(events)).toMatchObject({
      purgedCount: 1,
      clearedInvalidCount: 0,
      walCheckpoint: "complete",
      phase: "resumed",
    });
    expect(fileHas(dbPath, MARKER)).toBe(false);
    expect(fileHas(`${dbPath}-wal`, MARKER)).toBe(false);
    expect(owedScrubs()).toBe(0);
  });

  it("scrubs on the next open after the checkpoint failed or the process stopped before it", () => {
    const db = seedStoreAtV90([["a1", memoryPayload()]], false);
    migrateWithFailingCheckpoint(db, recordingSink().sink);
    expect(owedScrubs()).toBe(1);
    expect(fileHas(`${dbPath}-wal`, MARKER)).toBe(true);
    closeAll();

    const { sink, events } = recordingSink();
    track(openNodeUiDatabase(dbPath, sink));
    expect(purgeLine(events)).toMatchObject({ walCheckpoint: "complete", phase: "resumed" });
    expect(fileHas(dbPath, MARKER)).toBe(false);
    expect(fileHas(`${dbPath}-wal`, MARKER)).toBe(false);
  });

  it("keeps the scrub owed and says so while a reader still holds the log", () => {
    seedStoreAtV90([["a1", memoryPayload()]], true);
    const reader = track(new DatabaseSync(dbPath));
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM chat_messages").get();
    const writer = track(new DatabaseSync(dbPath));
    runMigrations(writer, recordingSink().sink);

    const { sink, events } = recordingSink();
    runMigrations(track(new DatabaseSync(dbPath)), sink);
    expect(purgeLine(events)).toMatchObject({ walCheckpoint: "busy", phase: "resumed" });
    expect(owedScrubs()).toBe(1);
  });

  it("opens a store that an earlier build of this change left at the purge version without the table", () => {
    seedStoreAtV90([["a1", JSON.stringify({ groundingKind: "connected-context" })]], false);
    track(openNodeUiDatabase(dbPath, recordingSink().sink));
    closeAll();
    const edit = new DatabaseSync(dbPath);
    edit.exec("DROP TABLE store_pending_scrubs");
    edit.close();

    const { sink, events } = recordingSink();
    const live = track(openNodeUiDatabase(dbPath, sink));
    expect(live.isOpen).toBe(true);
    expect(events.some((event) => event.op === PURGE_OP)).toBe(false);
  });

  it("opens the store and records the cause when the owed scrub cannot be read", () => {
    seedStoreAtV90([["a1", memoryPayload()]], false);
    track(openNodeUiDatabase(dbPath, recordingSink().sink));
    closeAll();
    const edit = new DatabaseSync(dbPath);
    edit.exec("DROP TABLE store_pending_scrubs");
    edit.exec("CREATE TABLE store_pending_scrubs (other TEXT)");
    edit.close();

    const records: ServerDiagnosticRecord[] = [];
    const record = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation((entry) => records.push(entry));
    try {
      expect(track(openNodeUiDatabase(dbPath, recordingSink().sink)).isOpen).toBe(true);
    } finally {
      record.mockRestore();
    }
    // Two scrubs keep what they owe in this table, and each names its own failed read.
    expect(records.map((entry) => entry.source)).toEqual([
      "store.grounded-memory-purge.read-owed-scrub",
      "store.chat-erasure.resume",
    ]);
  });

  it("reports a completed scrub as complete when only emptying the log afterwards fails", () => {
    const db = seedStoreAtV90([["a1", memoryPayload()]], false);
    const { sink, events } = recordingSink();
    const records: ServerDiagnosticRecord[] = [];
    const record = vi
      .spyOn(defaultServerDiagnosticSink, "record")
      .mockImplementation((entry) => records.push(entry));
    const realPrepare = db.prepare.bind(db);
    let checkpoints = 0;
    const prepare = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql === "PRAGMA wal_checkpoint(TRUNCATE)") {
        checkpoints += 1;
        if (checkpoints === 2) throw new Error("injected second checkpoint failure");
      }
      return realPrepare(sql);
    });
    try {
      runMigrations(db, sink);
    } finally {
      prepare.mockRestore();
      record.mockRestore();
    }
    expect(purgeLine(events)).toMatchObject({ purgedCount: 1, walCheckpoint: "complete" });
    expect(owedScrubs()).toBe(0);
    expect(records.map((entry) => entry.source)).toEqual([
      "store.grounded-memory-purge.empty-log-after-scrub",
    ]);
  });

  it("writes no purge line on an open that owes nothing", () => {
    seedStoreAtV90([["a1", memoryPayload()]], false);
    track(openNodeUiDatabase(dbPath, recordingSink().sink));
    closeAll();
    const { sink, events } = recordingSink();
    track(openNodeUiDatabase(dbPath, sink));
    expect(events.some((event) => event.op === PURGE_OP)).toBe(false);
  });
});

describe("rows the removal cannot clean in place (#4215)", () => {
  it("clears a stored answer that is not valid JSON, counts it and reads back as no answer", () => {
    seedStoreAtV90(
      [
        ["a1", memoryPayload()],
        ["a2", `{"memory": "${MARKER}`],
      ],
      false,
    );
    const { sink, events } = recordingSink();
    const live = track(openNodeUiDatabase(dbPath, sink));
    expect(purgeLine(events)).toMatchObject({ purgedCount: 1, clearedInvalidCount: 1 });
    expect(rawAnswer(live, "a2")).toBeNull();
    expect(fileHas(dbPath, MARKER)).toBe(false);
    expect(fileHas(`${dbPath}-wal`, MARKER)).toBe(false);
    const store = buildUiStoreOverDatabase(live);
    expect(store.findMessageById("a2")?.groundedAnswer).toBeUndefined();
  });

  it("removes every copy of a memory key that a hand-edited row repeats", () => {
    const db = track(new DatabaseSync(":memory:"));
    runMigrations(db);
    rewindSchemaFixture(db, GROUNDED_MEMORY_PURGE_SCHEMA_VERSION - 1);
    db.exec(
      "INSERT INTO projects (path, name, favorite, created_at, last_opened_at) VALUES ('/p', 'p', 0, 1, 1)",
    );
    db.exec(
      "INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at) VALUES ('c1', '/p', 't', 'm', 1, 1)",
    );
    const triple = `{"groundingKind":"x","memory":{"t":"${MARKER}-1"},"memory":{"t":"${MARKER}-2"},"memory":{"t":"${MARKER}-3"}}`;
    db.prepare(
      "INSERT INTO chat_messages (id, chat_id, role, content, timestamp, grounded_answer_json) VALUES ('d1', 'c1', 'assistant', 'x', 2, ?)",
    ).run(triple);
    expect(purgeStoredGroundedMemory(db)).toEqual({ purgedCount: 1, clearedInvalidCount: 0 });
    expect(rawAnswer(db, "d1")).toBe('{"groundingKind":"x"}');
  });
});

describe("a failed or throwing removal leaves nothing behind (#4215)", () => {
  function triggerAbortingUpdates(db: DatabaseSync): void {
    db.exec(
      "CREATE TRIGGER abort_update BEFORE UPDATE ON chat_messages BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
  }

  it.each([
    ["OFF", 0],
    ["FAST", 2],
  ])("restores secure_delete %s when the update throws", (setting, value) => {
    const db = track(new DatabaseSync(dbPath));
    runMigrations(db);
    db.exec(
      "INSERT INTO projects (path, name, favorite, created_at, last_opened_at) VALUES ('/p', 'p', 0, 1, 1)",
    );
    db.exec(
      "INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at) VALUES ('c1', '/p', 't', 'm', 1, 1)",
    );
    db.prepare(
      "INSERT INTO chat_messages (id, chat_id, role, content, timestamp, grounded_answer_json) VALUES ('a1', 'c1', 'assistant', 'x', 2, ?)",
    ).run(memoryPayload());
    db.exec(`PRAGMA secure_delete = ${setting}`);
    triggerAbortingUpdates(db);
    expect(() => purgeStoredGroundedMemory(db)).toThrow(/injected/);
    expect(db.prepare("PRAGMA secure_delete").get()?.secure_delete).toBe(value);
  });

  it("keeps schema 90, writes no purge line and restores secure_delete when the commit fails", () => {
    const db = seedStoreAtV90([["a1", memoryPayload()]], false);
    const { sink, events } = recordingSink();
    const realExec = db.exec.bind(db);
    const exec = vi.spyOn(db, "exec").mockImplementation((sql: string): void => {
      if (sql === "COMMIT") throw new Error("injected commit failure");
      realExec(sql);
    });
    try {
      expect(() => {
        runMigrations(db, sink);
      }).toThrow(/injected commit failure/);
    } finally {
      exec.mockRestore();
    }
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(
      GROUNDED_MEMORY_PURGE_SCHEMA_VERSION - 1,
    );
    expect(events.some((event) => event.op === PURGE_OP)).toBe(false);
    expect(db.prepare("PRAGMA secure_delete").get()?.secure_delete).toBe(0);
    expect(rawAnswer(db, "a1")).toContain(MARKER);
  });
});
