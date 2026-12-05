import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryId, MemoryRecord, MemoryUserId } from "@oscharko-dev/keiko-contracts";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { persistCapturedMemory } from "./memory-capture-persistence.js";

const roots: string[] = [];
const vaults: MemoryVaultStore[] = [];

afterEach(() => {
  for (const vault of vaults.splice(0)) vault.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function vault(): MemoryVaultStore {
  const memoryDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-capture-persistence-"));
  roots.push(memoryDir);
  const store = createMemoryVault({ memoryDir, redactString: (value) => value });
  vaults.push(store);
  return store;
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
  it("reuses an identical canonical candidate without inserting it twice", () => {
    const store = vault();
    expect(persistCapturedMemory(store, record("proposed"), true).inserted).toBe(true);

    expect(persistCapturedMemory(store, record("proposed"), true)).toMatchObject({
      inserted: false,
      memory: { status: "proposed" },
    });
  });

  it("preserves a proposal on replay and stores a fresh eligible statement under its own id", () => {
    const store = vault();
    const old = persistCapturedMemory(store, record("proposed"), true).memory;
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
    persistCapturedMemory(
      store,
      record("proposed", 100, "confidential-capture", "confidential"),
      true,
    );

    expect(
      persistCapturedMemory(store, record("accepted", 200, "public-capture", "public"), true),
    ).toMatchObject({
      inserted: true,
      memory: { id: "public-capture", status: "accepted" },
    });
    expect(store.getMemory("confidential-capture" as MemoryId)?.status).toBe("proposed");
  });
});
