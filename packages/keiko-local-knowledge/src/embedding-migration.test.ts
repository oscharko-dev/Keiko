// Changing the central embedding model (#4821): the target model is embedded into a shadow table
// while the old vectors keep answering, and one transaction moves every ready pod at once.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistChunkIndexedText } from "./indexing/chunk-indexed-text-persist.js";
import { createEncryptedContentCipher } from "./store-content-cipher.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ChunkId,
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import {
  sealedLocalPodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  OpenAIEmbeddingAdapter,
  OpenAIEmbeddingBatchOutcome,
  OpenAIEmbeddingOutcome,
} from "@oscharko-dev/keiko-model-gateway";

import {
  createCapsule,
  deleteCapsule,
  getCapsule,
  updateCapsuleDetails,
} from "./capsule-lifecycle.js";
import { sameModelRef } from "./retrieval/central-embedding-model.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput, secondConnection } from "./_support.js";
import { folderScope, memoryFs } from "./discovery/test-support.js";
import {
  adoptActiveCentralEmbedding,
  cancelEmbeddingMigration,
  cutOverEmbeddingMigration,
  isEmptyEmbeddingMigration,
  settleInterruptedEmbeddingMigration,
  listEmbeddingMigrationPods,
  readActiveCentralEmbedding,
  readActiveCentralEmbeddingEpoch,
  readEmbeddingMigrationTarget,
  reembedPodIntoShadow,
  replacePodIndexModel,
  POD_INDEX_INCOMPLETE_CODE,
  reopenChangedPods,
  resolveActiveCentralEmbedding,
  startEmbeddingMigration,
  type ReembedPodIntoShadowOptions,
} from "./embedding-migration.js";
import { writeMeta } from "./embedding-migration-record.js";
import { deterministicVector } from "./indexing/_support.js";
import { runIndexingJob } from "./indexing/orchestrator.js";
import { createDefaultParserRegistry } from "./parsers/index.js";
import { addSourceToCapsule } from "./source-lifecycle.js";
import { openKnowledgeStore, type KnowledgeStore } from "./store.js";

const TARGET: EmbeddingModelIdentity = {
  provider: "openai-compatible:litellm.local",
  modelId: "qwen3-embedding-8b",
  vectorDimensions: 16,
  vectorMetric: "cosine",
  normalization: "l2",
  instructionVersion: "keiko-embedding-input-v1",
};

const POD_A = "cap-a" as KnowledgeCapsuleId;
const POD_B = "cap-b" as KnowledgeCapsuleId;

function isProbe(input: string): boolean {
  return input === "ping" || input.startsWith("Keiko embedding space probe:");
}

function adapterFor(
  identity: EmbeddingModelIdentity,
  fail: (inputs: readonly string[]) => OpenAIEmbeddingBatchOutcome | undefined = () => undefined,
): OpenAIEmbeddingAdapter {
  const answer = (input: string): { readonly vector: Float32Array; readonly modelId: string } => ({
    vector: deterministicVector(input, identity.vectorDimensions),
    modelId: identity.modelId,
  });
  return {
    endpoint: "https://example.test/v1",
    apiKey: ["sk-", "test"].join(""),
    request: (req): Promise<OpenAIEmbeddingOutcome> =>
      Promise.resolve({ ok: true, value: answer(req.input) }),
    requestBatch: (req): Promise<OpenAIEmbeddingBatchOutcome> => {
      const failed = req.inputs.every(isProbe) ? undefined : fail(req.inputs);
      return Promise.resolve(failed ?? { ok: true, value: req.inputs.map(answer) });
    },
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function indexPod(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  const root = `/srv/${String(capsuleId)}`;
  createCapsule(
    store,
    sampleCapsuleInput({
      id: capsuleId,
      embeddingModelIdentity: DEFAULT_EMBEDDING,
      modelUsePolicy: standardPodModelUsePolicy(),
    }),
  );
  addSourceToCapsule(store, capsuleId, {
    id: `src-${String(capsuleId)}` as KnowledgeSourceId,
    displayName: String(capsuleId),
    tags: [],
    scope: folderScope(root, { recursive: true }),
  });
  const stream = runIndexingJob({
    capsuleId,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(
      root,
      Object.entries(files).map(([relativePath, content]) => ({ relativePath, content })),
    ),
    embeddingAdapter: adapterFor(DEFAULT_EMBEDDING),
    store,
    embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
  });
  for await (const event of stream) {
    if (event.kind === "job-failed") throw new Error("fixture indexing failed");
  }
}

async function indexTwoPods(store: KnowledgeStore): Promise<void> {
  await indexPod(store, POD_A, { "a1.txt": "Alpha refund policy.", "a2.txt": "Alpha notice." });
  await indexPod(store, POD_B, { "b1.txt": "Beta termination period." });
}

async function twoPodStore(): Promise<KnowledgeStore> {
  const { store, cleanup } = freshStore();
  cleanups.push(cleanup);
  await indexTwoPods(store);
  return store;
}

async function twoPodStoreWithMigration(): Promise<KnowledgeStore> {
  const store = await twoPodStore();
  startEmbeddingMigration(store, TARGET, [
    { capsuleId: POD_A, choice: "reindex" },
    { capsuleId: POD_B, choice: "leave" },
  ]);
  await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
  return store;
}

function dropOneShadowRowOf(store: KnowledgeStore): void {
  store._internal.db
    .prepare("DELETE FROM vectors_shadow WHERE rowid = (SELECT MIN(rowid) FROM vectors_shadow)")
    .run();
}

function options(
  adapter: OpenAIEmbeddingAdapter,
  extra: Partial<ReembedPodIntoShadowOptions> = {},
): ReembedPodIntoShadowOptions {
  let id = 0;
  return {
    adapter,
    batchSize: 64,
    concurrency: 1,
    now: () => 1_700_000_000_000,
    idSource: () => `shadow-${String((id += 1))}`,
    ...extra,
  };
}

function count(store: KnowledgeStore, sql: string, capsuleId: KnowledgeCapsuleId): number {
  return (store._internal.db.prepare(sql).get({ c: String(capsuleId) }) as { readonly n: number })
    .n;
}

const LIVE_OF_MODEL =
  "SELECT COUNT(*) AS n FROM vectors WHERE capsule_id = :c AND embedding_model_id = '" +
  TARGET.modelId +
  "'";
const LIVE = "SELECT COUNT(*) AS n FROM vectors WHERE capsule_id = :c";
const SHADOW = "SELECT COUNT(*) AS n FROM vectors_shadow WHERE capsule_id = :c";
const CHUNKS = "SELECT COUNT(*) AS n FROM chunks WHERE capsule_id = :c";

function openProtectedStore(): () => KnowledgeStore {
  const dir = mkdtempSync(join(tmpdir(), "keiko-model-change-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const store = openKnowledgeStore({
      dbPath: join(dir, "pods.db"),
      protection: {
        mode: "encrypted-key-provider",
        keyProvider: {
          providerId: "test-provider",
          resolveKey: (): Uint8Array => new Uint8Array(32).fill(7),
        },
      },
    });
    cleanups.unshift(() => {
      if (store._internal.db.isOpen) store.close();
    });
    return store;
  };
}

function checkStoredVectors(store: KnowledgeStore, table: "vectors_shadow" | "vectors"): void {
  const { db, contentCipher } = store._internal;
  const rows = db.prepare(`SELECT embedding FROM ${table} ORDER BY id`).all();
  expect(rows).toHaveLength(3);
  const bytes = TARGET.vectorDimensions * Float32Array.BYTES_PER_ELEMENT;
  for (const { embedding } of rows) {
    if (!(embedding instanceof Uint8Array)) throw new TypeError("Expected vector storage");
    expect(embedding.byteLength).toBeGreaterThan(bytes);
    expect(contentCipher.openVector(embedding, bytes).byteLength).toBe(bytes);
  }
}

async function stageTwoPods(store: KnowledgeStore): Promise<void> {
  await indexTwoPods(store);
  adoptActiveCentralEmbedding(store, DEFAULT_EMBEDDING);
  startEmbeddingMigration(store, TARGET, [
    { capsuleId: POD_A, choice: "reindex" },
    { capsuleId: POD_B, choice: "reindex" },
  ]);
  const run = options(adapterFor(TARGET));
  for (const id of [POD_A, POD_B]) {
    expect(await reembedPodIntoShadow(store, id, run)).toMatchObject({ state: "ready" });
  }
}

describe("central embedding-model migration (#4821)", () => {
  it("requires exact model references when publishing even for legacy labels", () => {
    const original = { modelId: "model", provider: "openai-compatible" };
    const moved = { ...original, provider: "openai-compatible:configured" };
    expect(sameModelRef(original, moved)).toBe(false);
    expect(sameModelRef(moved, original)).toBe(false);
    expect(sameModelRef(moved, { ...moved, modelId: "another" })).toBe(false);
    expect(sameModelRef(moved, { ...moved })).toBe(true);
    const { store, cleanup } = freshStore();
    cleanups.push(cleanup);
    adoptActiveCentralEmbedding(store, original);
    adoptActiveCentralEmbedding(store, moved);
    expect(readActiveCentralEmbedding(store)).toEqual(moved);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(1);
  });

  it("resolves a legacy store without publishing or waiting for the writer", async () => {
    const store = await twoPodStore();
    const writer = secondConnection(store);
    const target = { modelId: "next", provider: "replacement" };
    store._internal.db.exec("PRAGMA busy_timeout = 0");
    try {
      writer._internal.db.exec("BEGIN IMMEDIATE");
      const selected = resolveActiveCentralEmbedding(store, target);
      expect(selected).toEqual({
        modelId: DEFAULT_EMBEDDING.modelId,
        provider: DEFAULT_EMBEDDING.provider,
        vectorDimensions: DEFAULT_EMBEDDING.vectorDimensions,
        vectorMetric: DEFAULT_EMBEDDING.vectorMetric,
      });
      expect(readActiveCentralEmbedding(store)).toBeUndefined();
      writer._internal.db.exec("ROLLBACK");
      expect(adoptActiveCentralEmbedding(store, target)).toEqual(selected);
      expect(resolveActiveCentralEmbedding(store, target)).toEqual(
        readActiveCentralEmbedding(store),
      );
    } finally {
      writer.close();
    }
  });

  it("uses only indexed Pods to recover a legacy vector space", async () => {
    const store = await twoPodStore();
    const db = store._internal.db;
    const configured = { modelId: DEFAULT_EMBEDDING.modelId, provider: DEFAULT_EMBEDDING.provider };
    adoptActiveCentralEmbedding(store, configured);
    db.prepare(
      "UPDATE schema_meta SET value = json_remove(value, '$.vectorDimensions', '$.vectorMetric') WHERE key = ?",
    ).run("central_embedding:active");
    db.prepare("UPDATE capsules SET created_at = 1, vector_dimensions = 8 WHERE id = ?").run(POD_A);
    db.prepare("UPDATE capsules SET created_at = 2, vector_dimensions = 5 WHERE id = ?").run(POD_B);
    createCapsule(
      store,
      sampleCapsuleInput({
        id: "draft-shape" as KnowledgeCapsuleId,
        embeddingModelIdentity: { ...DEFAULT_EMBEDDING, vectorDimensions: 11 },
        modelUsePolicy: standardPodModelUsePolicy(),
      }),
    );
    expect(resolveActiveCentralEmbedding(store, configured)).toMatchObject({
      vectorDimensions: 8,
      vectorMetric: DEFAULT_EMBEDDING.vectorMetric,
    });
    db.exec("DELETE FROM vectors");
    expect(resolveActiveCentralEmbedding(store, configured)).toEqual(configured);
  });

  it("breaks a model popularity tie with the earliest pod", async () => {
    const store = await twoPodStore();
    const db = store._internal.db;
    db.prepare("UPDATE capsules SET created_at = 20 WHERE id = ?").run(POD_A);
    db.prepare(
      "UPDATE capsules SET created_at = 10, embedding_model_id = 'z-earlier' WHERE id = ?",
    ).run(POD_B);
    const configured = { modelId: "configured", provider: "replacement" };
    expect(resolveActiveCentralEmbedding(store, configured)).toEqual({
      modelId: "z-earlier",
      provider: DEFAULT_EMBEDDING.provider,
      vectorDimensions: DEFAULT_EMBEDDING.vectorDimensions,
      vectorMetric: DEFAULT_EMBEDDING.vectorMetric,
    });
    db.prepare("UPDATE capsules SET created_at = 30 WHERE id = ?").run(POD_B);
    expect(adoptActiveCentralEmbedding(store, configured)).toEqual({
      modelId: DEFAULT_EMBEDDING.modelId,
      provider: DEFAULT_EMBEDDING.provider,
      vectorDimensions: DEFAULT_EMBEDDING.vectorDimensions,
      vectorMetric: DEFAULT_EMBEDDING.vectorMetric,
    });
  });

  it("adopts the model the existing pods use, never a newly configured one, and keeps it", async () => {
    const store = await twoPodStore();
    expect(readActiveCentralEmbedding(store)).toBeUndefined();
    const podModel = {
      modelId: DEFAULT_EMBEDDING.modelId,
      provider: DEFAULT_EMBEDDING.provider,
      vectorDimensions: DEFAULT_EMBEDDING.vectorDimensions,
      vectorMetric: DEFAULT_EMBEDDING.vectorMetric,
    };
    expect(adoptActiveCentralEmbedding(store, { modelId: "m-new", provider: "p-new" })).toEqual(
      podModel,
    );
    expect(adoptActiveCentralEmbedding(store, { modelId: "m-2", provider: "p-2" })).toEqual(
      podModel,
    );
  });

  it("follows the configured model in a store without pods, so no empty change is ever needed", () => {
    const { store, cleanup } = freshStore();
    cleanups.push(cleanup);
    const configured = { modelId: "m-1", provider: "p-1" };
    expect(adoptActiveCentralEmbedding(store, configured)).toEqual(configured);
    const changed = { modelId: "m-2", provider: "p-2" };
    expect(resolveActiveCentralEmbedding(store, changed)).toEqual(changed);
    expect(readActiveCentralEmbedding(store)).toEqual(configured);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(0);
    expect(adoptActiveCentralEmbedding(store, changed)).toEqual(changed);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(1);
    expect(readActiveCentralEmbedding(store)).toEqual(changed);
  });

  it("starts legacy active records at epoch zero and advances only for a published cutover", async () => {
    const store = await twoPodStore();
    writeMeta(store._internal.db, "central_embedding:active", {
      modelId: DEFAULT_EMBEDDING.modelId,
      provider: DEFAULT_EMBEDDING.provider,
    });
    const selections = [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ] as const;
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(0);
    startEmbeddingMigration(store, TARGET, selections);
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: false, reason: "pods-not-ready" });
    cancelEmbeddingMigration(store);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(0);
    startEmbeddingMigration(store, TARGET, selections);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(0);
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(1);
    expect(readActiveCentralEmbedding(store)?.modelId).toBe(TARGET.modelId);
    startEmbeddingMigration(store, DEFAULT_EMBEDDING, selections);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(DEFAULT_EMBEDDING)));
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(2);
    expect(readActiveCentralEmbedding(store)?.modelId).toBe(DEFAULT_EMBEDDING.modelId);
  });

  it("keeps all staged vectors sealed through restart, a late rollback and retry", async () => {
    const open = openProtectedStore();
    const first = open();
    await stageTwoPods(first);
    checkStoredVectors(first, "vectors_shadow");
    first.close();

    const next = open();
    checkStoredVectors(next, "vectors_shadow");
    next._internal.db.exec(`
      CREATE TEMP TRIGGER fail_publication BEFORE DELETE ON embedding_migration_pods
      BEGIN SELECT RAISE(ABORT, 'cutover stopped'); END;
    `);
    expect(() => cutOverEmbeddingMigration(next)).toThrow(/cutover stopped/u);
    next.close();

    const retry = open();
    expect(readActiveCentralEmbedding(retry)?.modelId).toBe(DEFAULT_EMBEDDING.modelId);
    expect(readActiveCentralEmbeddingEpoch(retry)).toBe(0);
    expect(listEmbeddingMigrationPods(retry).map((pod) => pod.state)).toEqual(["ready", "ready"]);
    for (const id of [POD_A, POD_B]) {
      expect(getCapsule(retry, id)?.embeddingModelIdentity.modelId).toBe(DEFAULT_EMBEDDING.modelId);
      expect(count(retry, LIVE, id)).toBe(count(retry, CHUNKS, id));
      expect(count(retry, LIVE_OF_MODEL, id)).toBe(0);
    }
    checkStoredVectors(retry, "vectors_shadow");
    expect(cutOverEmbeddingMigration(retry)).toMatchObject({ ok: true, movedPodCount: 2 });
    retry.close();

    const published = open();
    checkStoredVectors(published, "vectors");
    expect(readActiveCentralEmbeddingEpoch(published)).toBe(1);
    expect(readEmbeddingMigrationTarget(published)).toBeUndefined();
    for (const id of [POD_A, POD_B]) {
      expect(count(published, LIVE_OF_MODEL, id)).toBe(count(published, CHUNKS, id));
      expect(count(published, SHADOW, id)).toBe(0);
    }
  });

  it("gives a concurrent reader one model across both Pods during a cutover", async () => {
    const open = openProtectedStore();
    const store = open();
    await stageTwoPods(store);
    const reader = open();
    reader._internal.db.exec("BEGIN DEFERRED");
    try {
      expect(count(reader, LIVE_OF_MODEL, POD_A)).toBe(0);
      expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 2 });
      expect(count(reader, LIVE_OF_MODEL, POD_B)).toBe(0);
      expect(readActiveCentralEmbeddingEpoch(reader)).toBe(0);
    } finally {
      reader._internal.db.exec("ROLLBACK");
    }
    expect(readActiveCentralEmbeddingEpoch(reader)).toBe(1);
    for (const id of [POD_A, POD_B]) {
      expect(count(reader, LIVE_OF_MODEL, id)).toBe(count(reader, CHUNKS, id));
    }
    expect(cutOverEmbeddingMigration(reader)).toEqual({ ok: false, reason: "no-migration" });
    expect(readActiveCentralEmbeddingEpoch(reader)).toBe(1);
  });

  it("embeds into the shadow table while the old vectors keep answering, then cuts over at once", async () => {
    const store = await twoPodStore();
    adoptActiveCentralEmbedding(store, DEFAULT_EMBEDDING);
    const liveBefore = count(store, LIVE, POD_A);
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "reindex" },
    ]);

    const podA = await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(podA).toMatchObject({ state: "ready", embeddedCount: count(store, CHUNKS, POD_A) });
    expect(count(store, LIVE, POD_A)).toBe(liveBefore);
    expect(count(store, LIVE_OF_MODEL, POD_A)).toBe(0);
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });

    await reembedPodIntoShadow(store, POD_B, options(adapterFor(TARGET)));
    const cutover = cutOverEmbeddingMigration(store);

    expect(cutover).toEqual({
      ok: true,
      active: { modelId: TARGET.modelId, provider: TARGET.provider },
      movedPodCount: 2,
      leftPodCount: 0,
    });
    for (const pod of [POD_A, POD_B]) {
      expect(count(store, LIVE_OF_MODEL, pod)).toBe(count(store, CHUNKS, pod));
      expect(count(store, LIVE, pod)).toBe(count(store, CHUNKS, pod));
      expect(count(store, SHADOW, pod)).toBe(0);
      expect(getCapsule(store, pod)?.embeddingModelIdentity.modelId).toBe(TARGET.modelId);
    }
    expect(readActiveCentralEmbedding(store)?.modelId).toBe(TARGET.modelId);
    expect(readEmbeddingMigrationTarget(store)).toBeUndefined();
    expect(listEmbeddingMigrationPods(store)).toEqual([]);
  });

  it("leaves a pod the person chose to keep on its old vectors and identity", async () => {
    const store = await twoPodStore();
    const liveB = count(store, LIVE, POD_B);
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));

    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, leftPodCount: 1 });
    expect(count(store, LIVE, POD_B)).toBe(liveB);
    expect(getCapsule(store, POD_B)?.embeddingModelIdentity.modelId).toBe(
      DEFAULT_EMBEDDING.modelId,
    );
  });

  it("refuses a cutover without a migration or while a pod has no choice", async () => {
    const store = await twoPodStore();
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "no-migration" });
    startEmbeddingMigration(store, TARGET, [{ capsuleId: POD_A, choice: "leave" }]);
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "undecided-pods" });
  });

  // Keiko writes to the store all the time: another pod is processed, a source is synced.
  it("embeds a pod while another connection writes to the store", async () => {
    const store = await twoPodStore();
    adoptActiveCentralEmbedding(store, DEFAULT_EMBEDDING);
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    const other = secondConnection(store);
    cleanups.unshift(() => {
      other.close();
    });
    let writes = 0;
    const adapter = adapterFor(TARGET, () => {
      writeMeta(other._internal.db, "test:other-writer", { writes: (writes += 1) });
      return undefined;
    });

    const pod = await reembedPodIntoShadow(store, POD_A, options(adapter, { batchSize: 1 }));

    expect(writes).toBeGreaterThan(1);
    expect(pod).toMatchObject({ state: "ready", chunkCount: 2, embeddedCount: 2 });
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });
  });

  it("marks a pod failed when the target model refuses its text and keeps the old model active", async () => {
    const store = await twoPodStore();
    adoptActiveCentralEmbedding(store, DEFAULT_EMBEDDING);
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    const refusing = adapterFor(TARGET, () => ({ ok: false, kind: "unsupported-model" }));

    const pod = await reembedPodIntoShadow(store, POD_A, options(refusing));

    expect(pod?.state).toBe("failed");
    expect(pod?.errorCode).toBeDefined();
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
    expect(readActiveCentralEmbedding(store)?.modelId).toBe(DEFAULT_EMBEDDING.modelId);
  });

  it.each([
    { provider: "another-provider" },
    { modelId: "another-model" },
    { vectorDimensions: TARGET.vectorDimensions + 1 },
    { embeddingSpaceFingerprint: "stale" },
  ])("holds the cutover and repairs a mismatched shadow row on retry (%j)", async (change) => {
    const store = await twoPodStoreWithMigration();
    const before = count(store, LIVE, POD_A);
    const wrong = { ...TARGET, ...change };
    store._internal.db
      .prepare(
        `UPDATE vectors_shadow
         SET embedding_model_provider = ?, embedding_model_id = ?, vector_dimensions = ?,
             embedding_space_fingerprint = ?
         WHERE rowid = (SELECT MIN(rowid) FROM vectors_shadow)`,
      )
      .run(
        wrong.provider,
        wrong.modelId,
        wrong.vectorDimensions,
        wrong.embeddingSpaceFingerprint ?? null,
      );

    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
    expect(count(store, LIVE, POD_A)).toBe(before);
    expect(getCapsule(store, POD_A)?.embeddingModelIdentity).toEqual(DEFAULT_EMBEDDING);
    expect(readEmbeddingMigrationTarget(store)?.identity).toEqual(TARGET);
    expect(listEmbeddingMigrationPods(store)[0]?.errorCode).toBe("shadow-identity-mismatch");

    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 1 });
  });

  it("publishes rows whose replica names another revision of the same model", async () => {
    const store = await twoPodStoreWithMigration();
    const before = count(store, LIVE, POD_A);
    store._internal.db
      .prepare(
        `UPDATE vectors_shadow SET embedding_model_revision = 'other-replica'
         WHERE rowid = (SELECT MIN(rowid) FROM vectors_shadow)`,
      )
      .run();
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 1 });
    expect(count(store, LIVE, POD_A)).toBe(before);
  });

  it("publishes the default normalization when the target omits it", async () => {
    const store = await twoPodStore();
    const { normalization: defaultMode, ...identity } = TARGET;
    const outcome = await replacePodIndexModel(
      store,
      POD_A,
      { identity, modelEpoch: readActiveCentralEmbeddingEpoch(store) },
      options(adapterFor(identity)),
    );
    expect(outcome).toMatchObject({ ok: true });
    const row = store._internal.db
      .prepare("SELECT embedding_normalization FROM vectors WHERE capsule_id = ?")
      .get(POD_A);
    expect(row?.embedding_normalization).toBe(defaultMode);
  });

  it("refuses a mismatched single pod replacement without changing the live vectors", async () => {
    const store = await twoPodStore();
    const before = count(store, LIVE, POD_A);
    const db = store._internal.db;
    db.exec(`CREATE TEMP TRIGGER wrong_shadow AFTER INSERT ON vectors_shadow BEGIN
      UPDATE vectors_shadow SET embedding_model_id = 'stale' WHERE rowid = NEW.rowid;
    END`);
    const replace = (): ReturnType<typeof replacePodIndexModel> =>
      replacePodIndexModel(
        store,
        POD_A,
        { identity: TARGET, modelEpoch: readActiveCentralEmbeddingEpoch(store) },
        options(adapterFor(TARGET)),
      );

    expect(await replace()).toEqual({ ok: false, code: "POD_INDEX_INCOMPLETE" });
    expect(count(store, LIVE, POD_A)).toBe(before);
    expect(getCapsule(store, POD_A)?.embeddingModelIdentity).toEqual(DEFAULT_EMBEDDING);
    expect(listEmbeddingMigrationPods(store)).toEqual([]);
    db.exec("DROP TRIGGER wrong_shadow");
    expect(await replace()).toMatchObject({ ok: true, movedVectorCount: before });
  });

  it("requires the same chunk set when the shadow count still matches at cutover", async () => {
    const store = await twoPodStoreWithMigration();
    const db = store._internal.db;
    const before = count(store, LIVE, POD_A);
    const total = count(store, CHUNKS, POD_A);
    expect(total).toBeGreaterThan(1);
    // Duplicate a valid lineage while omitting its neighbour. Even the foreign keys still hold.
    db.prepare(
      `UPDATE vectors_shadow SET (source_id, document_id, chunk_id) = (
        SELECT source_id, document_id, chunk_id FROM vectors_shadow
        WHERE capsule_id = :c ORDER BY rowid LIMIT 1
      ) WHERE rowid = (SELECT MAX(rowid) FROM vectors_shadow WHERE capsule_id = :c)`,
    ).run({ c: String(POD_A) });
    expect(count(store, SHADOW, POD_A)).toBe(total);

    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
    expect(getCapsule(store, POD_A)?.embeddingModelIdentity).toEqual(DEFAULT_EMBEDDING);
    expect(count(store, LIVE, POD_A)).toBe(before);
    expect(readEmbeddingMigrationTarget(store)?.identity).toEqual(TARGET);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 1 });
  });

  it("refuses a vector whose valid chunk belongs to a different document", async () => {
    const store = await twoPodStoreWithMigration();
    const db = store._internal.db;
    const before = count(store, LIVE, POD_A);
    db.prepare(
      `UPDATE vectors_shadow SET document_id = (
        SELECT document_id FROM vectors_shadow WHERE capsule_id = :c ORDER BY rowid LIMIT 1
      ) WHERE rowid = (SELECT MAX(rowid) FROM vectors_shadow WHERE capsule_id = :c)`,
    ).run({ c: String(POD_A) });
    expect(count(store, SHADOW, POD_A)).toBe(before);
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
    expect(count(store, SHADOW, POD_A)).toBe(before - 1);
    expect(count(store, LIVE, POD_A)).toBe(before);
  });

  it("refuses a cutover when a ready pod changed after its shadow re-embed", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    store._internal.db
      .prepare("DELETE FROM vectors_shadow WHERE rowid = (SELECT MIN(rowid) FROM vectors_shadow)")
      .run();

    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
  });

  it("reopens a pod that changed after its re-embed, and fails it on the last round", async () => {
    const store = await twoPodStoreWithMigration();
    dropOneShadowRowOf(store);

    expect(reopenChangedPods(store, { finalRound: false })).toHaveLength(1);
    expect(listEmbeddingMigrationPods(store)[0]).toMatchObject({ state: "pending" });
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(reopenChangedPods(store, { finalRound: false })).toHaveLength(0);
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 1 });

    const again = await twoPodStoreWithMigration();
    dropOneShadowRowOf(again);
    expect(reopenChangedPods(again, { finalRound: true })).toHaveLength(1);
    expect(listEmbeddingMigrationPods(again)[0]).toMatchObject({
      state: "failed",
      errorCode: "changed-during-migration",
    });
  });

  it("returns no pod and no error when the pod is deleted during its re-embed", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "reindex" },
    ]);
    const deletingAdapter = adapterFor(TARGET, () => {
      deleteCapsule(store, POD_A);
      return undefined;
    });

    await expect(reembedPodIntoShadow(store, POD_A, options(deletingAdapter))).resolves.toBe(
      undefined,
    );
    await expect(
      reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET))),
    ).resolves.toBeUndefined();
    expect(count(store, SHADOW, POD_A)).toBe(0);
    const podB = await reembedPodIntoShadow(store, POD_B, options(adapterFor(TARGET)));
    expect(podB).toMatchObject({ state: "ready" });
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 1 });
  });

  it("leaves a cancelled re-embed pending and drops all shadow work on cancel", async () => {
    const store = await twoPodStore();
    adoptActiveCentralEmbedding(store, DEFAULT_EMBEDDING);
    startEmbeddingMigration(store, TARGET, [{ capsuleId: POD_A, choice: "reindex" }]);
    const controller = new AbortController();
    controller.abort();

    const pod = await reembedPodIntoShadow(
      store,
      POD_A,
      options(adapterFor(TARGET), { signal: controller.signal }),
    );
    expect(pod).toMatchObject({ state: "pending", errorCode: "cancelled" });

    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(count(store, SHADOW, POD_A)).toBeGreaterThan(0);
    expect(cancelEmbeddingMigration(store).droppedShadowRowCount).toBe(count(store, CHUNKS, POD_A));
    expect(count(store, SHADOW, POD_A)).toBe(0);
    expect(readEmbeddingMigrationTarget(store)).toBeUndefined();
    expect(readActiveCentralEmbedding(store)?.modelId).toBe(DEFAULT_EMBEDDING.modelId);
  });

  it("removes a deleted pod's shadow vectors and migration record with it", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "reindex" },
    ]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));

    deleteCapsule(store, POD_A);

    expect(count(store, SHADOW, POD_A)).toBe(0);
    expect(listEmbeddingMigrationPods(store).map((pod) => pod.capsuleId)).toEqual([POD_B]);
  });

  it("enrols a pod created during a migration so the cutover never waits for it", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    const late = "cap-late" as KnowledgeCapsuleId;
    await indexPod(store, late, { "late.txt": "Gamma notice period." });

    expect(listEmbeddingMigrationPods(store).find((pod) => pod.capsuleId === late)).toMatchObject({
      choice: "reindex",
      state: "pending",
    });
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
    await reembedPodIntoShadow(store, late, options(adapterFor(TARGET)));
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 2 });
    expect(getCapsule(store, late)?.embeddingModelIdentity.modelId).toBe(TARGET.modelId);
  });

  it("enrols nothing when no migration runs", async () => {
    const store = await twoPodStore();
    expect(listEmbeddingMigrationPods(store)).toEqual([]);
  });

  // A restart or a failed pod must not cost the finished work again: a retry to the very same target
  // sends only the passages that have no vector yet. A changed text drops its vector by trigger, and
  // another target drops all of them, so no stale vector reaches the cutover.
  it("keeps the finished vectors on a retry to the same target and sends only the rest", async () => {
    const store = await twoPodStore();
    adoptActiveCentralEmbedding(store, DEFAULT_EMBEDDING);
    const both = [
      { capsuleId: POD_A, choice: "reindex" as const },
      { capsuleId: POD_B, choice: "reindex" as const },
    ];
    startEmbeddingMigration(store, TARGET, both);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    const finished = count(store, SHADOW, POD_A);
    store._internal.db
      .prepare(
        "UPDATE chunks SET context_prefix = 'rewritten' WHERE rowid = (SELECT MIN(rowid) FROM chunks WHERE capsule_id = :c)",
      )
      .run({ c: String(POD_A) });

    startEmbeddingMigration(store, TARGET, both);
    const sent: string[] = [];
    const recording = adapterFor(TARGET, (inputs) => {
      sent.push(...inputs);
      return undefined;
    });
    const settled = await reembedPodIntoShadow(store, POD_A, options(recording));

    expect(sent).toHaveLength(1);
    expect(settled).toMatchObject({ state: "ready", embeddedCount: finished });
  });

  it("drops the finished vectors of a pod the retry leaves as it is", async () => {
    const store = await twoPodStoreWithMigration();
    expect(count(store, SHADOW, POD_A)).toBeGreaterThan(0);

    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "leave" },
      { capsuleId: POD_B, choice: "leave" },
    ]);

    expect(count(store, SHADOW, POD_A)).toBe(0);
  });

  // Two processes can share one store: another one records its own change while a request of this
  // run is open, and the late vectors must not land in the table that now belongs to that change.
  it("writes no vector once another target is recorded", async () => {
    const store = await twoPodStore();
    const choices = [
      { capsuleId: POD_A, choice: "reindex" as const },
      { capsuleId: POD_B, choice: "leave" as const },
    ];
    startEmbeddingMigration(store, TARGET, choices);
    const overtaken = adapterFor(TARGET, () => {
      startEmbeddingMigration(store, { ...TARGET, modelRevision: "other" }, choices);
      return undefined;
    });

    await reembedPodIntoShadow(store, POD_A, options(overtaken));

    expect(count(store, SHADOW, POD_A)).toBe(0);
  });

  it("writes no vector once the change was discarded while its request was open", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [{ capsuleId: POD_A, choice: "reindex" }]);
    let discarded = 0;
    const adapter = adapterFor(TARGET, () => {
      discarded += 1;
      cancelEmbeddingMigration(store);
      return undefined;
    });

    await reembedPodIntoShadow(store, POD_A, options(adapter));

    expect(discarded).toBeGreaterThan(0);
    expect(count(store, SHADOW, POD_A)).toBe(0);
  });

  it("embeds nothing for a change another run recorded", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(
      store,
      TARGET,
      [
        { capsuleId: POD_A, choice: "reindex" },
        { capsuleId: POD_B, choice: "leave" },
      ],
      "run-new",
    );

    const settled = await reembedPodIntoShadow(
      store,
      POD_A,
      options(adapterFor(TARGET), { runId: "run-old" }),
    );

    expect(settled).toBeUndefined();
    expect(count(store, SHADOW, POD_A)).toBe(0);
  });

  it("drops shadow rows that no migration record explains", async () => {
    const store = await twoPodStoreWithMigration();
    store._internal.db.prepare("DELETE FROM schema_meta WHERE key LIKE '%target%'").run();
    expect(readEmbeddingMigrationTarget(store)).toBeUndefined();

    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);

    expect(count(store, SHADOW, POD_A)).toBe(0);
  });

  // Ended between the last pod and the cutover: without a reason nothing would say why the change is
  // still open.
  it("gives ready pods the reason when nothing else explains why the change is open", async () => {
    const store = await twoPodStoreWithMigration();

    expect(settleInterruptedEmbeddingMigration(store, "target-changed")).toEqual([
      expect.objectContaining({ capsuleId: POD_A, errorCode: "target-changed" }),
    ]);
    expect(count(store, SHADOW, POD_A)).toBeGreaterThan(0);
  });

  it("finishes a pod another process called interrupted, also in the last round", async () => {
    const store = await twoPodStoreWithMigration();
    settleInterruptedEmbeddingMigration(store);

    expect(reopenChangedPods(store, { finalRound: true })).toHaveLength(0);
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });
  });

  it("embeds further what was still missing when another process called it interrupted", async () => {
    const store = await twoPodStoreWithMigration();
    dropOneShadowRowOf(store);
    settleInterruptedEmbeddingMigration(store);

    expect(reopenChangedPods(store, { finalRound: false })).toHaveLength(1);
    const settled = await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(settled).toMatchObject({ state: "ready" });
  });

  it("names the pod as changed when passages are still missing in the last round", async () => {
    const store = await twoPodStoreWithMigration();
    dropOneShadowRowOf(store);
    settleInterruptedEmbeddingMigration(store);

    expect(reopenChangedPods(store, { finalRound: true })).toHaveLength(1);
    expect(listEmbeddingMigrationPods(store)).toContainEqual(
      expect.objectContaining({ state: "failed", errorCode: "changed-during-migration" }),
    );
  });

  it("re-indexes a pod left behind by an earlier change onto the active model", async () => {
    const store = await twoPodStore();
    adoptActiveCentralEmbedding(store, DEFAULT_EMBEDDING);
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, leftPodCount: 1 });

    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "leave" },
      { capsuleId: POD_B, choice: "reindex" },
    ]);
    await reembedPodIntoShadow(store, POD_B, options(adapterFor(TARGET)));

    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 1 });
    expect(getCapsule(store, POD_B)?.embeddingModelIdentity.modelId).toBe(TARGET.modelId);
    expect(count(store, LIVE_OF_MODEL, POD_A)).toBe(count(store, CHUNKS, POD_A));
    expect(readActiveCentralEmbedding(store)?.modelId).toBe(TARGET.modelId);
  });

  // Audit of #4821: an indexing job that read a pod before the cutover could still write vectors of
  // the old model into it afterwards, mixing two embedding spaces in one pod.
  it("refuses a live vector of any model but its pod's, also right after a cutover", async () => {
    const store = await twoPodStoreWithMigration();
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });
    const db = store._internal.db;
    const copyAsOldModel = (): void => {
      db.prepare(
        [
          "INSERT INTO vectors (id, capsule_id, source_id, document_id, chunk_id, embedding,",
          "  embedding_model_provider, embedding_model_id, vector_dimensions, vector_metric,",
          "  storage_reference, created_at)",
          "SELECT id || '-old', capsule_id, source_id, document_id, chunk_id, embedding,",
          "  :provider, :model, :dimensions, vector_metric, storage_reference, created_at",
          "FROM vectors WHERE capsule_id = :c LIMIT 1",
        ].join(" "),
      ).run({
        c: String(POD_A),
        provider: DEFAULT_EMBEDDING.provider,
        model: DEFAULT_EMBEDDING.modelId,
        dimensions: DEFAULT_EMBEDDING.vectorDimensions,
      });
    };
    expect(copyAsOldModel).toThrow(/identity differs from its pod/u);
    expect(() =>
      db
        .prepare("UPDATE vectors SET embedding_model_id = :m WHERE capsule_id = :c")
        .run({ m: DEFAULT_EMBEDDING.modelId, c: String(POD_A) }),
    ).toThrow(/identity differs from its pod/u);
    // The pod left on its old model keeps accepting its own model's vectors.
    expect(count(store, LIVE, POD_B)).toBeGreaterThan(0);
    expect(count(store, LIVE_OF_MODEL, POD_A)).toBe(count(store, CHUNKS, POD_A));
  });

  // Audit of #4821: pods of a change whose run is gone were left re-indexing with nothing to
  // finish them.
  it("keeps a newer run intact when an old worker settles late", async () => {
    const store = await twoPodStore();
    const choice = { capsuleId: POD_A, choice: "reindex" } as const;
    startEmbeddingMigration(store, TARGET, [choice], "old");
    startEmbeddingMigration(store, TARGET, [choice], "new");
    const newer = readEmbeddingMigrationTarget(store);
    const pods = listEmbeddingMigrationPods(store);
    expect(settleInterruptedEmbeddingMigration(store, "unexpected", "old")).toEqual([]);
    expect(readEmbeddingMigrationTarget(store)).toEqual(newer);
    expect(listEmbeddingMigrationPods(store)).toEqual(pods);
  });

  it("clears an obsolete choice before a same-target deletion can be interrupted", async () => {
    const store = await twoPodStore();
    const reindex = (
      capsuleId: KnowledgeCapsuleId,
    ): { capsuleId: KnowledgeCapsuleId; choice: "reindex" } => ({
      capsuleId,
      choice: "reindex",
    });
    startEmbeddingMigration(store, TARGET, [reindex(POD_A), reindex(POD_B)]);
    startEmbeddingMigration(store, TARGET, [reindex(POD_A)], "retry", "corr-delete", [POD_B]);
    expect(listEmbeddingMigrationPods(store).map((pod) => pod.capsuleId)).toEqual([POD_A]);
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "undecided-pods" });
  });

  it("settles the open pods of a change whose run is gone as interrupted", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);

    expect(settleInterruptedEmbeddingMigration(store)).toHaveLength(1);
    expect(listEmbeddingMigrationPods(store)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ capsuleId: POD_A, state: "failed", errorCode: "interrupted" }),
      ]),
    );
    expect(settleInterruptedEmbeddingMigration(store)).toHaveLength(0);
  });

  // FU-1219-31.9: what ends a change after its run is gone is linked to the start in the log.
  it("keeps the correlation of the latest start in the record until the change ends", async () => {
    const store = await twoPodStore();
    const recorded = (): unknown => readEmbeddingMigrationTarget(store)?.startCorrelationId;
    startEmbeddingMigration(store, TARGET, [], "run-one", "corr-start-one");
    expect(recorded()).toBe("corr-start-one");
    startEmbeddingMigration(store, TARGET, [], "run-two", "corr-start-two");
    expect(recorded()).toBe("corr-start-two");
    startEmbeddingMigration(store, TARGET, [], "run-three");
    expect(recorded()).toBeUndefined();
    // A damaged value names no start, and the change stays readable.
    store._internal.db
      .prepare(
        "UPDATE schema_meta SET value = json_set(value, '$.startCorrelationId', 7) WHERE key LIKE '%target%'",
      )
      .run();
    expect(readEmbeddingMigrationTarget(store)?.runId).toBe("run-three");
    expect(recorded()).toBeUndefined();
    cancelEmbeddingMigration(store);
    expect(readEmbeddingMigrationTarget(store)).toBeUndefined();
  });

  // CodeRabbit on #4888: the text-change trigger scanned every outstanding shadow vector.
  it("finds a chunk's shadow vector through an index", async () => {
    const store = await twoPodStore();
    const plan = store._internal.db
      .prepare(
        "EXPLAIN QUERY PLAN DELETE FROM vectors_shadow WHERE capsule_id = :c AND chunk_id = :k",
      )
      .all({ c: String(POD_A), k: "chunk" });

    expect(plan.map((row) => String(row.detail)).join(" ")).toContain("idx_vectors_shadow_chunk");
  });

  // CodeRabbit on #4888: a change whose pods were all deleted and whose run was interrupted before
  // its cutover kept its target with nothing left to start or stop.
  it("clears the old shape on empty-store adoption at the same endpoint", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "leave" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    expect(cutOverEmbeddingMigration(store).ok).toBe(true);
    deleteCapsule(store, POD_A);
    deleteCapsule(store, POD_B);
    const route = { modelId: TARGET.modelId, provider: TARGET.provider };
    const published = readActiveCentralEmbeddingEpoch(store);
    expect(adoptActiveCentralEmbedding(store, route)).toEqual(route);
    expect(readActiveCentralEmbedding(store)).toEqual(route);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(published + 1);
    expect(adoptActiveCentralEmbedding(store, route)).toEqual(route);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(published + 1);
  });

  it("detects an interrupted change that has no pod left, which a cutover completes", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, []);
    deleteCapsule(store, POD_A);
    deleteCapsule(store, POD_B);

    expect(isEmptyEmbeddingMigration(store)).toBe(true);
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 0 });
    expect(isEmptyEmbeddingMigration(store)).toBe(false);
    expect(readEmbeddingMigrationTarget(store)).toBeUndefined();
    expect(readActiveCentralEmbedding(store)).toEqual({
      modelId: TARGET.modelId,
      provider: TARGET.provider,
      vectorDimensions: TARGET.vectorDimensions,
      vectorMetric: TARGET.vectorMetric,
    });
  });

  it("discards earlier shadow work when the target model changes again", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [{ capsuleId: POD_A, choice: "reindex" }]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    const other = { ...TARGET, modelId: "other-embedding" };

    startEmbeddingMigration(store, other, [{ capsuleId: POD_B, choice: "reindex" }]);

    expect(count(store, SHADOW, POD_A)).toBe(0);
    expect(listEmbeddingMigrationPods(store).map((pod) => pod.capsuleId)).toEqual([POD_B]);
    expect(readEmbeddingMigrationTarget(store)?.identity.modelId).toBe("other-embedding");
  });

  it("treats a new embedding space behind the same model id as a new target", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [{ capsuleId: POD_A, choice: "reindex" }]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    const sameRouteNewSpace = { ...TARGET, embeddingSpaceFingerprint: "space-2" };

    startEmbeddingMigration(store, sameRouteNewSpace, [{ capsuleId: POD_B, choice: "reindex" }]);

    expect(count(store, SHADOW, POD_A)).toBe(0);
    expect(readEmbeddingMigrationTarget(store)?.identity.embeddingSpaceFingerprint).toBe("space-2");
  });

  it("never sends the text of a pod whose policy denies external embeddings", async () => {
    const store = await twoPodStore();
    updateCapsuleDetails(store, POD_A, { modelUsePolicy: sealedLocalPodModelUsePolicy() });
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    let sent = 0;
    const counting = adapterFor(TARGET, (inputs) => {
      sent += inputs.length;
      return undefined;
    });

    const settled = await reembedPodIntoShadow(store, POD_A, options(counting));

    expect(settled).toMatchObject({ state: "failed", errorCode: "policy-denied" });
    expect(sent).toBe(0);
    expect(count(store, SHADOW, POD_A)).toBe(0);
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
  });

  it("never keeps a vector of text that changed while its embedding was requested", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [
      { capsuleId: POD_A, choice: "reindex" },
      { capsuleId: POD_B, choice: "leave" },
    ]);
    const { db, contentCipher } = store._internal;
    const chunk = db
      .prepare("SELECT id FROM chunks WHERE capsule_id = :c ORDER BY document_id, order_index")
      .get({ c: String(POD_A) }) as { readonly id: string };
    let rewritten = false;
    const rewriting = adapterFor(TARGET, () => {
      if (!rewritten) {
        rewritten = true;
        db.prepare("UPDATE chunks SET augmented_text = :t WHERE id = :id").run({
          t: contentCipher.sealText("rewritten while the request was open"),
          id: chunk.id,
        });
      }
      return undefined;
    });

    const settled = await reembedPodIntoShadow(store, POD_A, options(rewriting));

    expect(rewritten).toBe(true);
    expect(settled).toMatchObject({ state: "pending", errorCode: "changed-during-migration" });
    expect(
      db.prepare("SELECT 1 FROM vectors_shadow WHERE chunk_id = :id").get({ id: chunk.id }),
    ).toBeUndefined();
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });

    expect(reopenChangedPods(store, { finalRound: false })).toEqual([
      expect.objectContaining({ capsuleId: POD_A, state: "pending" }),
    ]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });
  });

  it("reopens a pod whose indexed text changed in place after its shadow re-embed", async () => {
    const store = await twoPodStoreWithMigration();
    expect(reopenChangedPods(store, { finalRound: false })).toHaveLength(0);
    store._internal.db
      .prepare(
        "UPDATE chunks SET context_prefix = 'rewritten' WHERE rowid = (SELECT MIN(rowid) FROM chunks WHERE capsule_id = :c)",
      )
      .run({ c: String(POD_A) });

    expect(reopenChangedPods(store, { finalRound: false })).toHaveLength(1);
    expect(cutOverEmbeddingMigration(store)).toEqual({ ok: false, reason: "pods-not-ready" });
  });

  it("keeps the live pod when another writer removes a passage just before publication", async () => {
    const store = await twoPodStore();
    const other = secondConnection(store);
    cleanups.unshift(() => {
      other.close();
    });
    const db = store._internal.db;
    const exec = db.exec.bind(db);
    const before = count(store, LIVE, POD_A);
    expect(before).toBeGreaterThan(1);
    const publish = vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql === "BEGIN IMMEDIATE" && count(store, SHADOW, POD_A) === before) {
        dropOneShadowRowOf(other);
      }
      exec(sql);
    });
    cleanups.unshift(() => {
      publish.mockRestore();
    });

    const outcome = await replacePodIndexModel(
      store,
      POD_A,
      { identity: TARGET, modelEpoch: readActiveCentralEmbeddingEpoch(store) },
      options(adapterFor(TARGET)),
    );

    expect(outcome).toEqual({ ok: false, code: POD_INDEX_INCOMPLETE_CODE });
    expect(count(store, LIVE, POD_A)).toBe(before);
    expect(count(store, LIVE_OF_MODEL, POD_A)).toBe(0);
    expect(getCapsule(store, POD_A)?.embeddingModelIdentity).toEqual(DEFAULT_EMBEDDING);
    expect(count(store, SHADOW, POD_A)).toBe(0);
  });

  // Without the write lock from the start, the other connection's write lands between this one's
  // read and its first write, which then ends with a raw database error.
  it("takes the write lock before it reads, so no other connection overtakes it", async () => {
    const store = await twoPodStoreWithMigration();
    const other = secondConnection(store);
    cleanups.unshift(() => {
      other.close();
    });
    other._internal.db.exec("PRAGMA busy_timeout = 0");
    const db = store._internal.db;
    const exec = db.exec.bind(db);
    const otherWrites: string[] = [];
    const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql === "DELETE FROM vectors_shadow") {
        try {
          writeMeta(other._internal.db, "test:other-writer", {});
          otherWrites.push("written");
        } catch {
          otherWrites.push("refused");
        }
      }
      exec(sql);
    });
    cleanups.unshift(() => {
      spy.mockRestore();
    });

    expect(() => cancelEmbeddingMigration(store)).not.toThrow();
    expect(otherWrites).toEqual(["refused"]);
  });

  it("leaves a failed pod pending on a retry, with the passages it had finished", async () => {
    const store = await twoPodStore();
    const choices = [{ capsuleId: POD_A, choice: "reindex" as const }];
    startEmbeddingMigration(store, TARGET, choices);
    let requests = 0;
    const failingSecond = adapterFor(TARGET, () =>
      (requests += 1) > 1 ? { ok: false, kind: "unsupported-model" } : undefined,
    );
    const failed = await reembedPodIntoShadow(
      store,
      POD_A,
      options(failingSecond, { batchSize: 1 }),
    );
    expect(failed).toMatchObject({ state: "failed", embeddedCount: 1 });

    startEmbeddingMigration(store, TARGET, choices);

    const [pod] = listEmbeddingMigrationPods(store);
    expect(pod).toMatchObject({ state: "pending", chunkCount: 2, embeddedCount: 1 });
    expect(pod?.errorCode).toBeUndefined();
  });

  it("writes no pod record when an overtaken run's embedding throws", async () => {
    const store = await twoPodStore();
    const choices = [{ capsuleId: POD_A, choice: "reindex" as const }];
    startEmbeddingMigration(store, TARGET, choices, "run-old");
    const overtaken = adapterFor(TARGET, () => {
      startEmbeddingMigration(store, TARGET, choices, "run-new");
      throw new TypeError("embedding transport exploded");
    });

    await expect(
      reembedPodIntoShadow(store, POD_A, options(overtaken, { runId: "run-old" })),
    ).rejects.toThrow("embedding transport exploded");

    const [pod] = listEmbeddingMigrationPods(store);
    expect(pod).toMatchObject({ state: "pending" });
    expect(pod?.errorCode).toBeUndefined();
  });

  it("fails the pod when the embedding of the run that owns the change throws", async () => {
    const store = await twoPodStore();
    startEmbeddingMigration(store, TARGET, [{ capsuleId: POD_A, choice: "reindex" }], "run-own");
    const broken = adapterFor(TARGET, () => {
      throw new TypeError("embedding transport exploded");
    });

    await expect(
      reembedPodIntoShadow(store, POD_A, options(broken, { runId: "run-own" })),
    ).rejects.toThrow("embedding transport exploded");

    expect(listEmbeddingMigrationPods(store)[0]).toMatchObject({
      state: "failed",
      errorCode: "unexpected",
    });
  });

  // Encryption seals the same text differently every time, so only the writer can tell an unchanged
  // rewrite from a changed one.
  it("keeps the shadow vector when the same indexed text is persisted again, although sealing changes its bytes", async () => {
    const store = await twoPodStore();
    const { db } = store._internal;
    const cipher = createEncryptedContentCipher(new Uint8Array(32).fill(7));
    const chunk = db
      .prepare("SELECT id FROM chunks WHERE capsule_id = :c ORDER BY document_id, order_index")
      .get({ c: String(POD_A) }) as { readonly id: ChunkId };
    const row = {
      capsuleId: POD_A,
      chunkId: chunk.id,
      contextualRetrievalKey: "key-1",
      contextPrefix: "where the passage stands",
      augmentedText: "where the passage stands: the passage",
      contextStatus: "generated",
      updatedAt: 1,
    } as const;
    // The fixture wrote this chunk in the clear; an encrypted store holds sealed columns only.
    db.prepare("UPDATE chunks SET augmented_text = NULL, context_prefix = NULL WHERE id = :id").run(
      {
        id: chunk.id,
      },
    );
    persistChunkIndexedText(db, cipher, row);
    startEmbeddingMigration(store, TARGET, [{ capsuleId: POD_A, choice: "reindex" }]);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    const embedded = count(store, SHADOW, POD_A);

    persistChunkIndexedText(db, cipher, { ...row, contextualRetrievalKey: "key-2", updatedAt: 2 });

    expect(count(store, SHADOW, POD_A)).toBe(embedded);
    expect(
      db
        .prepare(
          "SELECT contextual_retrieval_key AS k, context_updated_at AS at FROM chunks WHERE id = :id",
        )
        .get({ id: chunk.id }),
    ).toEqual({ k: "key-2", at: 2 });

    // Each changed column alone makes the shadow vector stale.
    persistChunkIndexedText(db, cipher, { ...row, contextPrefix: "moved to another heading" });
    expect(count(store, SHADOW, POD_A)).toBe(embedded - 1);
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    reopenChangedPods(store, { finalRound: false });
    await reembedPodIntoShadow(store, POD_A, options(adapterFor(TARGET)));
    expect(count(store, SHADOW, POD_A)).toBe(embedded);
    persistChunkIndexedText(db, cipher, {
      ...row,
      contextPrefix: "moved to another heading",
      augmentedText: "a changed passage",
    });
    expect(count(store, SHADOW, POD_A)).toBe(embedded - 1);
  });

  it("overwrites a stored column that can no longer be opened while no shadow vector exists", async () => {
    const store = await twoPodStore();
    const { db } = store._internal;
    const cipher = createEncryptedContentCipher(new Uint8Array(32).fill(7));
    const chunk = db
      .prepare("SELECT id FROM chunks WHERE capsule_id = :c ORDER BY document_id, order_index")
      .get({ c: String(POD_A) }) as { readonly id: ChunkId };
    db.prepare("UPDATE chunks SET augmented_text = 'not sealed' WHERE id = :id").run({
      id: chunk.id,
    });

    persistChunkIndexedText(db, cipher, {
      capsuleId: POD_A,
      chunkId: chunk.id,
      contextualRetrievalKey: "key-1",
      contextPrefix: null,
      augmentedText: "the passage",
      contextStatus: "generated",
      updatedAt: 1,
    });

    const stored = db.prepare("SELECT augmented_text AS t FROM chunks WHERE id = :id").get({
      id: chunk.id,
    }) as { readonly t: string };
    expect(cipher.openText(stored.t)).toBe("the passage");
  });
});
