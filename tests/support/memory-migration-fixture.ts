import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../../packages/keiko-memory-vault/src/schema.js";
import {
  insertPreV17MemoryRow,
  makeRecord,
  memId,
} from "../../packages/keiko-memory-vault/src/_support.js";

/** Real V12 DDL with the missing legacy column observed in the startup incident. */
export function seedBrokenV12MemoryVault(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS) {
      if (migration.version > 12) break;
      db.exec(migration.sql);
    }
    db.exec(
      "PRAGMA user_version = 12; ALTER TABLE memory_access DROP COLUMN last_accessed_conversation_id",
    );
    const id = memId("memory-migration-fixture");
    insertPreV17MemoryRow(db, makeRecord({ id, body: "migration-row-canary" }));
    db.prepare(
      "INSERT INTO memory_access (memory_id, last_accessed_at, access_count) VALUES (?, 1000, 3)",
    ).run(id);
  } finally {
    db.close();
  }
}

export function memoryMigrationSnapshot(path: string): Readonly<Record<string, unknown>> {
  const db = new DatabaseSync(path);
  try {
    return {
      version: db.prepare("PRAGMA user_version").get(),
      memories: db.prepare("SELECT * FROM memories ORDER BY id").all(),
      access: db.prepare("SELECT * FROM memory_access ORDER BY memory_id").all(),
      schema: db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all(),
    };
  } finally {
    db.close();
  }
}

// Seed encrypted rows with the production writer, then remove each newer schema change once.
// All vault and server upgrade probes use the same historical layout.
export function rewindEncryptedFixtureSchema(db: DatabaseSync, version: 16 | 17 | 19): void {
  db.exec("DROP TABLE memory_learning_failures");
  db.exec("ALTER TABLE memories DROP COLUMN kind");
  if (version < 19) {
    db.exec("DROP INDEX idx_memories_scope_evidence_hash");
    db.exec("DROP INDEX idx_tombstones_scope_evidence_hash");
    db.exec("ALTER TABLE memories DROP COLUMN evidence_hash");
    db.exec("ALTER TABLE memory_tombstones DROP COLUMN evidence_hash");
    db.exec("ALTER TABLE memories DROP COLUMN source_surface");
  }
  if (version < 17) {
    db.exec("DROP INDEX idx_memories_scope_body_hash");
    db.exec("DROP INDEX idx_memories_body_hash_pending");
    db.exec("ALTER TABLE memories DROP COLUMN body_hash");
  }
  db.exec(`PRAGMA user_version = ${String(version)}`);
}

// The two on-disk migration probes seed current encrypted rows before replacing their fields
// with the historical plaintext fixture. Reopen must then apply every later DDL migration.
export function rewindPlaintextFixtureSchema(db: DatabaseSync): void {
  db.exec(`DROP TRIGGER memory_sources_insert;
    DROP TRIGGER memory_sources_update;
    DROP TABLE memory_message_sources;`);
  rewindEncryptedFixtureSchema(db, 16);
  db.exec("ALTER TABLE memories DROP COLUMN evidence_span");
  db.exec("ALTER TABLE memories DROP COLUMN source_message_ids_json");
  db.exec("DROP TABLE IF EXISTS memory_conversation_touches");
  db.exec("DROP TABLE memory_vault_secrets");
  db.exec("DROP INDEX idx_embeddings_identity");
  db.exec("DROP TABLE IF EXISTS memory_access");
  db.exec("DROP INDEX IF EXISTS idx_tombstones_scope");
  db.exec("DROP INDEX IF EXISTS idx_tombstones_memory_id");
  db.exec("DROP TABLE memory_tombstones");
  db.exec(`
    CREATE TABLE memory_tombstones (
      id TEXT NOT NULL PRIMARY KEY,
      memory_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_coordinate TEXT NOT NULL,
      type TEXT NOT NULL,
      forgotten_at INTEGER NOT NULL,
      forgetter_surface TEXT NOT NULL,
      reason TEXT
    ) STRICT;
    CREATE INDEX idx_tombstones_scope ON memory_tombstones(scope_kind, scope_coordinate);
    CREATE INDEX idx_tombstones_memory_id ON memory_tombstones(memory_id);
  `);
  db.exec("PRAGMA user_version = 1");
}
