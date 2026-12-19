import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MemoryId, MemoryRecord, MemoryUserId } from "@oscharko-dev/keiko-contracts";
import {
  createMemoryVault,
  MEMORY_DB_FILENAME,
  type MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import { persistCapturedMemory } from "./memory-capture-persistence.js";
import { supersedeMemoryFact } from "./memory-learned-facts.js";

const roots: string[] = [];
const vaults: MemoryVaultStore[] = [];

afterEach(() => {
  for (const vault of vaults.splice(0)) vault.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function vault(memoryDir = freshRoot()): MemoryVaultStore {
  const store = createMemoryVault({ memoryDir, redactString: (value) => value });
  vaults.push(store);
  return store;
}

function freshRoot(): string {
  const memoryDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-capture-persistence-"));
  roots.push(memoryDir);
  return memoryDir;
}

function record(
  status: "proposed" | "accepted",
  updatedAt = 100,
  id = "canonical-memory",
  sensitivity: MemoryRecord["provenance"]["sensitivity"] = "public",
): MemoryRecord {
  return {
    id: id as MemoryId,
    schemaVersion: "1",
    scope: { kind: "user", userId: "operator" as MemoryUserId },
    type: "preference",
    body: "Use deterministic capture persistence.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: updatedAt,
      confidence: 0.9,
      sensitivity,
    },
    validity: { validFrom: updatedAt },
    status,
    pinned: false,
    tags: [],
    createdAt: 100,
    updatedAt,
  };
}

describe("persistCapturedMemory", () => {
  it("reuses the original canonical capture after a V17 vault upgrade while rejecting changed identity", () => {
    const root = freshRoot();
    const dbPath = join(root, MEMORY_DB_FILENAME);
    const before = createMemoryVault({ memoryDir: root, redactString: (value) => value });
    const original = before.insertMemory(record("accepted"));
    before.close();
    const raw = new DatabaseSync(dbPath);
    try {
      // A version 17 store has neither the v18 source surface nor the v19 evidence fingerprints.
      raw.exec("DROP INDEX idx_memories_scope_evidence_hash");
      raw.exec("DROP INDEX idx_tombstones_scope_evidence_hash");
      raw.exec("ALTER TABLE memories DROP COLUMN evidence_hash");
      raw.exec("ALTER TABLE memory_tombstones DROP COLUMN evidence_hash");
      raw.exec("ALTER TABLE memories DROP COLUMN source_surface");
      raw.exec("PRAGMA user_version = 17");
      expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: 17 });
    } finally {
      raw.close();
    }

    const upgraded = vault(root);
    const retry = record("accepted", 200);
    const observed = {
      ...retry,
      provenance: { ...retry.provenance, sourceSurface: "voice" as const },
    };
    expect(persistCapturedMemory(upgraded, observed, true)).toEqual({
      inserted: false,
      memory: original,
    });
    const changed = [
      { ...observed, body: "A different value." },
      { ...observed, scope: { kind: "global" as const } },
    ];
    for (const candidate of changed) {
      expect(() => persistCapturedMemory(upgraded, candidate, true)).toThrow(
        "Canonical memory capture conflicted.",
      );
    }
    expect(upgraded.listMemoriesByScope(original.scope)).toEqual([original]);
  });

  it("replays a canonical capture the person has since pinned, retagged and reclassified", () => {
    const store = vault();
    const original = store.insertMemory(record("accepted"));
    const edited = store.updateMemory(
      original.id,
      {
        pinned: true,
        tags: ["family"],
        provenance: { ...original.provenance, sensitivity: "confidential" },
      },
      150,
    );

    expect(persistCapturedMemory(store, record("accepted", 200), true)).toEqual({
      inserted: false,
      memory: edited,
    });
    expect(store.listMemoriesByScope(original.scope)).toEqual([edited]);
  });

  it("settles the replay of a canonical capture the person has since corrected", () => {
    const store = vault();
    const original = store.insertMemory(record("accepted"));
    const correction = { ...record("accepted", 150, "corrected"), body: "Use a corrected value." };
    const { superseded } = supersedeMemoryFact(
      store,
      correction,
      original,
      { status: original.status, updatedAt: original.updatedAt },
      "The person corrected this memory.",
    );

    expect(persistCapturedMemory(store, record("accepted", 200), true)).toEqual({
      inserted: false,
      memory: superseded,
    });
    expect(store.getMemory(original.id)?.status).toBe("superseded");
    expect(store.getMemory("corrected" as MemoryId)?.body).toBe("Use a corrected value.");
  });

  it("reuses an identical canonical candidate without inserting it twice", () => {
    const store = vault();
    expect(persistCapturedMemory(store, record("accepted"), true).inserted).toBe(true);

    expect(persistCapturedMemory(store, record("accepted"), true)).toMatchObject({
      inserted: false,
      memory: { status: "accepted" },
    });
  });

  it("preserves a proposal on replay and stores a fresh eligible statement under its own id", () => {
    const store = vault();
    const old = store.insertMemory(record("proposed"));
    expect(persistCapturedMemory(store, record("accepted", 200), true)).toEqual({
      inserted: false,
      memory: old,
    });
    expect(persistCapturedMemory(store, record("accepted", 300, "fresh"), true)).toMatchObject({
      inserted: true,
      memory: { id: "fresh", status: "accepted" },
    });
    expect(store.getMemory(old.id)).toEqual(old);
  });

  it("reuses an exact scoped body produced under a different capture id", () => {
    const store = vault();
    persistCapturedMemory(store, record("accepted", 100, "first-capture"), true);

    expect(
      persistCapturedMemory(store, record("accepted", 200, "later-capture"), true),
    ).toMatchObject({
      inserted: false,
      memory: { id: "first-capture", status: "accepted" },
    });
    expect(store.listMemoriesByScope(record("accepted").scope)).toHaveLength(1);
  });

  it("does not promote a confidential proposal through a later public capture", () => {
    const store = vault();
    store.insertMemory(record("proposed", 100, "confidential-capture", "confidential"));

    expect(
      persistCapturedMemory(store, record("accepted", 200, "public-capture", "public"), true),
    ).toMatchObject({
      inserted: true,
      memory: { id: "public-capture", status: "accepted" },
    });
    expect(store.getMemory("confidential-capture" as MemoryId)?.status).toBe("proposed");
  });
});
