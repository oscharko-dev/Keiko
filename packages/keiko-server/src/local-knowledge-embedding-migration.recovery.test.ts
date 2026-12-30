import { afterEach, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import {
  openKnowledgeStore,
  readActiveCentralEmbedding,
  readActiveCentralEmbeddingEpoch,
  readEmbeddingMigrationTarget,
  resolveKnowledgeStorePath,
  startEmbeddingMigration,
} from "@oscharko-dev/keiko-local-knowledge";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  embeddingMigrationStatus,
  handleStartEmbeddingMigration,
  recoverEmbeddingMigrationAtStartup,
} from "./local-knowledge-embedding-migration.js";

const target = {
  provider: "local",
  modelId: "replacement",
  vectorDimensions: 16,
  vectorMetric: "cosine",
  normalization: "l2",
  instructionVersion: "keiko-embedding-input-v1",
} as const;

function dependencies(root: string): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    uiDbPath: join(root, "ui.db"),
  };
}

const workspaces: string[] = [];
afterEach(() => {
  for (const root of workspaces.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("starts without creating a knowledge database on a fresh install", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-fresh-start-"));
  workspaces.push(root);
  const deps = dependencies(root);
  try {
    recoverEmbeddingMigrationAtStartup(deps, "fresh-start");
    expect(existsSync(resolveKnowledgeStorePath({ runtimeStateDir: root }))).toBe(false);
  } finally {
    deps.store.close();
  }
});

it("leaves a runless cutover alone on every read until startup takes ownership", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-migration-read-"));
  workspaces.push(root);
  const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: root });
  const deps = dependencies(root);
  const store = openKnowledgeStore({ dbPath });
  try {
    startEmbeddingMigration(store, target, [], "lost-run");
    const before = readEmbeddingMigrationTarget(store);
    expect(before).toBeDefined();
    for (let read = 0; read < 2; read += 1) {
      expect(embeddingMigrationStatus(deps, store, dbPath).running).toBe(false);
      expect(readEmbeddingMigrationTarget(store)).toEqual(before);
      expect(readActiveCentralEmbedding(store)).toBeUndefined();
    }

    recoverEmbeddingMigrationAtStartup(deps, "startup-test");
    const publishedEpoch = readActiveCentralEmbeddingEpoch(store);
    recoverEmbeddingMigrationAtStartup(deps, "second-start");
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(publishedEpoch);
    expect(readEmbeddingMigrationTarget(store)).toBeUndefined();
    expect(readActiveCentralEmbedding(store)?.modelId).toBe(target.modelId);
  } finally {
    store.close();
    deps.store.close();
  }
});

it("leaves an interrupted change alone when a start has no configured model", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-migration-refusal-"));
  workspaces.push(root);
  const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: root });
  const deps = dependencies(root);
  const store = openKnowledgeStore({ dbPath });
  try {
    startEmbeddingMigration(store, target, [], "lost-run");
    const body = JSON.stringify({
      pods: [{ capsuleId: "pod-one", choice: "reindex" }],
      targetModelId: target.modelId,
      targetRevision: "old-revision",
    });
    const req = Readable.from([Buffer.from(body)]) as IncomingMessage;
    req.method = "POST";
    req.headers = { "content-type": "application/json" };
    const result = await handleStartEmbeddingMigration(
      {
        req,
        res: {} as never,
        url: new URL("http://127.0.0.1/api/local-knowledge/embedding-migration"),
        params: {},
        correlationId: "startup-refusal",
      },
      deps,
    );
    expect(result.status).toBe(409);
    expect(readEmbeddingMigrationTarget(store)?.runId).toBe("lost-run");
    expect(readActiveCentralEmbedding(store)).toBeUndefined();
  } finally {
    store.close();
    deps.store.close();
  }
});
