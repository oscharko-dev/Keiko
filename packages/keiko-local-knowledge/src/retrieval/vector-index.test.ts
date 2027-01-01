import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EmbeddingModelIdentity, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_EMBEDDING, freshStore, secondConnection } from "../_support.js";
import { getCapsule } from "../capsule-lifecycle.js";
import { deleteChunksForDocument } from "../chunking/chunker-persist.js";
import { deleteVectorsForCapsule } from "../indexing/vector-persist.js";
import { openKnowledgeStore, type KnowledgeStore } from "../store.js";

import { clearUsearchAnnCacheForTests } from "./usearch-ann-index.js";
import { seedCapsuleWithVectors } from "./_support.js";
import {
  resolveVectorIndexOptions,
  searchVectorIndex,
  usearchIndexName,
  type VectorIndexSearchRequest,
} from "./vector-index.js";

function requestFor(
  store: KnowledgeStore,
  capsuleId: string,
  queryVector = new Float32Array(DEFAULT_EMBEDDING.vectorDimensions).fill(1),
): VectorIndexSearchRequest {
  const capsule = getCapsule(store, capsuleId as KnowledgeCapsuleId);
  if (capsule === undefined) throw new Error("expected seeded capsule");
  return {
    store,
    capsule,
    queryVector,
    candidateLimit: 10,
  };
}

function encryptedStore(): {
  readonly store: KnowledgeStore;
  readonly cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "keiko-usearch-encrypted-"));
  const store = openKnowledgeStore({
    dbPath: join(dir, "capsules.db"),
    protection: {
      mode: "encrypted-key-provider",
      keyProvider: {
        providerId: "test-key",
        resolveKey: () => new Uint8Array(32).fill(17),
      },
    },
  });
  return {
    store,
    cleanup: (): void => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

afterEach(() => {
  clearUsearchAnnCacheForTests();
});

describe("vector index service", () => {
  it("defaults to capability-driven USearch and carries only the approved runtime path", () => {
    expect(resolveVectorIndexOptions(undefined, {})).toMatchObject({
      mode: "auto",
      maxIndexedVectorBytes: 256 * 1024 * 1024,
    });
    expect(
      resolveVectorIndexOptions(undefined, {
        KEIKO_LOCAL_KNOWLEDGE_VECTOR_INDEX: "usearch",
        KEIKO_USEARCH_BINARY_PATH: "/approved/usearch.node",
      }),
    ).toMatchObject({
      mode: "usearch",
      usearchBinaryPath: "/approved/usearch.node",
    });
    expect(
      resolveVectorIndexOptions(undefined, {
        KEIKO_LOCAL_KNOWLEDGE_VECTOR_INDEX: "disabled",
      }),
    ).toMatchObject({ mode: "disabled" });
  });

  it("delegates to the one explicit port adapter before built-in mode handling", async () => {
    const fixture = freshStore();
    try {
      const capsule = {
        id: "cap-adapter",
        embeddingModelIdentity: DEFAULT_EMBEDDING,
      } as VectorIndexSearchRequest["capsule"];
      const expected = {
        ok: true,
        candidates: [],
        sawDimensionCompatible: true,
        sawIdentityIncompatible: false,
        diagnostics: {
          provider: "usearch" as const,
          status: "available" as const,
        },
      };
      expect(
        await searchVectorIndex(
          {
            store: fixture.store,
            capsule,
            queryVector: new Float32Array(DEFAULT_EMBEDDING.vectorDimensions).fill(1),
            candidateLimit: 5,
          },
          {
            mode: "disabled",
            adapter: { searchCapsule: () => Promise.resolve(expected) },
          },
        ),
      ).toBe(expected);
    } finally {
      fixture.cleanup();
    }
  });

  it("correlates and reports an unexpected adapter failure without exposing its message", async () => {
    const fixture = freshStore();
    const failure = new Error("secret query content");
    const reported: unknown[] = [];
    try {
      const capsule = {
        id: "cap-adapter-failure",
        embeddingModelIdentity: DEFAULT_EMBEDDING,
      } as VectorIndexSearchRequest["capsule"];
      const result = await searchVectorIndex(
        {
          store: fixture.store,
          capsule,
          queryVector: new Float32Array(DEFAULT_EMBEDDING.vectorDimensions).fill(1),
          candidateLimit: 5,
        },
        {
          adapter: {
            searchCapsule: () => Promise.reject(failure),
          },
          newCorrelationId: () => "vector-index-correlation",
          onUnexpectedFailure: (diagnostic) => {
            reported.push(diagnostic);
          },
        },
      );

      expect(result).toMatchObject({
        ok: false,
        diagnostics: {
          status: "fallback-query-error",
          reason: "vector-index-query-failed",
          correlationId: "vector-index-correlation",
        },
      });
      expect(JSON.stringify(result)).not.toContain(failure.message);
      expect(reported).toEqual([
        {
          correlationId: "vector-index-correlation",
          operation: "vector-index.search",
          source: "keiko-local-knowledge.vector-index",
          error: failure,
        },
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("scores encrypted-store vectors in memory without SQLite extension authority", async () => {
    const fixture = encryptedStore();
    try {
      const seeded = await seedCapsuleWithVectors(fixture.store, {
        capsuleId: "cap-encrypted",
        text: "alpha beta gamma delta epsilon ".repeat(80),
        chunkingOptions: { minTokens: 4, maxTokens: 8, overlapTokens: 0 },
      });
      expect(fixture.store._internal.contentCipher.isEncrypted).toBe(true);
      expect(() => {
        fixture.store._internal.db.loadExtension("/not/allowed");
      }).toThrow(/extension loading is not allowed/i);
      const result = await searchVectorIndex(
        requestFor(fixture.store, String(seeded.capsuleId)),
        undefined,
      );
      expect(result).toMatchObject({
        ok: true,
        sawDimensionCompatible: true,
        diagnostics: {
          provider: "usearch",
          status: "available",
          searchMode: "exact",
        },
      });
      expect(result.candidates.length).toBeGreaterThan(0);
    } finally {
      fixture.cleanup();
    }
  });

  it("finds no passage of a document whose passages were deleted (FU-1219-21.2)", async () => {
    const { store, cleanup } = freshStore();
    try {
      const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-deleted-chunks" });
      const request = requestFor(store, String(seeded.capsuleId));
      const warm = await searchVectorIndex(request, undefined);
      expect(warm.ok ? warm.candidates.length : 0).toBeGreaterThan(0);

      deleteChunksForDocument(store._internal.db, seeded.capsuleId, seeded.documentId);

      expect(await searchVectorIndex(request, undefined)).toMatchObject({
        ok: true,
        candidates: [],
      });
    } finally {
      cleanup();
    }
  });

  it.each(["on the same connection", "on a second connection"])(
    "cannot mark a search of the old vectors ready after a refresh %s",
    async (location) => {
      const { store, cleanup } = freshStore();
      const writer = location === "on a second connection" ? secondConnection(store) : store;
      try {
        const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-refresh-race" });
        const request = requestFor(store, String(seeded.capsuleId));
        const readState = (): unknown =>
          store._internal.db
            .prepare("SELECT status, vector_count FROM vector_index_state WHERE capsule_id = ?")
            .get(seeded.capsuleId);
        expect(await searchVectorIndex(request, undefined)).toMatchObject({ ok: true });
        const held = searchVectorIndex(request, undefined);

        // The exact index already holds the vectors. A completed vector withdrawal precedes its
        // async continuation, without a clock, a mocked work queue or a provider request.
        deleteVectorsForCapsule(writer._internal.db, seeded.capsuleId);
        expect(readState()).toMatchObject({ status: "dirty" });
        const result = await held;

        expect(readState()).toMatchObject({ status: "dirty" });
        expect(result).toMatchObject({
          ok: false,
          diagnostics: { reason: "vector-index-changed-during-search" },
        });
        const current = await searchVectorIndex(request, undefined);
        expect(current).toMatchObject({ ok: true, candidates: [] });
        expect(readState()).toMatchObject({ status: "ready", vector_count: 0 });
      } finally {
        if (writer !== store) writer.close();
        cleanup();
      }
    },
  );

  it("serves parallel warm searches without invalidating either reader", async () => {
    const { store, cleanup } = freshStore();
    try {
      const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-warm-parallel" });
      const request = requestFor(store, String(seeded.capsuleId));
      const control = await searchVectorIndex(request, undefined);
      expect(control.ok).toBe(true);
      const results = await Promise.all([
        searchVectorIndex(request, undefined),
        searchVectorIndex(request, undefined),
      ]);
      expect(results).toEqual([control, control]);
    } finally {
      cleanup();
    }
  });

  it("serves parallel cold searches of separate partitions", async () => {
    const { store, cleanup } = freshStore();
    try {
      const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-cold-parallel" });
      const request = requestFor(store, String(seeded.capsuleId));
      const [first, second] = seeded.chunkIds;
      if (first === undefined || second === undefined)
        throw new Error("Expected distinct vectors.");
      const results = await Promise.all(
        [first, second].map((chunkId) =>
          searchVectorIndex({ ...request, chunkFilter: [String(chunkId)] }, { now: () => 10 }),
        ),
      );
      expect(
        results.map(({ ok, candidates }) => ({
          ok,
          ids: candidates.map(({ chunkId }) => chunkId),
        })),
      ).toEqual([
        { ok: true, ids: [first] },
        { ok: true, ids: [second] },
      ]);
    } finally {
      cleanup();
    }
  });

  it("reopens a warm cache after a newer materialization with the same vector stamp", async () => {
    const { store, cleanup } = freshStore();
    const writer = secondConnection(store);
    try {
      const seeded = await seedCapsuleWithVectors(store, { capsuleId: "cap-new-materialization" });
      const request = requestFor(store, String(seeded.capsuleId));
      const initial = await searchVectorIndex(request, undefined);
      const first = initial.candidates[0];
      if (first === undefined) throw new Error("Expected an initial vector.");
      const embedding = new Float32Array(DEFAULT_EMBEDDING.vectorDimensions).fill(-1);
      const db = writer._internal.db;
      db.prepare("UPDATE vectors SET embedding = ? WHERE chunk_id = ?").run(
        new Uint8Array(embedding.buffer),
        first.chunkId,
      );
      // A different worker process has rebuilt from the same set of vector ids and timestamps.
      db.prepare(
        "UPDATE vector_index_state SET status = 'ready', updated_at = updated_at + 1",
      ).run();

      const latest = await searchVectorIndex(request, undefined);
      expect(latest.ok).toBe(true);
      expect(
        latest.candidates.find(({ chunkId }) => chunkId === first.chunkId)?.score ?? -1,
      ).toBeLessThan(first.score);
    } finally {
      writer.close();
      cleanup();
    }
  });

  it("enforces source and chunk allow-lists as narrowing filters", async () => {
    const fixture = freshStore();
    try {
      const first = await seedCapsuleWithVectors(fixture.store, {
        capsuleId: "cap-scope",
        sourceId: "source-a",
        documentId: "doc-a",
      });
      const second = await seedCapsuleWithVectors(fixture.store, {
        capsuleId: "cap-scope",
        sourceId: "source-b",
        documentId: "doc-b",
        unitId: "unit-cap-scope-b",
        skipCapsule: true,
      });
      const request = requestFor(fixture.store, "cap-scope");
      const chunkId = second.chunkIds[0];
      expect(chunkId).toBeDefined();
      const filtered = await searchVectorIndex(
        {
          ...request,
          sourceFilter: [second.sourceId],
          chunkFilter: chunkId === undefined ? [] : [String(chunkId)],
        },
        undefined,
      );
      expect(filtered.ok).toBe(true);
      expect(filtered.candidates.map((candidate) => candidate.chunkId)).toEqual(
        chunkId === undefined ? [] : [String(chunkId)],
      );
      expect(
        filtered.candidates.every(
          (candidate) => String(candidate.sourceId) === String(second.sourceId),
        ),
      ).toBe(true);
      expect(first.sourceId).not.toBe(second.sourceId);
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps oversized chunk allow-lists below SQLite's host-parameter limit", async () => {
    const fixture = freshStore();
    const originalPrepare = fixture.store._internal.db.prepare.bind(fixture.store._internal.db);
    const prepare = vi.spyOn(fixture.store._internal.db, "prepare").mockImplementation((sql) => {
      const chunkParameterCount = sql.match(/:chunk\d+/gu)?.length ?? 0;
      if (chunkParameterCount > 900) throw new RangeError("too many SQL variables");
      return originalPrepare(sql);
    });
    try {
      const seeded = await seedCapsuleWithVectors(fixture.store, {
        capsuleId: "cap-large-filter",
      });
      const selectedChunkId = seeded.chunkIds[0];
      expect(selectedChunkId).toBeDefined();
      const chunkFilter = Array.from(
        { length: 1_000 },
        (_unused, index) => `missing-chunk-${String(index)}`,
      );
      if (selectedChunkId !== undefined) chunkFilter.push(String(selectedChunkId));

      const result = await searchVectorIndex(
        {
          ...requestFor(fixture.store, String(seeded.capsuleId)),
          chunkFilter,
        },
        undefined,
      );

      expect(result.ok).toBe(true);
      expect(result.diagnostics.status).not.toBe("fallback-query-error");
      expect(result.candidates.map((candidate) => candidate.chunkId)).toEqual(
        selectedChunkId === undefined ? [] : [String(selectedChunkId)],
      );
    } finally {
      prepare.mockRestore();
      fixture.cleanup();
    }
  });

  it("keeps delimiter-bearing capsule and source ids in distinct cache partitions", async () => {
    const fixture = freshStore();
    try {
      const first = await seedCapsuleWithVectors(fixture.store, {
        capsuleId: "a",
        sourceId: "b||c",
        documentId: "doc-a",
      });
      const second = await seedCapsuleWithVectors(fixture.store, {
        capsuleId: "a||b",
        sourceId: "c",
        documentId: "doc-b",
      });
      fixture.store._internal.db.prepare("UPDATE vectors SET created_at = 1000").run();
      const firstRequest = {
        ...requestFor(fixture.store, String(first.capsuleId)),
        sourceFilter: [first.sourceId],
      };
      const secondRequest = {
        ...requestFor(fixture.store, String(second.capsuleId)),
        sourceFilter: [second.sourceId],
      };

      expect((await searchVectorIndex(firstRequest, undefined)).candidates).not.toHaveLength(0);
      expect((await searchVectorIndex(secondRequest, undefined)).candidates).not.toHaveLength(0);
      const firstAgain = await searchVectorIndex(firstRequest, undefined);

      expect(firstAgain.ok).toBe(true);
      expect(firstAgain.candidates).not.toHaveLength(0);
      expect(
        firstAgain.candidates.every(
          (candidate) =>
            String(candidate.capsuleId) === String(first.capsuleId) &&
            String(candidate.sourceId) === String(first.sourceId),
        ),
      ).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  it("fails closed on dimension, identity, decryption, and memory-bound violations", async () => {
    const fixture = encryptedStore();
    try {
      const seeded = await seedCapsuleWithVectors(fixture.store, {
        capsuleId: "cap-invalid",
      });
      const request = requestFor(fixture.store, String(seeded.capsuleId));
      expect(
        await searchVectorIndex({ ...request, queryVector: new Float32Array(2) }, undefined),
      ).toMatchObject({
        ok: false,
        sawIdentityIncompatible: true,
        diagnostics: { reason: "query-dimension-mismatch" },
      });

      // Seed a legacy incompatible row by changing its pod's pin after writing it.
      const pin = fixture.store._internal.db.prepare(
        "UPDATE capsules SET embedding_space_fingerprint = ? WHERE id = ?",
      );
      pin.run("wrong-space", String(seeded.capsuleId));
      fixture.store._internal.db
        .prepare(
          "UPDATE vectors SET embedding_space_fingerprint = :fingerprint WHERE capsule_id = :capsule",
        )
        .run({ capsule: String(seeded.capsuleId), fingerprint: "wrong-space" });
      pin.run(DEFAULT_EMBEDDING.embeddingSpaceFingerprint ?? null, String(seeded.capsuleId));
      expect(await searchVectorIndex(request, undefined)).toMatchObject({
        ok: false,
        sawIdentityIncompatible: true,
        diagnostics: { reason: "stored-vector-identity-mismatch" },
      });

      fixture.store._internal.db
        .prepare(
          "UPDATE vectors SET embedding_space_fingerprint = :fingerprint, embedding = :embedding WHERE capsule_id = :capsule",
        )
        .run({
          capsule: String(seeded.capsuleId),
          fingerprint: DEFAULT_EMBEDDING.embeddingSpaceFingerprint ?? "",
          embedding: new Uint8Array([1, 2, 3]),
        });
      expect(await searchVectorIndex(request, undefined)).toMatchObject({
        ok: false,
        diagnostics: {
          provider: "usearch",
          status: "fallback-query-error",
          reason: "stored-vector-decrypt-failed",
        },
      });

      expect(await searchVectorIndex(request, { maxIndexedVectorBytes: 1 })).toMatchObject({
        ok: false,
        diagnostics: {
          status: "fallback-index-too-large",
          reason: "index-bytes-over-bound",
        },
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("uses a content/identity-bound name without exposing content", () => {
    const alternative: EmbeddingModelIdentity = {
      ...DEFAULT_EMBEDDING,
      embeddingSpaceFingerprint: "other-space",
    };
    expect(usearchIndexName(DEFAULT_EMBEDDING)).toContain("keiko-hnsw");
    expect(usearchIndexName(alternative)).not.toBe(usearchIndexName(DEFAULT_EMBEDDING));
  });
});
