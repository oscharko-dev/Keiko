import { describe, expect, it } from "vitest";
import {
  rewindEncryptedFixtureSchema,
  rewindPlaintextFixtureSchema,
} from "../../../tests/support/memory-migration-fixture.js";
import { DatabaseSync } from "node:sqlite";
import {
  MEMORY_VAULT_SCHEMA_VERSION,
  MIGRATIONS,
  flushPlaintextResidueWithRetry,
  runMigrations,
} from "./schema.js";
import { insertPreV17MemoryRow, makeRecord, memId, TEST_CIPHER } from "./_support.js";
import {
  getAccessStatsRows,
  getConversationTouchRows,
  recordAccessRows,
  recordLearnedConfirmationRows,
  recordUseRows,
} from "./access.js";
import { encodeVectorLE } from "./embeddings.js";
import { hasSemanticallySimilarForgetTombstoneRow } from "./tombstones.js";
import type { MemoryVaultLogEvent, MemoryVaultLogSink } from "./vault-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

function openMemDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number };
  return row.user_version ?? 0;
}

// KEIKO-0573: runMigrations filters and applies pending migrations in declaration order (no
// .sort()), so the array's order-of-declaration is trusted to equal ascending version order.
// This test pins the invariant so a future migration added out of position fails here before it
// can reach a real on-disk database.
describe("MEMORY_VAULT MIGRATIONS ordering (KEIKO-0573)", () => {
  it("starts at version 1 and is strictly increasing", () => {
    expect(MIGRATIONS.length).toBeGreaterThan(0);
    expect(MIGRATIONS[0]?.version).toBe(1);
    let previous = 0;
    for (const m of MIGRATIONS) {
      expect(m.version).toBeGreaterThan(previous);
      previous = m.version;
    }
  });
});

function schemaInventory(db: DatabaseSync): readonly unknown[] {
  return db
    .prepare(
      `
    SELECT m.type, m.name, m.tbl_name, c.name AS columnName, c.type AS columnType
    FROM sqlite_schema AS m LEFT JOIN pragma_table_info(m.name) AS c ON m.type = 'table'
    WHERE m.name NOT LIKE 'sqlite_%' ORDER BY m.type, m.name, c.cid
  `,
    )
    .all();
}

describe("historical memory vault fixtures", () => {
  it.each([1, 16, 17, 19] as const)("matches the production migrations through v%i", (version) => {
    const historical = openMemDb();
    const fixture = openMemDb();
    try {
      for (const migration of MIGRATIONS) {
        if (migration.version <= version) historical.exec(migration.sql);
      }
      runMigrations(fixture, TEST_CIPHER);
      if (version === 1) rewindPlaintextFixtureSchema(fixture);
      else rewindEncryptedFixtureSchema(fixture, version);
      expect(userVersion(fixture)).toBe(version);
      expect(schemaInventory(fixture)).toEqual(schemaInventory(historical));
    } finally {
      historical.close();
      fixture.close();
    }
  });
});

describe("runMigrations", () => {
  it("brings a fresh DB to the current schema version", () => {
    const db = openMemDb();
    runMigrations(db, TEST_CIPHER);
    expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
    db.close();
  });

  it("is idempotent on re-run", () => {
    const db = openMemDb();
    runMigrations(db, TEST_CIPHER);
    runMigrations(db, TEST_CIPHER);
    expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
    db.close();
  });

  it("migrates an empty user_version=0 DB forward to the current version", () => {
    const db = openMemDb();
    expect(userVersion(db)).toBe(0);
    runMigrations(db, TEST_CIPHER);
    expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
    db.close();
  });

  it("lands a fresh DB on the current schema head even though encryption keys to v2", () => {
    // Regression guard: the encryption sweep is keyed to ENCRYPTION_VERSION (2) but must NOT pin
    // user_version to 2 — later DDL migrations own the head.
    const db = openMemDb();
    runMigrations(db, TEST_CIPHER);
    expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
    db.close();
  });

  it("upgrades a v2 DB forward to the current schema head by applying only later DDL", () => {
    const db = openMemDb();
    for (const migration of MIGRATIONS.filter(({ version }) => version <= 2))
      db.exec(migration.sql);
    db.exec("PRAGMA user_version = 2");
    runMigrations(db, TEST_CIPHER);
    expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
    const hasAccess = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'memory_access'")
      .get() as { name?: string } | undefined;
    expect(hasAccess?.name).toBe("memory_access");
    const tombstoneColumns = db
      .prepare("PRAGMA table_info(memory_tombstones)")
      .all() as unknown as readonly { name: string }[];
    expect(tombstoneColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["reviewer_id", "original_status", "body_hash"]),
    );
    const retrievalIndex = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name = ?")
      .get("idx_memories_scope_created") as { name?: string } | undefined;
    expect(retrievalIndex?.name).toBe("idx_memories_scope_created");
    const embeddingIdentityIndex = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name = ?")
      .get("idx_embeddings_identity") as { name?: string } | undefined;
    expect(embeddingIdentityIndex?.name).toBe("idx_embeddings_identity");
    db.close();
  });

  // A vault created at v12 kept one shared latest touch; v13 carries it into the touching chat's row.
  it("carries a v12 vault's latest touches into each chat's own row (#4212)", () => {
    const db = openMemDb();
    for (const migration of MIGRATIONS.filter(({ version }) => version <= 12)) {
      db.exec(migration.sql);
    }
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`INSERT INTO memory_access
      (memory_id, last_accessed_at, access_count, last_used_at, last_used_conversation_id,
       last_accessed_conversation_id)
      VALUES ('m1', 100, 1, 200, 'chat-b', 'chat-a'), ('m2', 300, 1, 400, 'chat-c', 'chat-c'),
             ('m3', 0, 0, NULL, NULL, NULL)`);
    db.exec("PRAGMA user_version = 12");
    runMigrations(db, TEST_CIPHER);
    expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
    expect(
      db
        .prepare(
          "SELECT memory_id, conversation_id, confirmed_at, used_at FROM memory_conversation_touches ORDER BY memory_id, conversation_id",
        )
        .all(),
    ).toEqual([
      { memory_id: "m1", conversation_id: "chat-a", confirmed_at: 100, used_at: null },
      { memory_id: "m1", conversation_id: "chat-b", confirmed_at: null, used_at: 200 },
      { memory_id: "m2", conversation_id: "chat-c", confirmed_at: 300, used_at: 400 },
    ]);
    const accessColumns = (
      db.prepare("PRAGMA table_info(memory_access)").all() as unknown as readonly { name: string }[]
    ).map((column) => column.name);
    expect(accessColumns).not.toContain("last_used_conversation_id");
    expect(accessColumns).not.toContain("last_accessed_conversation_id");
    db.close();
  });

  it("retains a v14 forgotten vector and its conservative comparison across a store upgrade", () => {
    const db = openMemDb();
    try {
      for (const migration of MIGRATIONS.filter(({ version }) => version <= 14))
        db.exec(migration.sql);
      db.exec("PRAGMA user_version = 14");
      const vector = Float32Array.from([1, 0]);
      const scope = { kind: "global" } as const;
      db.prepare(
        "INSERT INTO memory_tombstones (id,memory_id,scope_kind,scope_coordinate,type,forgotten_at,forgetter_surface,body_embedding) VALUES (?,?,?,?,?,?,?,?)",
      ).run(
        "legacy-row",
        "original-v14",
        scope.kind,
        "",
        "preference",
        100,
        "test",
        TEST_CIPHER.sealBytes(encodeVectorLE(vector)),
      );
      runMigrations(db, TEST_CIPHER);
      expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
      expect(
        db
          .prepare("SELECT body_embedding_space AS space FROM memory_tombstones WHERE id = ?")
          .get("legacy-row")?.space,
      ).toBeNull();
      expect(
        hasSemanticallySimilarForgetTombstoneRow(
          db,
          scope,
          TEST_CIPHER,
          { provider: "local", modelId: "current", metric: "cosine", vector },
          0.95,
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("preserves v13 touches and counts new learning positions once", () => {
    const db = openMemDb();
    try {
      for (const migration of MIGRATIONS.filter(({ version }) => version <= 13)) {
        db.exec(migration.sql);
      }
      db.exec("PRAGMA user_version = 13");
      const record = makeRecord({ id: memId("migration-confirmation") });
      insertPreV17MemoryRow(db, record);
      recordAccessRows(db, [record.id], 1_000, "chat-a");
      recordUseRows(db, [record.id], 1_100, "chat-a");

      runMigrations(db, TEST_CIPHER);
      expect(userVersion(db)).toBe(MEMORY_VAULT_SCHEMA_VERSION);
      expect(getConversationTouchRows(db, "chat-a").get(record.id)).toEqual({
        confirmedAt: 1_000,
        usedAt: 1_100,
      });
      const first = { timestamp: 1_500, rowid: 4 };
      const second = { ...first, rowid: 6 };
      expect(recordLearnedConfirmationRows(db, record.id, "chat-a", first, 2_000)).toBe(true);
      expect(recordLearnedConfirmationRows(db, record.id, "chat-a", first, 2_100)).toBe(false);
      expect(recordLearnedConfirmationRows(db, record.id, "chat-a", second, 2_200)).toBe(true);
      expect(recordLearnedConfirmationRows(db, record.id, "chat-a", first, 2_300)).toBe(false);
      expect(getAccessStatsRows(db, [record.id]).get(record.id)).toMatchObject({
        accessCount: 3,
        lastAccessedAt: 2_200,
      });
      expect(getConversationTouchRows(db, "chat-a").get(record.id)).toEqual({
        confirmedAt: 1_500,
        usedAt: 1_100,
      });
    } finally {
      db.close();
    }
  });

  it("refuses to open a schema newer than this binary supports", () => {
    const db = openMemDb();
    db.exec(`PRAGMA user_version = ${String(MEMORY_VAULT_SCHEMA_VERSION + 1)}`);
    expect(() => {
      runMigrations(db, TEST_CIPHER);
    }).toThrow(/newer than this binary supports/i);
    db.close();
  });

  it("creates every table", () => {
    const db = openMemDb();
    runMigrations(db, TEST_CIPHER);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as unknown as readonly { name: string }[];
    expect(tables.map((t) => t.name)).toEqual([
      "memories",
      "memory_access",
      "memory_conversation_touches",
      "memory_edges",
      "memory_embeddings",
      "memory_learning_failures",
      "memory_message_sources",
      "memory_tombstones",
      "memory_vault_secrets",
    ]);
    db.close();
  });

  it("creates the expected indexes", () => {
    const db = openMemDb();
    runMigrations(db, TEST_CIPHER);
    const idx = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name",
      )
      .all() as unknown as readonly { name: string }[];
    expect(idx.map((i) => i.name)).toEqual([
      "idx_edges_from",
      "idx_edges_from_created",
      "idx_edges_to",
      "idx_edges_to_created",
      "idx_embeddings_identity",
      "idx_memories_body_hash_pending",
      "idx_memories_pinned",
      "idx_memories_scope",
      "idx_memories_scope_body_hash",
      "idx_memories_scope_created",
      "idx_memories_scope_evidence_hash",
      "idx_memories_scope_status",
      "idx_memories_scope_type",
      "idx_memories_updated_at",
      "idx_memories_valid_until",
      "idx_memory_access_last",
      "idx_memory_message_source_lookup",
      "idx_tombstones_memory_id",
      "idx_tombstones_scope",
      "idx_tombstones_scope_body_hash",
      "idx_tombstones_scope_evidence_hash",
      "idx_tombstones_scope_forgotten",
      "idx_tombstones_scope_forgotten_vector",
    ]);
    db.close();
  });
});

describe("STRICT-table type enforcement", () => {
  it("rejects a wrong-type insert via raw prepare", () => {
    const db = openMemDb();
    runMigrations(db, TEST_CIPHER);
    // confidence is REAL NOT NULL; passing a TEXT-shaped non-numeric value should error under STRICT.
    expect(() =>
      db
        .prepare(
          "INSERT INTO memories (id, schema_version, type, scope_kind, scope_coordinate, body, " +
            "status, sensitivity, confidence, valid_from, tags_json, source_kind, captured_at, " +
            "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          "m1",
          "1",
          "preference",
          "user",
          "u-1",
          "body",
          "active",
          "internal",
          "not-a-number",
          1,
          "[]",
          "user",
          1,
          1,
          1,
        ),
    ).toThrow();
    db.close();
  });
});

// ─── Post-migration WAL checkpoint hardening (#2906 KEIKO-0713, KEIKO-0877) ─────
// The v1→v2 encryption upgrade path calls `PRAGMA wal_checkpoint(TRUNCATE)` outside the
// migration transaction to reclaim pages that held plaintext. A transient checkpoint
// failure (a busy contending reader, or the checkpoint statement itself throwing) must
// not turn a successful encryption upgrade into a spurious vault-open error, but it
// also must not be swallowed silently.
//
// The helper is exercised directly with a fake DatabaseSync that only implements the one
// call the flush issues (`db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()`), so the
// retry + report behavior is tested against exactly the shape SQLite would return without
// reconstructing an end-to-end v1→v-current migration timeline.
describe("flushPlaintextResidueWithRetry", () => {
  type CheckpointOutcome =
    | Partial<{ busy: number; log: number; checkpointed: number }>
    | { readonly kind: "throw"; readonly cause: Error };

  interface FakeDb {
    readonly db: DatabaseSync;
    readonly calls: { count: number };
  }

  function fakeDbFor(nextOutcome: () => CheckpointOutcome): FakeDb {
    const calls = { count: 0 };
    const fake: unknown = {
      prepare(sql: string): unknown {
        if (sql !== "PRAGMA wal_checkpoint(TRUNCATE)") {
          throw new Error(`unexpected prepare: ${sql}`);
        }
        return {
          get(): unknown {
            calls.count += 1;
            const outcome = nextOutcome();
            if ((outcome as { kind?: string }).kind === "throw") {
              throw (outcome as { cause: Error }).cause;
            }
            return outcome;
          },
        };
      },
    };
    return { db: fake as DatabaseSync, calls };
  }

  function collectingSink(): {
    readonly sink: MemoryVaultLogSink;
    readonly events: MemoryVaultLogEvent[];
  } {
    const events: MemoryVaultLogEvent[] = [];
    return {
      sink: {
        write(event: MemoryVaultLogEvent): void {
          events.push(event);
        },
      },
      events,
    };
  }

  it("returns immediately when the checkpoint reports busy=0 on the first attempt", () => {
    const fake = fakeDbFor(() => ({ busy: 0, log: 0, checkpointed: 0 }));
    const { sink, events } = collectingSink();
    expect(() => {
      flushPlaintextResidueWithRetry(fake.db, sink);
    }).not.toThrow();
    expect(fake.calls.count).toBe(1);
    expect(
      events.find((e) => e.op === "memory-vault.store.encryption-checkpoint-degraded"),
    ).toBeUndefined();
  });

  it("does not propagate a checkpoint-statement exception out of the flush", () => {
    const fake = fakeDbFor(() => ({
      kind: "throw",
      cause: new Error("simulated wal_checkpoint hiccup"),
    }));
    const { sink, events } = collectingSink();
    expect(() => {
      flushPlaintextResidueWithRetry(fake.db, sink);
    }).not.toThrow();
    const degraded = events.find(
      (e) => e.op === "memory-vault.store.encryption-checkpoint-degraded",
    );
    expect(degraded).toBeDefined();
    expect(degraded?.errorKind).toBe("durability-failed");
    expect(degraded?.extra?.attempts).toBe(3);
    expect(degraded?.extra?.busy).toBe(false);
    expect(degraded?.extra?.failureKind).toBe("Error");
    expect(fake.calls.count).toBe(3);
  });

  it("retries on busy=1 and reports a degraded checkpoint once retries are exhausted", () => {
    const fake = fakeDbFor(() => ({ busy: 1, log: 42, checkpointed: 0 }));
    const { sink, events } = collectingSink();
    flushPlaintextResidueWithRetry(fake.db, sink);
    expect(fake.calls.count).toBe(3);
    const degraded = events.find(
      (e) => e.op === "memory-vault.store.encryption-checkpoint-degraded",
    );
    expect(degraded).toBeDefined();
    expect(degraded?.errorKind).toBe("durability-failed");
    expect(degraded?.extra?.attempts).toBe(3);
    expect(degraded?.extra?.busy).toBe(true);
    expect(degraded?.extra?.failureKind).toBe("checkpoint-busy-retries-exhausted");
    const persisted = expectActivityLogProof(
      "memory-vault.store.encryption-checkpoint-degraded.state",
      formatActivityLogProofLine(degraded ?? {}),
    );
    expect(persisted).toMatchObject({
      attempts: 3,
      busy: true,
      failureKind: "checkpoint-busy-retries-exhausted",
    });
  });

  it("stops retrying after the first non-busy success (busy=1 then busy=0)", () => {
    const outcomes: CheckpointOutcome[] = [
      { busy: 1, log: 42, checkpointed: 0 },
      { busy: 0, log: 42, checkpointed: 42 },
      { busy: 0, log: 0, checkpointed: 0 },
    ];
    let index = 0;
    const fake = fakeDbFor(() => outcomes[index++] ?? { busy: 0, log: 0, checkpointed: 0 });
    const { sink, events } = collectingSink();
    flushPlaintextResidueWithRetry(fake.db, sink);
    expect(fake.calls.count).toBe(2);
    expect(
      events.find((e) => e.op === "memory-vault.store.encryption-checkpoint-degraded"),
    ).toBeUndefined();
  });

  // #2906 KEIKO-0877 follow-up: SQLite can report busy=0 for a PARTIAL checkpoint -- fewer frames
  // checkpointed than the WAL currently holds. Treating busy===0 alone as "done" (the pre-fix
  // behavior) would return immediately here and never reclaim the remaining plaintext-holding WAL
  // frames. This must retry exactly like a busy=1 result and, once the retry budget is exhausted,
  // report the same degraded diagnostic.
  it("retries a partial checkpoint (busy=0 but checkpointed < log) and reports it degraded", () => {
    const fake = fakeDbFor(() => ({ busy: 0, log: 42, checkpointed: 10 }));
    const { sink, events } = collectingSink();
    flushPlaintextResidueWithRetry(fake.db, sink);
    expect(fake.calls.count).toBe(3);
    const degraded = events.find(
      (e) => e.op === "memory-vault.store.encryption-checkpoint-degraded",
    );
    expect(degraded).toBeDefined();
    expect(degraded?.errorKind).toBe("durability-failed");
    expect(degraded?.extra?.attempts).toBe(3);
    // busy===0 on every attempt, so the degraded report's own "busy" summary must reflect that
    // (not misreport a partial checkpoint as a busy-contention one).
    expect(degraded?.extra?.busy).toBe(false);
    expect(degraded?.extra?.failureKind).toBe("checkpoint-incomplete-retries-exhausted");
  });

  // A malformed/short PRAGMA result row (missing or non-integer columns) must fail closed into
  // the retry/report path instead of being parsed as a trivially-satisfied busy=0/log=0/
  // checkpointed=0 result -- the pre-fix `typeof row?.busy === "number" ? row.busy : 0` fallback
  // would have silently treated this as a complete checkpoint on the very first attempt.
  it("treats a malformed checkpoint row as degraded rather than a trivially-satisfied success", () => {
    const fake = fakeDbFor(() => ({}));
    const { sink, events } = collectingSink();
    flushPlaintextResidueWithRetry(fake.db, sink);
    expect(fake.calls.count).toBe(3);
    const degraded = events.find(
      (e) => e.op === "memory-vault.store.encryption-checkpoint-degraded",
    );
    expect(degraded).toBeDefined();
    expect(degraded?.errorKind).toBe("durability-failed");
    expect(degraded?.extra?.attempts).toBe(3);
    expect(degraded?.extra?.busy).toBe(false);
    expect(degraded?.extra?.failureKind).toBe("checkpoint-result-malformed");
  });
});
