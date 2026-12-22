// Changing the central embedding model of all Knowledge Pods through the server (#4821): the store
// keeps answering with its active model until every chosen pod is re-embedded, and one cutover
// moves them all. Every step writes a body-free Activity Log line.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import type {
  EmbeddingMigrationStatusResponse,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  addSourceToCapsule,
  deleteCapsule,
  getCapsule,
  openKnowledgeStore,
  resolveKnowledgeStorePath,
  startEmbeddingMigration,
  updateCapsuleEmbeddingModelIdentity,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  GatewayConfig,
  ModelProviderConfig,
  OpenAIEmbeddingBatchOutcome,
  OpenAIEmbeddingBatchRequest,
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { afterEach, describe, expect, it } from "vitest";

import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import { deferred } from "./_support.js";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import {
  awaitEmbeddingMigrationRun,
  handleCancelEmbeddingMigration,
  handleGetEmbeddingMigration,
  handleStartEmbeddingMigration,
} from "./local-knowledge-embedding-migration.js";
import {
  activeCentralEmbeddingModel,
  awaitDetachedCapsuleIndexing,
  handleCreateLocalKnowledgeCapsule,
  handleStartLocalKnowledgeCapsuleIndexing,
  handleUpdateLocalKnowledgeCapsule,
  resolveNewCapsuleEmbeddingIdentity,
} from "./local-knowledge-handlers.js";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";
import type { GroundedAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import { handleLocalKnowledgeGroundedAsk } from "./local-knowledge-grounded-qa.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";

const OLD_MODEL = "text-embedding-3-small";
const NEW_MODEL = "qwen3-embedding-8b";
const DIMENSIONS: Readonly<Record<string, number>> = { [OLD_MODEL]: 8, [NEW_MODEL]: 12 };

const tempDirs: string[] = [];
afterEach(() => {
  localKnowledgeIndexingRegistry.reset();
  resetServerLogger();
  while (tempDirs.length > 0) rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
});

function provider(modelId: string): ModelProviderConfig {
  return {
    modelId,
    baseUrl: "https://gateway.example.test/v1",
    apiKey: "redacted",
    timeoutMs: 30_000,
    maxRetries: 1,
    retryBaseDelayMs: 100,
  };
}

function embeddingCapability(modelId: string): NonNullable<GatewayConfig["capabilities"]>[number] {
  return {
    id: modelId,
    kind: "embedding",
    contextWindow: 8_191,
    maxOutputTokens: 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "runtime-configured embedding endpoint",
    preferredUseCases: ["Embeddings"],
    knownLimitations: ["None"],
  };
}

function configWith(central: string): GatewayConfig {
  const models = central === OLD_MODEL ? [OLD_MODEL] : [OLD_MODEL, NEW_MODEL];
  return {
    providers: models.map(provider),
    capabilities: models.map(embeddingCapability),
    circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
    ...(central === OLD_MODEL ? {} : { retrieval: { embeddingModelId: central } }),
  };
}

function vectorFor(modelId: string): { readonly vector: Float32Array; readonly modelId: string } {
  const length = DIMENSIONS[modelId] ?? 4;
  return { vector: Float32Array.from({ length }, (_, i) => (i + 1) / 100), modelId };
}

interface DepsOptions {
  readonly failBatch?: boolean;
  /** Holds every embedding call of the new model until it resolves: the start's model check. */
  readonly newModelGate?: Promise<void>;
}

async function gated<T>(gate: Promise<void> | undefined, modelId: string, value: T): Promise<T> {
  if (gate !== undefined && modelId === NEW_MODEL) await gate;
  return value;
}

function depsFor(tmp: string, central: string, options: DepsOptions = {}): UiHandlerDeps {
  return {
    config: configWith(central),
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    uiDbPath: join(tmp, "keiko-ui.db"),
    localKnowledgeEmbeddingRequest: (request: OpenAIEmbeddingRequest) =>
      gated<OpenAIEmbeddingOutcome>(options.newModelGate, request.modelId, {
        ok: true,
        value: vectorFor(request.modelId),
      }),
    localKnowledgeEmbeddingBatchRequest: (
      request: OpenAIEmbeddingBatchRequest,
    ): Promise<OpenAIEmbeddingBatchOutcome> => {
      const probe = request.inputs.every(
        (input) => input === "ping" || input.startsWith("Keiko embedding space probe:"),
      );
      if (options.failBatch === true && request.modelId === NEW_MODEL && !probe) {
        throw new TypeError("embedding transport exploded");
      }
      return gated<OpenAIEmbeddingBatchOutcome>(options.newModelGate, request.modelId, {
        ok: true,
        value: request.inputs.map(() => vectorFor(request.modelId)),
      });
    },
  };
}

function jsonRequest(body: Record<string, unknown>, method: string): IncomingMessage {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.method = method;
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  return req;
}

function ctx(
  method: string,
  body: Record<string, unknown> = {},
  correlationId?: string,
): RouteContext {
  return {
    correlationId,
    req: jsonRequest(body, method),
    res: {} as never,
    params: {},
    url: new URL("http://127.0.0.1/api/local-knowledge/embedding-migration"),
  };
}

function capture(): BufferedServerLogSink {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  return sink;
}

function lineFor(sink: BufferedServerLogSink, op: string): ServerLogEvent {
  const event = sink.events.find((candidate) => candidate.op === op);
  if (event === undefined) throw new TypeError(`no activity-log line was written for ${op}`);
  return event;
}

function tempWorkspace(): string {
  const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-migration-"));
  tempDirs.push(tmp);
  return tmp;
}

async function indexedPod(deps: UiHandlerDeps, tmp: string, name: string): Promise<string> {
  const docsRoot = join(tmp, `docs-${name}`);
  mkdirSync(docsRoot, { recursive: true });
  writeFileSync(join(docsRoot, "note.md"), `# ${name}\n\nThe ${name} termination period.\n`);
  const created = await handleCreateLocalKnowledgeCapsule(ctx("POST", { displayName: name }), deps);
  const capsuleId = (created.body as { readonly capsule: { readonly id: string } }).capsule.id;
  const store = openKnowledgeStore({ dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }) });
  addSourceToCapsule(store, capsuleId as KnowledgeCapsuleId, {
    id: `src-${name}` as KnowledgeSourceId,
    displayName: name,
    tags: [],
    scope: { kind: "folder", rootPath: docsRoot, recursive: true },
  });
  store.close();
  const accepted = await handleStartLocalKnowledgeCapsuleIndexing(
    { ...ctx("POST"), params: { capsuleId } },
    deps,
  );
  expect(accepted.status).toBe(202);
  await awaitDetachedCapsuleIndexing(capsuleId);
  return capsuleId;
}

const dbPathOf = (tmp: string): string => resolveKnowledgeStorePath({ runtimeStateDir: tmp });

function statusOf(result: RouteResult): EmbeddingMigrationStatusResponse {
  return result.body as EmbeddingMigrationStatusResponse;
}

function podModel(tmp: string, capsuleId: string): string | undefined {
  const store = openKnowledgeStore({ dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }) });
  try {
    return getCapsule(store, capsuleId as KnowledgeCapsuleId)?.embeddingModelIdentity.modelId;
  } finally {
    store.close();
  }
}

const CHAT_MODEL = "migration-fixture-chat";

async function askMigrationPod(
  deps: UiHandlerDeps,
  tmp: string,
  pod: { readonly id: string; readonly name: string },
): Promise<{ readonly answer: GroundedAnswer; readonly requestedModels: readonly string[] }> {
  const config = deps.config;
  const request = deps.localKnowledgeEmbeddingRequest;
  if (config === undefined || request === undefined)
    throw new TypeError("Expected fixture gateway");
  const project = deps.store.createProject(tmp, "Migration question");
  const created = deps.store.createChat(project.path, pod.name, CHAT_MODEL);
  const chat = deps.store.updateChat(created.id, {
    localKnowledgeScope: {
      kind: "capsule",
      capsuleId: pod.id as KnowledgeCapsuleId,
      connectedAtMs: 1,
    },
  });
  const requestedModels: string[] = [];
  const result = await handleLocalKnowledgeGroundedAsk(
    chat,
    {
      chatId: chat.id,
      content: `What is the ${pod.name} termination period?`,
      modelId: CHAT_MODEL,
    },
    {
      ...deps,
      config: { ...config, providers: [...config.providers, provider(CHAT_MODEL)] },
      modelPortFactory: () => ({
        call: (): ReturnType<ModelPort["call"]> =>
          Promise.resolve({
            modelId: CHAT_MODEL,
            content: `The ${pod.name} termination period is documented [1].`,
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "migration-question",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "medium",
            },
          }),
      }),
      localKnowledgeEmbeddingRequest: (call) => {
        if (call.input.includes("termination period")) requestedModels.push(call.modelId);
        return request(call);
      },
    },
    new AbortController().signal,
  );
  expect(result.status).toBe(200);
  return { answer: result.body as GroundedAnswer, requestedModels };
}

async function expectMigrationAnswer(
  deps: UiHandlerDeps,
  tmp: string,
  pod: { readonly id: string; readonly name: string },
  modelId: string,
): Promise<void> {
  const { answer, requestedModels } = await askMigrationPod(deps, tmp, pod);
  expect(requestedModels).toEqual([modelId]);
  expect(answer).toMatchObject({
    groundingKind: "local-knowledge",
    noEvidence: false,
    citations: [{ lineage: { capsuleId: pod.id } }],
  });
}

describe("central embedding-model migration routes (#4821)", () => {
  it("uses the central model for creates and patches carrying per-Pod model fields", async () => {
    const tmp = tempWorkspace();
    const deps = depsFor(tmp, NEW_MODEL);
    const perPodModels = {
      embeddingModelId: OLD_MODEL,
      embeddingModelIdentity: {
        provider: "openai",
        modelId: OLD_MODEL,
        vectorDimensions: vectorFor(OLD_MODEL).vector.length,
        vectorMetric: "cosine",
      },
      rerankerModelId: "foreign-reranker",
      reranker: { modelId: "foreign-reranker" },
    };
    const created = await handleCreateLocalKnowledgeCapsule(
      ctx("POST", { displayName: "Central model fixture", ...perPodModels }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdPod = (created.body as { readonly capsule: { readonly id: string } }).capsule;
    expect(createdPod).toMatchObject({ embeddingModelIdentity: { modelId: NEW_MODEL } });
    expect(JSON.stringify(created.body)).not.toContain("foreign-reranker");
    const updated = await handleUpdateLocalKnowledgeCapsule(
      {
        ...ctx("PATCH", { displayName: "Renamed central model fixture", ...perPodModels }),
        params: { capsuleId: createdPod.id },
      },
      deps,
    );
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      capsule: {
        displayName: "Renamed central model fixture",
        embeddingModelIdentity: { modelId: NEW_MODEL },
      },
    });
    expect(JSON.stringify(updated.body)).not.toContain("foreign-reranker");
    expect(podModel(tmp, createdPod.id)).toBe(NEW_MODEL);
  });

  it("answers from the old active indexes until every selected shadow index can cut over", async () => {
    const tmp = tempWorkspace();
    const old = depsFor(tmp, OLD_MODEL);
    const alpha = { id: await indexedPod(old, tmp, "alpha"), name: "alpha" };
    const beta = { id: await indexedPod(old, tmp, "beta"), name: "beta" };
    const left = { id: await indexedPod(old, tmp, "retained"), name: "retained" };
    const changed = depsFor(tmp, NEW_MODEL);
    const request = changed.localKnowledgeEmbeddingBatchRequest;
    if (request === undefined) throw new TypeError("Expected fixture batch adapter");
    const entered = deferred<boolean>();
    const release = deferred<undefined>();
    let migrationBatches = 0;
    const deps: UiHandlerDeps = {
      ...changed,
      localKnowledgeEmbeddingBatchRequest: async (call) => {
        if (
          call.modelId === NEW_MODEL &&
          call.inputs.some((input) => input.includes("termination period"))
        ) {
          migrationBatches += 1;
          if (migrationBatches === 2) {
            entered.resolve(true);
            await release.promise;
          }
        }
        return request(call);
      },
    };
    const choices = [
      { capsuleId: alpha.id, choice: "reindex" },
      { capsuleId: beta.id, choice: "reindex" },
      { capsuleId: left.id, choice: "leave" },
    ];
    const started = await handleStartEmbeddingMigration(
      ctx("POST", { targetModelId: NEW_MODEL, pods: choices }),
      deps,
    );
    expect(started.status).toBe(202);
    const run = awaitEmbeddingMigrationRun(dbPathOf(tmp));
    try {
      expect(await Promise.race([entered.promise, run.then(() => false)])).toBe(true);
      await expectMigrationAnswer(deps, tmp, alpha, OLD_MODEL);
      await expectMigrationAnswer(deps, tmp, beta, OLD_MODEL);
    } finally {
      release.resolve(undefined);
      await run;
    }
    await expectMigrationAnswer(deps, tmp, alpha, NEW_MODEL);
    await expectMigrationAnswer(deps, tmp, beta, NEW_MODEL);
    const refused = await askMigrationPod(deps, tmp, left);
    expect(refused.requestedModels).toEqual([]);
    expect(refused.answer).toMatchObject({
      noEvidence: true,
      noEvidenceReason: "incompatible-embedding-identity",
      citations: [],
    });
  });

  it("keeps the old model active after a configuration change until the person decides", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL);

    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));

    expect(status).toMatchObject({
      active: { modelId: OLD_MODEL },
      target: { modelId: NEW_MODEL },
      needed: true,
      running: false,
    });
    expect(status.pods).toEqual([
      expect.objectContaining({ capsuleId, displayName: "alpha", documentCount: 1 }),
    ]);
    expect(status.pods[0]?.choice).toBeUndefined();
  });

  it("guards pod questions with the active model, or with the target once the old one is gone", async () => {
    const tmp = tempWorkspace();
    await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const store = openKnowledgeStore({ dbPath: dbPathOf(tmp) });
    try {
      expect(activeCentralEmbeddingModel(configWith(NEW_MODEL), store)?.modelId).toBe(OLD_MODEL);
      const oldRemoved: GatewayConfig = {
        ...configWith(NEW_MODEL),
        providers: [provider(NEW_MODEL)],
        capabilities: [embeddingCapability(NEW_MODEL)],
      };
      expect(activeCentralEmbeddingModel(oldRemoved, store)?.modelId).toBe(NEW_MODEL);
    } finally {
      store.close();
    }
  });

  it("reports the stored model as active and a change as needed once the old one left the configuration", async () => {
    const tmp = tempWorkspace();
    await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const onlyNew: UiHandlerDeps = {
      ...depsFor(tmp, NEW_MODEL),
      config: {
        ...configWith(NEW_MODEL),
        providers: [provider(NEW_MODEL)],
        capabilities: [embeddingCapability(NEW_MODEL)],
      },
    };

    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), onlyNew));

    expect(status).toMatchObject({
      active: { modelId: OLD_MODEL },
      activeConfigured: false,
      target: { modelId: NEW_MODEL },
      needed: true,
    });
  });

  it("refuses a new pod while the active model has left the configuration and the change is unfinished", async () => {
    const tmp = tempWorkspace();
    await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const onlyNew: UiHandlerDeps = {
      ...depsFor(tmp, NEW_MODEL),
      config: {
        ...configWith(NEW_MODEL),
        providers: [provider(NEW_MODEL)],
        capabilities: [embeddingCapability(NEW_MODEL)],
      },
    };

    const created = await handleCreateLocalKnowledgeCapsule(
      ctx("POST", { displayName: "beta" }),
      onlyNew,
    );
    const store = openKnowledgeStore({ dbPath: dbPathOf(tmp) });
    const bound = await resolveNewCapsuleEmbeddingIdentity(onlyNew, store).finally(() => {
      store.close();
    });

    expect(created.status).toBe(409);
    expect(bound.ok).toBe(false);
  });

  it("refuses a second start while the first one is still starting", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL);
    const body = { targetModelId: NEW_MODEL, pods: [{ capsuleId, choice: "reindex" }] };

    const [first, second] = await Promise.all([
      handleStartEmbeddingMigration(ctx("POST", body), changed),
      handleStartEmbeddingMigration(ctx("POST", body), changed),
    ]);
    const third = await handleStartEmbeddingMigration(ctx("POST", body), changed);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect([first.status, second.status].sort()).toEqual([202, 409]);
    expect(third.status).toBe(409);
  });

  it("refuses choices made for another model than the change now moves to, deletions included", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const sink = capture();

    const result = await handleStartEmbeddingMigration(
      ctx(
        "POST",
        { targetModelId: "model-shown-earlier", pods: [{ capsuleId, choice: "delete" }] },
        "corr-migration-target-changed",
      ),
      depsFor(tmp, NEW_MODEL),
    );

    expect(result.status).toBe(409);
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
    const proof = expectActivityLogProof(
      "embedding-migration.refused.line",
      formatActivityLogProofLine(lineFor(sink, "embedding-migration.refused")),
    );
    expect(proof).toMatchObject({ reason: "target-changed" });
  });

  it("never deletes a pod when the central model moves while the start verifies the target", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    // Both models stay configured; only the central choice moves back to the old one, and it moves
    // while the start's model check is talking to the new model.
    const deps: { -readonly [K in keyof UiHandlerDeps]: UiHandlerDeps[K] } = {
      ...depsFor(tmp, NEW_MODEL),
    };
    const moveCentralBack = (modelId: string): void => {
      if (modelId === NEW_MODEL) {
        deps.config = { ...configWith(NEW_MODEL), retrieval: { embeddingModelId: OLD_MODEL } };
      }
    };
    deps.localKnowledgeEmbeddingRequest = (request): Promise<OpenAIEmbeddingOutcome> => {
      moveCentralBack(request.modelId);
      return Promise.resolve({ ok: true, value: vectorFor(request.modelId) });
    };
    deps.localKnowledgeEmbeddingBatchRequest = (request): Promise<OpenAIEmbeddingBatchOutcome> => {
      moveCentralBack(request.modelId);
      return Promise.resolve({
        ok: true,
        value: request.inputs.map(() => vectorFor(request.modelId)),
      });
    };
    const sink = capture();

    const result = await handleStartEmbeddingMigration(
      ctx(
        "POST",
        { targetModelId: NEW_MODEL, pods: [{ capsuleId, choice: "delete" }] },
        "corr-migration-moved-in-preflight",
      ),
      deps,
    );

    expect(result.status).toBe(409);
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
    const proof = expectActivityLogProof(
      "embedding-migration.refused.line",
      formatActivityLogProofLine(lineFor(sink, "embedding-migration.refused")),
    );
    expect(proof).toMatchObject({ reason: "target-changed" });
  });

  it("refuses a start that leaves a pod undecided", async () => {
    const tmp = tempWorkspace();
    await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const sink = capture();

    const result = await handleStartEmbeddingMigration(
      ctx("POST", { targetModelId: NEW_MODEL, pods: [] }, "corr-migration-refused"),
      depsFor(tmp, NEW_MODEL),
    );

    expect(result.status).toBe(409);
    const proof = expectActivityLogProof(
      "embedding-migration.refused.line",
      formatActivityLogProofLine(lineFor(sink, "embedding-migration.refused")),
    );
    expect(proof).toMatchObject({ reason: "undecided-pods" });
  });

  it("re-embeds the chosen pods, cuts over at once and leaves the kept pod on its old model", async () => {
    const tmp = tempWorkspace();
    const oldDeps = depsFor(tmp, OLD_MODEL);
    const reindexed = await indexedPod(oldDeps, tmp, "alpha");
    const kept = await indexedPod(oldDeps, tmp, "beta");
    const changed = depsFor(tmp, NEW_MODEL);
    const sink = capture();

    const started = await handleStartEmbeddingMigration(
      ctx(
        "POST",
        {
          targetModelId: NEW_MODEL,
          pods: [
            { capsuleId: reindexed, choice: "reindex" },
            { capsuleId: kept, choice: "leave" },
          ],
        },
        "corr-migration",
      ),
      changed,
    );
    expect(started.status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(after).toMatchObject({ active: { modelId: NEW_MODEL }, needed: false });
    expect(podModel(tmp, reindexed)).toBe(NEW_MODEL);
    expect(podModel(tmp, kept)).toBe(OLD_MODEL);
    expect(
      expectActivityLogProof(
        "embedding-migration.started.line",
        formatActivityLogProofLine(lineFor(sink, "embedding-migration.started")),
      ),
    ).toMatchObject({ reindexPodCount: 1, leavePodCount: 1, deletePodCount: 0 });
    expect(
      expectActivityLogProof(
        "embedding-migration.pod-settled.line",
        formatActivityLogProofLine(lineFor(sink, "embedding-migration.pod-settled")),
      ),
    ).toMatchObject({ podState: "ready" });
    expect(
      expectActivityLogProof(
        "embedding-migration.cut-over.line",
        formatActivityLogProofLine(lineFor(sink, "embedding-migration.cut-over")),
      ),
    ).toMatchObject({ movedPodCount: 1, leftPodCount: 1 });
    expect(lineFor(sink, "embedding-migration.cut-over").correlationId).toBe("corr-migration");
  });

  it("offers and runs the re-index of a pod left behind after the change completed", async () => {
    const tmp = tempWorkspace();
    const oldDeps = depsFor(tmp, OLD_MODEL);
    const moved = await indexedPod(oldDeps, tmp, "alpha");
    const left = await indexedPod(oldDeps, tmp, "beta");
    const changed = depsFor(tmp, NEW_MODEL);
    const choose = (reindex: string, leave: string): Record<string, unknown> => ({
      targetModelId: NEW_MODEL,
      pods: [
        { capsuleId: reindex, choice: "reindex" },
        { capsuleId: leave, choice: "leave" },
      ],
    });
    await handleStartEmbeddingMigration(ctx("POST", choose(moved, left)), changed);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    const settled = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(settled.needed).toBe(false);
    expect(settled.pods.find((pod) => pod.capsuleId === left)?.reindexRequired).toBe(true);
    expect(settled.pods.find((pod) => pod.capsuleId === moved)?.reindexRequired).toBeUndefined();

    const touchesHealthy = await handleStartEmbeddingMigration(
      ctx("POST", {
        targetModelId: NEW_MODEL,
        pods: [
          { capsuleId: left, choice: "leave" },
          { capsuleId: moved, choice: "delete" },
        ],
      }),
      changed,
    );
    expect(touchesHealthy.status).toBe(409);
    expect(podModel(tmp, moved)).toBe(NEW_MODEL);

    const repair = await handleStartEmbeddingMigration(ctx("POST", choose(left, moved)), changed);
    expect(repair.status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    const repaired = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(podModel(tmp, left)).toBe(NEW_MODEL);
    expect(repaired.pods.some((pod) => pod.reindexRequired === true)).toBe(false);
    const nothingLeft = await handleStartEmbeddingMigration(
      ctx("POST", choose(left, moved)),
      changed,
    );
    expect(nothingLeft.status).toBe(409);
  });

  it("deletes a pod the person chose to delete before the re-embed starts", async () => {
    const tmp = tempWorkspace();
    const deleted = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL);

    const started = await handleStartEmbeddingMigration(
      ctx("POST", { targetModelId: NEW_MODEL, pods: [{ capsuleId: deleted, choice: "delete" }] }),
      changed,
    );
    expect(started.status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(podModel(tmp, deleted)).toBeUndefined();
    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(after).toMatchObject({ active: { modelId: NEW_MODEL }, needed: false, pods: [] });
  });

  it("keeps the old model active and records the failure when the run throws", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL, { failBatch: true });
    const sink = capture();

    await handleStartEmbeddingMigration(
      ctx(
        "POST",
        { targetModelId: NEW_MODEL, pods: [{ capsuleId, choice: "reindex" }] },
        "corr-migration-failed",
      ),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const failure = lineFor(sink, "embedding-migration.run-failed");
    expect(failure.correlationId).toBe("corr-migration-failed");
    expect(
      expectActivityLogProof(
        "embedding-migration.run-failed.line",
        formatActivityLogProofLine(failure),
      ),
    ).toMatchObject({ failureKind: "TypeError" });
    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(after).toMatchObject({ active: { modelId: OLD_MODEL }, needed: true, running: false });
    expect(after.pods[0]).toMatchObject({ state: "failed", errorCode: "unexpected" });
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
  });

  // Audit of #4821: a record whose run is gone (Keiko restarted) showed its pods re-indexing for
  // ever, with nothing to finish them and no way to try again.
  it("shows a change whose run is gone as interrupted and lets the person try again", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL);
    const store = openKnowledgeStore({ dbPath: dbPathOf(tmp) });
    try {
      const identity = getCapsule(store, capsuleId as KnowledgeCapsuleId)?.embeddingModelIdentity;
      if (identity === undefined) throw new Error("expected the pod");
      const target = {
        ...identity,
        modelId: NEW_MODEL,
        vectorDimensions: DIMENSIONS[NEW_MODEL] ?? 0,
      };
      startEmbeddingMigration(store, target, [
        { capsuleId: capsuleId as KnowledgeCapsuleId, choice: "reindex" },
      ]);
    } finally {
      store.close();
    }

    const before = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(before.running).toBe(false);
    expect(before.pods[0]).toMatchObject({ state: "failed", errorCode: "interrupted" });

    const retried = await handleStartEmbeddingMigration(
      ctx("POST", { targetModelId: NEW_MODEL, pods: [{ capsuleId, choice: "reindex" }] }),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(retried.status).toBe(202);
    expect(podModel(tmp, capsuleId)).toBe(NEW_MODEL);
  });

  // CodeRabbit on #4888: a change whose pods were all deleted and whose run was interrupted before
  // its cutover kept its target, with no pod left to start and no run left to stop.
  it("completes a change that has no pod left, with a logged cutover, once its run is gone", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const store = openKnowledgeStore({ dbPath: dbPathOf(tmp) });
    try {
      const identity = getCapsule(store, capsuleId as KnowledgeCapsuleId)?.embeddingModelIdentity;
      if (identity === undefined) throw new Error("expected the pod");
      startEmbeddingMigration(
        store,
        { ...identity, modelId: NEW_MODEL, vectorDimensions: DIMENSIONS[NEW_MODEL] ?? 0 },
        [],
      );
      deleteCapsule(store, capsuleId as KnowledgeCapsuleId);
    } finally {
      store.close();
    }
    const sink = capture();

    const status = statusOf(
      await handleGetEmbeddingMigration(
        ctx("GET", {}, "corr-migration-empty"),
        depsFor(tmp, NEW_MODEL),
      ),
    );

    expect(status).toMatchObject({ active: { modelId: NEW_MODEL }, needed: false, running: false });
    const line = lineFor(sink, "embedding-migration.cut-over");
    expect(line.correlationId).toBe("corr-migration-empty");
    expect(line.extra).toMatchObject({ movedPodCount: 0, leftPodCount: 0 });
  });

  // CodeRabbit on #4888: a repair checked its choices only before the model check, so a full
  // re-index that moved a pod onto the active model meanwhile still let the stale dialog delete it.
  it("never deletes a pod that a full re-index moved onto the active model during a repair start", async () => {
    const tmp = tempWorkspace();
    const oldDeps = depsFor(tmp, OLD_MODEL);
    const moved = await indexedPod(oldDeps, tmp, "alpha");
    const left = await indexedPod(oldDeps, tmp, "beta");
    const changed = depsFor(tmp, NEW_MODEL);
    await handleStartEmbeddingMigration(
      ctx("POST", {
        targetModelId: NEW_MODEL,
        pods: [
          { capsuleId: moved, choice: "reindex" },
          { capsuleId: left, choice: "leave" },
        ],
      }),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const reindexLeftPod = (): void => {
      const store = openKnowledgeStore({ dbPath: dbPathOf(tmp) });
      try {
        const current = getCapsule(store, moved as KnowledgeCapsuleId)?.embeddingModelIdentity;
        if (current === undefined) throw new Error("expected the moved pod");
        store._internal.db.prepare("DELETE FROM vectors WHERE capsule_id = :c").run({ c: left });
        updateCapsuleEmbeddingModelIdentity(store, left as KnowledgeCapsuleId, current);
      } finally {
        store.close();
      }
    };
    const deps: { -readonly [K in keyof UiHandlerDeps]: UiHandlerDeps[K] } = { ...changed };
    deps.localKnowledgeEmbeddingBatchRequest = (request): Promise<OpenAIEmbeddingBatchOutcome> => {
      if (request.modelId === NEW_MODEL && podModel(tmp, left) === OLD_MODEL) reindexLeftPod();
      return Promise.resolve({
        ok: true,
        value: request.inputs.map(() => vectorFor(request.modelId)),
      });
    };
    const sink = capture();

    const repair = await handleStartEmbeddingMigration(
      ctx("POST", {
        targetModelId: NEW_MODEL,
        pods: [
          { capsuleId: left, choice: "delete" },
          { capsuleId: moved, choice: "leave" },
        ],
      }),
      deps,
    );

    expect(repair.status).toBe(409);
    expect(podModel(tmp, left)).toBe(NEW_MODEL);
    expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
      reason: "migration-not-needed",
    });
  });

  // CodeRabbit on #4888: the configuration could move during the last embedding request, and the
  // cutover then published a model that was no longer the central one.
  it("never cuts over to a model that stopped being the central one during the run", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const deps: { -readonly [K in keyof UiHandlerDeps]: UiHandlerDeps[K] } = {
      ...depsFor(tmp, NEW_MODEL),
    };
    deps.localKnowledgeEmbeddingBatchRequest = (request): Promise<OpenAIEmbeddingBatchOutcome> => {
      const probe = request.inputs.every(
        (input) => input === "ping" || input.startsWith("Keiko embedding space probe:"),
      );
      if (request.modelId === NEW_MODEL && !probe) {
        deps.config = { ...configWith(NEW_MODEL), retrieval: { embeddingModelId: OLD_MODEL } };
      }
      return Promise.resolve({
        ok: true,
        value: request.inputs.map(() => vectorFor(request.modelId)),
      });
    };
    const sink = capture();

    const started = await handleStartEmbeddingMigration(
      ctx(
        "POST",
        { targetModelId: NEW_MODEL, pods: [{ capsuleId, choice: "reindex" }] },
        "corr-migration-moved-in-run",
      ),
      deps,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(started.status).toBe(202);
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
    expect(sink.events.some((event) => event.op === "embedding-migration.cut-over")).toBe(false);
    expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
      reason: "target-changed",
    });
  });

  // Audit of #4821: a cancel that arrived while the start still checked the new model found no run
  // to stop, and the start then recorded and ran the change anyway.
  it("stops a start that is cancelled while it still checks the new model", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate });

    const starting = handleStartEmbeddingMigration(
      ctx("POST", { targetModelId: NEW_MODEL, pods: [{ capsuleId, choice: "reindex" }] }),
      changed,
    );
    for (let tick = 0; tick < 50; tick += 1) {
      const polled = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
      if (polled.running) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const cancelled = await handleCancelEmbeddingMigration(ctx("POST", {}), changed);
    release();
    const started = await starting;
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(cancelled.status).toBe(200);
    expect(started.status).toBe(409);
    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(after).toMatchObject({ running: false, needed: true });
    expect(after.pods[0]?.choice).toBeUndefined();
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
  });

  it("cancels a migration and drops its shadow work", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL, { failBatch: true });
    await handleStartEmbeddingMigration(
      ctx("POST", { targetModelId: NEW_MODEL, pods: [{ capsuleId, choice: "reindex" }] }),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const sink = capture();

    const cancelled = await handleCancelEmbeddingMigration(
      ctx("POST", {}, "corr-migration-cancel"),
      changed,
    );

    expect(cancelled.status).toBe(200);
    expect(statusOf(cancelled).pods[0]?.choice).toBeUndefined();
    expectActivityLogProof(
      "embedding-migration.cancelled.line",
      formatActivityLogProofLine(lineFor(sink, "embedding-migration.cancelled")),
    );
  });
});
