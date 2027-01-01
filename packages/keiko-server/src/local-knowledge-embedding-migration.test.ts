// Changing the central embedding model of all Knowledge Pods through the server (#4821): the store
// keeps answering with its active model until every chosen pod is re-embedded, and one cutover
// moves them all. Every step writes a body-free Activity Log line.

import { announceKeikoDataFolders } from "./keiko-data-folders.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import type {
  CapsuleSetId,
  EmbeddingMigrationStatusResponse,
  KnowledgeCapsuleId,
  KnowledgePodSummary,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  addSourceToCapsule,
  createCapsuleSet,
  createSqliteAuditSink,
  deleteCapsule,
  getCapsule,
  holdPodForIndexing,
  listEmbeddingMigrationPods,
  openKnowledgeStore,
  readActiveCentralEmbedding,
  readEmbeddingMigrationTarget,
  resolveKnowledgeStorePath,
  startEmbeddingMigration,
  updateCapsuleDetails,
  updateCapsuleEmbeddingModelIdentity,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  GatewayConfig,
  ModelProviderConfig,
  OpenAIEmbeddingBatchOutcome,
  OpenAIEmbeddingBatchRequest,
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { sealedLocalPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  embeddingMigrationStatus,
  handleCancelEmbeddingMigration,
  handleGetEmbeddingMigration,
  handleStartEmbeddingMigration,
  recoverEmbeddingMigrationAtStartup,
} from "./local-knowledge-embedding-migration.js";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import {
  activeCentralEmbeddingModel,
  capsuleLogDigest,
  awaitDetachedCapsuleIndexing,
  handleCreateLocalKnowledgeCapsule,
  handleListLocalKnowledgeCapsules,
  handleListLocalKnowledgeCapsuleSets,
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
  /** Whether the new model takes this pod content; asked for every request that carries some. */
  readonly takesText?: (text: string) => Promise<boolean>;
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
    localKnowledgeEmbeddingBatchRequest: async (
      request: OpenAIEmbeddingBatchRequest,
    ): Promise<OpenAIEmbeddingBatchOutcome> => {
      const probe = request.inputs.every(
        (input) => input === "ping" || input.startsWith("Keiko embedding space probe:"),
      );
      if (options.failBatch === true && request.modelId === NEW_MODEL && !probe) {
        throw new TypeError("embedding transport exploded");
      }
      if (request.modelId === NEW_MODEL && !probe && options.takesText !== undefined) {
        const taken = await options.takesText(request.inputs.join("\n"));
        if (!taken) return { ok: false, kind: "unsupported-model" };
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

const CREATE_CORRELATION = "corr-first-pod";

async function indexedPod(
  deps: UiHandlerDeps,
  tmp: string,
  name: string,
  text = `# ${name}\n\nThe ${name} termination period.\n`,
  correlationId?: string,
): Promise<string> {
  const docsRoot = join(tmp, `docs-${name}`);
  mkdirSync(docsRoot, { recursive: true });
  writeFileSync(join(docsRoot, "note.md"), text);
  const created = await handleCreateLocalKnowledgeCapsule(
    ctx("POST", { displayName: name }, correlationId),
    deps,
  );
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

/** Two processed pods in the order a change takes them. */
async function podPair(tmp: string): Promise<readonly [string, string]> {
  const deps = depsFor(tmp, OLD_MODEL);
  const one = await indexedPod(deps, tmp, "alpha");
  const other = await indexedPod(deps, tmp, "beta");
  return one < other ? [one, other] : [other, one];
}

function podName(tmp: string, capsuleId: string): string {
  const name = inStore(tmp, (store) => getCapsule(store, capsuleId as KnowledgeCapsuleId));
  if (name === undefined) throw new TypeError("expected the pod");
  return name.displayName;
}

const dbPathOf = (tmp: string): string => resolveKnowledgeStorePath({ runtimeStateDir: tmp });

function statusOf(result: RouteResult): EmbeddingMigrationStatusResponse {
  return result.body as EmbeddingMigrationStatusResponse;
}

// What the dialog holds when the person confirms a change to the new model.
async function confirmedTarget(
  tmp: string,
): Promise<{ readonly targetModelId: string; readonly targetRevision: string }> {
  const shown = statusOf(
    await handleGetEmbeddingMigration(ctx("GET"), depsFor(tmp, NEW_MODEL)),
  ).target;
  if (shown === undefined) throw new TypeError("expected a configured target");
  return { targetModelId: shown.modelId, targetRevision: shown.revision };
}

/** The one shape every refusal of a start or a stop has. */
function refusedWith(code: string): unknown {
  return { error: { code, message: expect.any(String) as unknown } };
}

async function openRunId(deps: UiHandlerDeps): Promise<string> {
  const run = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps)).run;
  if (run === undefined) throw new TypeError("expected an open change");
  return run.id;
}

function inStore<T>(tmp: string, work: (store: KnowledgeStore) => T): T {
  const store = openKnowledgeStore({ dbPath: dbPathOf(tmp) });
  try {
    return work(store);
  } finally {
    store.close();
  }
}

/** Leaves the record of a change to the new model whose run is gone, as a restart does. */
function recordLostChange(tmp: string, id: string): void {
  const capsuleId = id as KnowledgeCapsuleId;
  inStore(tmp, (store) => {
    const identity = getCapsule(store, capsuleId)?.embeddingModelIdentity;
    if (identity === undefined) throw new Error("expected the pod");
    startEmbeddingMigration(
      store,
      { ...identity, modelId: NEW_MODEL, vectorDimensions: DIMENSIONS[NEW_MODEL] ?? 0 },
      [{ capsuleId, choice: "reindex" }],
    );
  });
}

function podModel(tmp: string, capsuleId: string): string | undefined {
  const store = openKnowledgeStore({ dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }) });
  try {
    return getCapsule(store, capsuleId as KnowledgeCapsuleId)?.embeddingModelIdentity.modelId;
  } finally {
    store.close();
  }
}

/** What the overview, the pickers and the composer are told about each pod's search model. */
async function listedCompatibility(
  deps: UiHandlerDeps,
): Promise<ReadonlyMap<string, readonly [string | undefined, boolean]>> {
  const url = new URL("http://127.0.0.1/api/local-knowledge/capsules?includeKnowledgePods=1");
  const listed = await handleListLocalKnowledgeCapsules({ ...ctx("GET"), url }, deps);
  const { knowledgePods } = listed.body as {
    readonly knowledgePods: readonly KnowledgePodSummary[];
  };
  return new Map(
    knowledgePods.map(({ id, retrieval }) => [
      String(id),
      [retrieval.embeddingCompatibilityStatus, retrieval.reindexRecommended === true] as const,
    ]),
  );
}

/** Why the lists call the only pod, and the only set, incompatible; undefined while they are not. */
async function listedReason(
  deps: UiHandlerDeps,
): Promise<{ readonly pod: string | undefined; readonly set: string | undefined }> {
  const read = async (
    route: "capsules" | "capsule-sets",
    list: typeof handleListLocalKnowledgeCapsules,
  ): Promise<string | undefined> => {
    const url = new URL(`http://127.0.0.1/api/local-knowledge/${route}?includeKnowledgePods=1`);
    const { body } = await list({ ...ctx("GET"), url }, deps);
    const [summary] = (body as { readonly knowledgePods: readonly KnowledgePodSummary[] })
      .knowledgePods;
    if (summary === undefined) throw new TypeError("expected a listed entry");
    return summary.retrieval.embeddingCompatibilityStatus === "incompatible"
      ? summary.retrieval.embeddingCompatibilityReason
      : undefined;
  };
  return {
    pod: await read("capsules", handleListLocalKnowledgeCapsules),
    set: await read("capsule-sets", handleListLocalKnowledgeCapsuleSets),
  };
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
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: choices }),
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

  it("sends no text of a pod with a source Keiko no longer reads to the new model", async () => {
    const tmp = tempWorkspace();
    const [refusedId, otherId] = await podPair(tmp);
    const refusedName = podName(tmp, refusedId);
    const changed = depsFor(tmp, NEW_MODEL);
    const request = changed.localKnowledgeEmbeddingBatchRequest;
    if (request === undefined) throw new TypeError("Expected fixture batch adapter");
    const sent: string[] = [];
    const deps: UiHandlerDeps = {
      ...changed,
      localKnowledgeEmbeddingBatchRequest: (call) => {
        sent.push(...call.inputs);
        return request(call);
      },
    };
    const target = await confirmedTarget(tmp);
    announceKeikoDataFolders([join(tmp, `docs-${refusedName}`)]);
    const pods = [refusedId, otherId].map((capsuleId) => ({ capsuleId, choice: "reindex" }));

    await handleStartEmbeddingMigration(ctx("POST", { ...target, pods }), deps);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps));
    announceKeikoDataFolders([]);

    expect(sent.join("\n")).not.toContain(`${refusedName} termination`);
    expect(after.pods.find((pod) => pod.capsuleId === refusedId)).toMatchObject({
      state: "failed",
      errorCode: "source-refused",
    });
    expect(after.pods.find((pod) => pod.capsuleId === otherId)).toMatchObject({ state: "ready" });
    expect(podModel(tmp, otherId)).toBe(OLD_MODEL);
  });

  it("reads migration counts in a bounded number of queries across pods", async () => {
    const tmp = tempWorkspace();
    const deps = depsFor(tmp, OLD_MODEL);
    await indexedPod(deps, tmp, "alpha", undefined, CREATE_CORRELATION);
    await indexedPod(deps, tmp, "beta");
    inStore(tmp, (store) => {
      const statements = vi.spyOn(store._internal.db, "prepare");
      try {
        const { pods } = embeddingMigrationStatus(deps, store, dbPathOf(tmp));
        expect(pods).toHaveLength(2);
        for (const pod of pods) {
          expect(pod.documentCount).toBe(1);
          expect(pod.chunkCount).toBeGreaterThan(0);
        }
        const counts = statements.mock.calls.filter(([sql]) =>
          /COUNT\(\*\) AS n FROM (?:documents|chunks|vectors_shadow)/iu.test(sql),
        );
        expect(counts.length).toBeGreaterThan(0);
        expect(counts.length).toBeLessThanOrEqual(3);
      } finally {
        statements.mockRestore();
      }
    });
  });

  it("reports the configured model without adopting it on an empty store", async () => {
    const tmp = tempWorkspace();
    expect(inStore(tmp, readActiveCentralEmbedding)).toBeUndefined();
    for (const model of [OLD_MODEL, NEW_MODEL]) {
      const result = await handleGetEmbeddingMigration(ctx("GET"), depsFor(tmp, model));
      expect(statusOf(result)).toMatchObject({ active: { modelId: model }, needed: false });
      expect(inStore(tmp, readActiveCentralEmbedding)).toBeUndefined();
    }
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
    const bound = await resolveNewCapsuleEmbeddingIdentity(onlyNew, store, undefined).finally(
      () => {
        store.close();
      },
    );

    expect(created.status).toBe(409);
    expect(bound.ok).toBe(false);
  });

  it("binds a new pod to the model that became central while the earlier one was being checked", async () => {
    const tmp = tempWorkspace();
    let config = configWith(OLD_MODEL);
    const asked: string[] = [];
    const base = depsFor(tmp, OLD_MODEL);
    const answer = base.localKnowledgeEmbeddingBatchRequest;
    if (answer === undefined) throw new TypeError("expected the embedding seam");
    const deps: UiHandlerDeps = {
      ...base,
      get config() {
        return config;
      },
      localKnowledgeEmbeddingBatchRequest: (request) => {
        if (!asked.includes(request.modelId)) asked.push(request.modelId);
        config = configWith(NEW_MODEL);
        return answer(request);
      },
    };
    const store = openKnowledgeStore({ dbPath: dbPathOf(tmp) });
    const bound = await resolveNewCapsuleEmbeddingIdentity(deps, store, undefined).finally(() => {
      store.close();
    });

    expect(asked).toEqual([OLD_MODEL, NEW_MODEL]);
    expect(bound).toMatchObject({ ok: true, identity: { modelId: NEW_MODEL } });
  });

  it("refuses a second start while the first one is still starting", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL);
    const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };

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
        {
          ...(await confirmedTarget(tmp)),
          targetModelId: "model-shown-earlier",
          pods: [{ capsuleId, choice: "delete" }],
        },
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
        { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "delete" }] },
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
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [] }, "corr-migration-refused"),
      depsFor(tmp, NEW_MODEL),
    );

    expect(result.status).toBe(409);
    const proof = expectActivityLogProof(
      "embedding-migration.refused.line",
      formatActivityLogProofLine(lineFor(sink, "embedding-migration.refused")),
    );
    expect(proof).toMatchObject({ reason: "undecided-pods" });
    expect(result.body).toEqual(refusedWith("MIGRATION_CHOICES_INCOMPLETE"));
  });

  // FU-1218-57.2: three different problems with the choices were refused with one code, so a caller
  // could not tell which of them it has to repair.
  it("refuses a choice for a pod that does not exist with a code of its own", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const sink = capture();

    const result = await handleStartEmbeddingMigration(
      ctx("POST", {
        ...(await confirmedTarget(tmp)),
        pods: [
          { capsuleId, choice: "delete" },
          { capsuleId: "pod-that-never-was", choice: "leave" },
        ],
      }),
      depsFor(tmp, NEW_MODEL),
    );

    expect(result.status).toBe(409);
    expect(result.body).toEqual(refusedWith("MIGRATION_POD_UNKNOWN"));
    expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
      reason: "unknown-pod",
    });
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
  });

  it("names a pod deleted while the start checks the model as unknown, not as undecided", async () => {
    const tmp = tempWorkspace();
    const [kept, gone] = await podPair(tmp);
    const gate = deferred<undefined>();
    const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate.promise });
    const starting = handleStartEmbeddingMigration(
      ctx("POST", {
        ...(await confirmedTarget(tmp)),
        pods: [kept, gone].map((capsuleId) => ({ capsuleId, choice: "leave" })),
      }),
      changed,
    );
    await vi.waitFor(async () => {
      expect(await openRunId(changed)).toBeDefined();
    });
    inStore(tmp, (store) => {
      deleteCapsule(store, gone as KnowledgeCapsuleId, createSqliteAuditSink(store));
    });
    gate.resolve(undefined);

    const result = await starting;
    expect(result.status).toBe(409);
    expect(result.body).toEqual(refusedWith("MIGRATION_POD_UNKNOWN"));
  });

  it("refuses a repair of a pod that needs none with a code of its own", async () => {
    const tmp = tempWorkspace();
    const [moved, left] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL);
    const start = async (
      movedChoice: string,
      ...more: readonly { readonly capsuleId: string; readonly choice: string }[]
    ): Promise<RouteResult> =>
      handleStartEmbeddingMigration(
        ctx("POST", {
          ...(await confirmedTarget(tmp)),
          pods: [
            { capsuleId: moved, choice: movedChoice },
            { capsuleId: left, choice: "leave" },
            ...more,
          ],
        }),
        changed,
      );
    expect((await start("reindex")).status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const sink = capture();

    const repair = await start("delete");

    expect(repair.status).toBe(409);
    expect(repair.body).toEqual(refusedWith("MIGRATION_POD_NOT_LEFT_BEHIND"));
    expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
      reason: "pod-not-left-behind",
    });
    // A pod that is gone is unknown in a repair too, not one that needs no repair.
    const gone = await start("leave", { capsuleId: "pod-that-never-was", choice: "delete" });
    expect(gone.body).toEqual(refusedWith("MIGRATION_POD_UNKNOWN"));
    expect(podModel(tmp, moved)).toBe(NEW_MODEL);
  });

  it("records when the store takes its first search model, once (FU-1218-65.1)", async () => {
    const tmp = tempWorkspace();
    const deps = depsFor(tmp, OLD_MODEL);
    const sink = capture();
    await indexedPod(deps, tmp, "alpha", undefined, CREATE_CORRELATION);
    await indexedPod(deps, tmp, "beta");

    const adopted = sink.events.filter((line) => line.op === "embedding-migration.model-adopted");
    expect(adopted).toHaveLength(1);
    expect(
      expectActivityLogProof(
        "embedding-migration.model-adopted.line",
        formatActivityLogProofLine(adopted[0] as ServerLogEvent),
      ),
    ).toMatchObject({ firstAdoption: true });
    // The line joins the request that made the store take the model.
    expect(adopted[0]?.correlationId).toBe(CREATE_CORRELATION);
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
          ...(await confirmedTarget(tmp)),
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
    // A long change shows which pod it is working on before that pod settles (FU-1218-65.1).
    expect(
      expectActivityLogProof(
        "embedding-migration.pod-started.line",
        formatActivityLogProofLine(lineFor(sink, "embedding-migration.pod-started")),
      ),
    ).toMatchObject({ joinedDuringRun: false });
    expect(
      expectActivityLogProof(
        "embedding-migration.cut-over.line",
        formatActivityLogProofLine(lineFor(sink, "embedding-migration.cut-over")),
      ),
    ).toMatchObject({ movedPodCount: 1, leftPodCount: 1 });
    expect(lineFor(sink, "embedding-migration.cut-over").correlationId).toBe("corr-migration");
    // #4887: `keiko support analyze` rebuilds the whole change as one timeline of the start request.
    const persisted = sink.events.map((event) => formatActivityLogProofLine(event)).join("\n");
    const timeline = analyzeLogText(persisted).timelines.find(
      (entry) => entry.correlationId === "corr-migration",
    );
    expect(timeline?.embeddingMigration).toContainEqual(
      expect.objectContaining({ phase: "round", fields: { round: 1, reopenedPodCount: 0 } }),
    );
    expectActivityLogProof(
      "embedding-migration.round.line",
      formatActivityLogProofLine(lineFor(sink, "embedding-migration.round")),
    );
    const migration = timeline?.lines.map((line) => line.op) ?? [];
    expect(migration.filter((op) => op.startsWith("embedding-migration."))).toEqual([
      "embedding-migration.started",
      "embedding-migration.pod-started",
      "embedding-migration.pod-settled",
      "embedding-migration.round",
      "embedding-migration.cut-over",
    ]);
  });

  it("offers and runs the re-index of a pod left behind after the change completed", async () => {
    const tmp = tempWorkspace();
    const oldDeps = depsFor(tmp, OLD_MODEL);
    const moved = await indexedPod(oldDeps, tmp, "alpha");
    const left = await indexedPod(oldDeps, tmp, "beta");
    const changed = depsFor(tmp, NEW_MODEL);
    const confirmed = await confirmedTarget(tmp);
    const choose = (reindex: string, leave: string): Record<string, unknown> => ({
      ...confirmed,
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
    const listed = await listedCompatibility(changed);
    expect(listed.get(left)).toEqual(["incompatible", true]);
    expect(listed.get(moved)).toEqual(["same", false]);

    const touchesHealthy = await handleStartEmbeddingMigration(
      ctx("POST", {
        ...(await confirmedTarget(tmp)),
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
      ctx("POST", {
        ...(await confirmedTarget(tmp)),
        pods: [{ capsuleId: deleted, choice: "delete" }],
      }),
      changed,
    );
    expect(started.status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(podModel(tmp, deleted)).toBeUndefined();
    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(after).toMatchObject({ active: { modelId: NEW_MODEL }, needed: false, pods: [] });
    // No open change: there is no work a new start could keep or drop.
    expect(after).not.toHaveProperty("keepsWork");
  });

  it.each(["open", "close", "run and close"] as const)(
    "reports a detached store %s failure under the start id and settles the wait",
    async (stage) => {
      const tmp = tempWorkspace();
      const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
      const changed = depsFor(tmp, NEW_MODEL, { failBatch: stage === "run and close" });
      const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
      const sink = capture();
      const handlers = await import("./local-knowledge-handlers.js");
      const open = handlers.openStoreForDeps;
      // The route opens its own handle before the detached run opens a second one.
      const probe = vi.spyOn(handlers, "openStoreForDeps").mockImplementationOnce(open);
      probe.mockImplementationOnce((deps) => {
        if (stage === "open") throw new RangeError("fixture-open");
        const env = open(deps);
        return {
          ...env,
          close(): void {
            env.close();
            throw new RangeError("fixture-close");
          },
        };
      });
      try {
        const result = await handleStartEmbeddingMigration(
          ctx("POST", body, "corr-store"),
          changed,
        );
        expect(result.status).toBe(202);
        await expect(awaitEmbeddingMigrationRun(dbPathOf(tmp))).resolves.toBeUndefined();
      } finally {
        probe.mockRestore();
      }
      const failures = sink.events.filter((event) => event.op === "embedding-migration.run-failed");
      expect(failures).toMatchObject([
        ...(stage === "run and close"
          ? [{ correlationId: "corr-store", extra: { failureKind: "TypeError" } }]
          : []),
        { correlationId: "corr-store", extra: { failureKind: "RangeError" } },
      ]);
      expect(podModel(tmp, capsuleId)).toBe(stage === "close" ? NEW_MODEL : OLD_MODEL);
    },
  );

  it("keeps untrusted adapter error codes out of migration evidence", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const sink = capture();
    const knowledge = await import("@oscharko-dev/keiko-local-knowledge");
    const embed = knowledge.reembedPodIntoShadow;
    const spy = vi
      .spyOn(knowledge, "reembedPodIntoShadow")
      .mockImplementationOnce(async (...args) => {
        const settled = await embed(...args);
        return settled === undefined
          ? undefined
          : { ...settled, state: "failed", errorCode: "untrusted-adapter-label" };
      });
    try {
      await handleStartEmbeddingMigration(
        ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
        depsFor(tmp, NEW_MODEL),
      );
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
      expect(lineFor(sink, "embedding-migration.pod-settled").extra).toMatchObject({
        podErrorKind: "unknown",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the old model active and records the failure when the run throws", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL, { failBatch: true });
    const sink = capture();

    await handleStartEmbeddingMigration(
      ctx(
        "POST",
        { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] },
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

  it("keeps a provider refusal while resuming the pending Pod of a lost round", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL, {
      takesText: () => Promise.resolve(false),
    });
    await startBoth(tmp, [first, second], changed);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    inStore(tmp, (store) => {
      const record = readEmbeddingMigrationTarget(store);
      if (record === undefined) throw new TypeError("expected an unfinished run");
      startEmbeddingMigration(
        store,
        record.identity,
        [{ capsuleId: second as KnowledgeCapsuleId, choice: "reindex" }],
        "lost-round",
        "corr-lost-round",
      );
    });
    const retry = vi.fn(() => Promise.resolve(true));
    recoverEmbeddingMigrationAtStartup(
      depsFor(tmp, NEW_MODEL, { takesText: retry }),
      "corr-hold-refusal",
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(recordedPod(tmp, first)).toMatchObject({
      state: "failed",
      errorCode: "EMBEDDING_ADAPTER_FAILED",
    });
    expect(recordedPod(tmp, second)).toMatchObject({ state: "ready" });
    expect(podModel(tmp, first)).toBe(OLD_MODEL);
    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(status.run).toMatchObject({ state: "failed", lastError: "unexpected" });
    expect(status.totals).toMatchObject({ failedPodCount: 1, readyPodCount: 1 });
    expect(status.canCutOver).toBe(false);
  });

  it("resumes a verified run once at startup and keeps the ready Pod's shadow vectors", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const pods = [first, second].map((capsuleId) => ({ capsuleId, choice: "reindex" }));
    const firstName = podName(tmp, first);
    await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods }, "corr-resume-start"),
      {
        ...depsFor(tmp, NEW_MODEL, {
          takesText: (text) => Promise.resolve(text.includes(firstName)),
        }),
      },
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    inStore(tmp, (store) => {
      expect(listEmbeddingMigrationPods(store).map((pod) => pod.state)).toEqual([
        "ready",
        "failed",
      ]);
      const record = readEmbeddingMigrationTarget(store);
      if (record === undefined) throw new Error("expected an unfinished run");
      expect(record).toMatchObject({ runState: "failed", lastError: "unexpected" });
      store._internal.db
        .prepare(
          "UPDATE embedding_migration_pods SET error_code = 'interrupted' WHERE capsule_id = ?",
        )
        .run(second);
      // A retry has acquired the existing shadow rows but has not dispatched its next Pod yet.
      startEmbeddingMigration(store, record.identity, [], "lost-verified-run", "corr-resume-start");
    });
    const sink = capture();
    const sent: string[] = [];
    const resumed = depsFor(tmp, NEW_MODEL, {
      takesText: (text) => {
        sent.push(text);
        return Promise.resolve(true);
      },
    });
    recoverEmbeddingMigrationAtStartup(resumed, "corr-resume");
    recoverEmbeddingMigrationAtStartup(resumed, "corr-resume-again");
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(lineFor(sink, "embedding-migration.started")).toMatchObject({
      correlationId: "corr-resume",
      parentCorrelationId: "corr-resume-start",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(podName(tmp, second));
    expect(podModel(tmp, first)).toBe(NEW_MODEL);
    expect(podModel(tmp, second)).toBe(NEW_MODEL);
    expect(inStore(tmp, readEmbeddingMigrationTarget)).toBeUndefined();
  });

  it("holds the change for confirmation when the verified space has changed at startup", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    recordLostChange(tmp, capsuleId);
    inStore(tmp, (store) => {
      const record = readEmbeddingMigrationTarget(store);
      if (record === undefined) throw new TypeError("expected an unfinished run");
      startEmbeddingMigration(store, record.identity, [], "old-space", "corr-before-restart");
    });
    const sent = vi.fn(() => Promise.resolve(true));
    recoverEmbeddingMigrationAtStartup(depsFor(tmp, NEW_MODEL, { takesText: sent }), "corr-hold");
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(sent).not.toHaveBeenCalled();
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
    expect(inStore(tmp, readEmbeddingMigrationTarget)).toMatchObject({
      runState: "failed",
      lastError: "interrupted",
    });
  });

  // Audit of #4821: a record whose run is gone (Keiko restarted) showed its pods re-indexing for
  // ever, with nothing to finish them and no way to try again.
  it("shows a change whose run is gone as interrupted and lets the person try again", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL);
    recordLostChange(tmp, capsuleId);
    const sink = capture();

    const pending = inStore(tmp, (store) => listEmbeddingMigrationPods(store));
    await handleGetEmbeddingMigration(ctx("GET", {}, "corr-status-read"), changed);
    expect(inStore(tmp, (store) => listEmbeddingMigrationPods(store))).toEqual(pending);
    recoverEmbeddingMigrationAtStartup(changed, "corr-recover");
    recoverEmbeddingMigrationAtStartup(changed, "corr-recover-again");
    const settlements = sink.events.filter((line) => line.op === "embedding-migration.pod-settled");
    expect(settlements).toHaveLength(1);
    const before = statusOf(
      await handleGetEmbeddingMigration(ctx("GET", {}, "corr-status-after"), changed),
    );
    expect(lineFor(sink, "embedding-migration.pod-settled")).toMatchObject({
      correlationId: "corr-recover",
      extra: { podErrorKind: "interrupted" },
    });
    expect(before.running).toBe(false);
    expect(before.pods[0]).toMatchObject({ state: "failed", errorCode: "interrupted" });
    expect(before.keepsWork).toBe(true);

    const retried = await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(retried.status).toBe(202);
    expect(podModel(tmp, capsuleId)).toBe(NEW_MODEL);
  });

  it("records interruption at startup before accepting a new start", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const confirmed = await confirmedTarget(tmp);
    recordLostChange(tmp, capsuleId);
    const sink = capture();
    const changed = depsFor(tmp, NEW_MODEL);
    const stale = await handleStartEmbeddingMigration(
      ctx("POST", {
        ...confirmed,
        targetRevision: "f".repeat(64),
        pods: [{ capsuleId, choice: "reindex" }],
      }),
      changed,
    );
    expect(stale.status).toBe(409);
    for (const correlation of ["corr-poll-first", "corr-poll-second"]) {
      const status = statusOf(
        await handleGetEmbeddingMigration(ctx("GET", {}, correlation), changed),
      );
      expect(status.running).toBe(false);
      expect(status.pods[0]?.state).toBe("pending");
    }
    expect(sink.events.some((event) => event.op === "embedding-migration.pod-settled")).toBe(false);
    const pending = inStore(tmp, (store) => listEmbeddingMigrationPods(store));
    expect(pending[0]?.state).toBe("pending");
    recoverEmbeddingMigrationAtStartup(changed, "corr-boot");
    const started = await handleStartEmbeddingMigration(
      ctx("POST", { ...confirmed, pods: [{ capsuleId, choice: "reindex" }] }, "corr-restart"),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(started.status).toBe(202);
    expect(lineFor(sink, "embedding-migration.pod-settled")).toMatchObject({
      correlationId: "corr-boot",
      extra: { podErrorKind: "interrupted" },
    });
  });

  // The next change uses the configured model, so the choice must compare the pods with that one and
  // not with the model an ended change was moving to.
  it("compares pods with the configured model once an ended change had another one", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    recordLostChange(tmp, capsuleId);

    const configured = (model: string): Promise<RouteResult> =>
      handleGetEmbeddingMigration(ctx("GET"), depsFor(tmp, model));
    expect(statusOf(await configured(NEW_MODEL)).pods[0]?.onTargetModel).toBeUndefined();
    expect(statusOf(await configured(OLD_MODEL)).pods[0]?.onTargetModel).toBe(true);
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

    const changed = depsFor(tmp, NEW_MODEL);
    await handleGetEmbeddingMigration(ctx("GET"), changed);
    expect(inStore(tmp, readEmbeddingMigrationTarget)).toBeDefined();
    recoverEmbeddingMigrationAtStartup(changed, "corr-migration-empty");
    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));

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
        ...(await confirmedTarget(tmp)),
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
        ...(await confirmedTarget(tmp)),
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
        { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] },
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
    expect(inStore(tmp, listEmbeddingMigrationPods)).toMatchObject([
      { state: "failed", errorCode: "target-changed" },
    ]);
    const settled = sink.events.filter((event) => event.op === "embedding-migration.pod-settled");
    expect(settled.at(-1)).toMatchObject({
      correlationId: "corr-migration-moved-in-run",
      extra: { podErrorKind: "target-changed" },
    });
  });

  it("says why a run ended whose model has no connection any more", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const deps: { -readonly [K in keyof UiHandlerDeps]: UiHandlerDeps[K] } = {
      ...depsFor(tmp, NEW_MODEL),
    };
    const sink = capture();
    const write = sink.write.bind(sink);
    // The connection is removed between the accepted start and the run's first step.
    vi.spyOn(sink, "write").mockImplementation((event) => {
      write(event);
      if (event.op !== "embedding-migration.started") return;
      const config = configWith(OLD_MODEL);
      const providers = config.providers.filter((entry) => entry.modelId !== NEW_MODEL);
      deps.config = { ...config, providers };
    });

    await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
      deps,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps));
    expect(after.pods[0]).toMatchObject({ state: "failed", errorCode: "target-not-configured" });
  });

  // FU-1219-22.6: the run stopped and the next read called it "interrupted, for example by a restart".
  it("says why a run ended that a changed model stopped", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const deps: { -readonly [K in keyof UiHandlerDeps]: UiHandlerDeps[K] } = {
      ...depsFor(tmp, NEW_MODEL),
    };
    const request = depsFor(tmp, NEW_MODEL, {
      takesText: () => {
        // The new model leaves the configuration after the first pod's passages were sent.
        deps.config = configWith(OLD_MODEL);
        return Promise.resolve(true);
      },
    }).localKnowledgeEmbeddingBatchRequest;
    if (request === undefined) throw new TypeError("Expected fixture gateway");
    deps.localKnowledgeEmbeddingBatchRequest = request;
    const sink = capture();

    await handleStartEmbeddingMigration(
      ctx(
        "POST",
        {
          ...(await confirmedTarget(tmp)),
          pods: [first, second].map((capsuleId) => ({ capsuleId, choice: "reindex" })),
        },
        "corr-migration-reason",
      ),
      deps,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps));
    expect(after.pods.find((pod) => pod.capsuleId === second)).toMatchObject({
      state: "failed",
      errorCode: "target-changed",
    });
    // Another model is configured by now: the panel must not promise to continue.
    expect(after.keepsWork).toBe(false);
    expect(
      sink.events.filter(
        (event) =>
          event.op === "embedding-migration.pod-settled" &&
          event.correlationId === "corr-migration-reason",
      ),
    ).toHaveLength(2);
  });

  function replaceStoredPassage(tmp: string, capsuleId: string, text: string): void {
    inStore(tmp, ({ _internal: { contentCipher, db } }) =>
      db
        .prepare("UPDATE chunks SET augmented_text = :text WHERE capsule_id = :capsule")
        .run({ text: contentCipher.sealText(text), capsule: capsuleId }),
    );
  }

  it("includes a pod created during the last embedding request in the same cutover", async () => {
    const tmp = tempWorkspace();
    const active = depsFor(tmp, OLD_MODEL);
    const first = await indexedPod(active, tmp, "alpha");
    const submitted: string[] = [];
    let late: string | undefined;
    const target = depsFor(tmp, NEW_MODEL, {
      takesText: async (text) => {
        submitted.push(text);
        late ??= await indexedPod(active, tmp, "beta");
        return true;
      },
    });
    const sink = capture();
    const started = await handleStartEmbeddingMigration(
      ctx("POST", {
        ...(await confirmedTarget(tmp)),
        pods: [{ capsuleId: first, choice: "reindex" }],
      }),
      target,
    );
    expect(started.status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(late).toBeDefined();
    expect(submitted.filter((text) => text.includes("beta"))).toHaveLength(1);
    expect(podModel(tmp, first)).toBe(NEW_MODEL);
    expect(podModel(tmp, String(late))).toBe(NEW_MODEL);
    // The log tells the late pod from the one the run started with.
    const joined = sink.events
      .filter((line) => line.op === "embedding-migration.pod-started")
      .map((line) => line.extra?.joinedDuringRun);
    expect(joined).toEqual([false, true]);
  });

  it("retries a Pod changed during its own provider request and cuts over both Pods", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const original = podName(tmp, first);
    const edited = "The replacement policy for this Pod.";
    const submitted: string[] = [];
    const deps = depsFor(tmp, NEW_MODEL, {
      takesText: (text) => {
        submitted.push(text);
        if (text.includes(original)) replaceStoredPassage(tmp, first, edited);
        return Promise.resolve(true);
      },
    });
    const sink = capture();
    const pods = [first, second].map((capsuleId) => ({ capsuleId, choice: "reindex" }));
    const response = await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods }, "corr-migration-changed"),
      deps,
    );
    expect(response.status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(submitted.filter((text) => text.includes(edited))).toHaveLength(1);
    expect([podModel(tmp, first), podModel(tmp, second)]).toEqual([NEW_MODEL, NEW_MODEL]);
    expect(lineFor(sink, "embedding-migration.pod-settled")).toMatchObject({
      correlationId: "corr-migration-changed",
      extra: { podState: "pending", podErrorKind: "changed-during-migration" },
    });
  });

  it("keeps a confirmed provider refusal when another Pod changes after embedding", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const refusing = podName(tmp, second);
    let providerRefusals = 0;
    const edited = "Replacement text while the second Pod is being embedded.";
    const submitted: string[] = [];
    const deps = depsFor(tmp, NEW_MODEL, {
      takesText: (text) => {
        submitted.push(text);
        if (!text.includes(refusing)) return Promise.resolve(true);
        providerRefusals += 1;
        if (providerRefusals === 1) replaceStoredPassage(tmp, first, edited);
        return Promise.resolve(false);
      },
    });
    const pods = [first, second].map((capsuleId) => ({ capsuleId, choice: "reindex" }));
    await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods }),
      deps,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(submitted.filter((text) => text.includes(edited))).toHaveLength(1);
    expect(providerRefusals).toBe(1);
    const result = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps));
    expect(result.pods.find(({ capsuleId }) => capsuleId === first)).toMatchObject({
      state: "ready",
    });
    expect(result.pods.find(({ capsuleId }) => capsuleId === second)).toMatchObject({
      state: "failed",
      errorCode: "EMBEDDING_ADAPTER_FAILED",
    });
    expect([podModel(tmp, first), podModel(tmp, second)]).toEqual([OLD_MODEL, OLD_MODEL]);
  });

  it("keeps the existing round limit when a Pod changes during every provider request", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    let requests = 0;
    const deps = depsFor(tmp, NEW_MODEL, {
      takesText: () => {
        requests += 1;
        replaceStoredPassage(tmp, capsuleId, "Stored text version " + String(requests));
        return Promise.resolve(true);
      },
    });
    await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
      deps,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(requests).toBe(3);
    const result = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps));
    expect(result.pods[0]).toMatchObject({
      state: "failed",
      errorCode: "changed-during-migration",
    });
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
  });

  it("records the pod that kept changing until the last round", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const sink = capture();
    const write = sink.write.bind(sink);
    let changes = 0;
    // Another process rewrites a passage of the pod each time its re-embed finished.
    vi.spyOn(sink, "write").mockImplementation((event) => {
      write(event);
      if (event.extra?.podState !== "ready") return;
      changes += 1;
      inStore(tmp, (store) =>
        store._internal.db
          .prepare("UPDATE chunks SET context_prefix = :p WHERE capsule_id = :c")
          .run({ p: `rewritten ${String(changes)}`, c: capsuleId }),
      );
    });

    await handleStartEmbeddingMigration(
      ctx(
        "POST",
        { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] },
        "corr-migration-kept-changing",
      ),
      depsFor(tmp, NEW_MODEL),
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    const rounds = sink.events.filter((event) => event.op === "embedding-migration.round");
    expect(rounds.map((event) => event.extra)).toMatchObject([
      { round: 1, reopenedPodCount: 1 },
      { round: 2, reopenedPodCount: 1 },
      { round: 3, reopenedPodCount: 0 },
    ]);
    expect(rounds.every((event) => event.correlationId === "corr-migration-kept-changing")).toBe(
      true,
    );
    const settled = sink.events.filter((event) => event.op === "embedding-migration.pod-settled");
    expect(settled.map((event) => event.extra?.podState)).toEqual([
      "ready",
      "ready",
      "ready",
      "failed",
    ]);
    expect(settled.at(-1)).toMatchObject({
      level: "warn",
      correlationId: "corr-migration-kept-changing",
      extra: { podErrorKind: "changed-during-migration" },
    });
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
  });

  // Two processes can share one store: a change recorded over a running one is not this run's to
  // publish, and the run says that it stopped.
  it("publishes nothing once another process recorded its own change", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    let release = (): void => undefined;
    const request = depsFor(tmp, NEW_MODEL, {
      takesText: () => {
        // Its pod is also being processed: a run that is no longer this change's starts no new wait.
        release = holdPodForIndexing(capsuleId as KnowledgeCapsuleId);
        inStore(tmp, (store) => {
          store._internal.db.exec(
            "UPDATE schema_meta SET value = json_set(value, '$.runId', 'run-other') " +
              "WHERE json_extract(value, '$.runId') IS NOT NULL",
          );
        });
        return Promise.resolve(true);
      },
    });
    const sink = capture();

    await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
      request,
    );
    try {
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    } finally {
      release();
    }

    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
    expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
      reason: "run-changed",
    });
    const ops = sink.events.map((event) => event.op);
    expect(ops).not.toContain("embedding-migration.pod-settled");
    expect(ops).not.toContain("embedding-migration.waiting");
  });

  // FU-1218-12.3: the count was written only when a pod settled, so it stayed at 0 for the whole pod.
  it("counts the passages of a pod while it is embedded", async () => {
    const tmp = tempWorkspace();
    const old = depsFor(tmp, OLD_MODEL);
    const long = Array.from(
      { length: 400 },
      (_, index) => `## Section ${String(index)}\n\n${"A notice period applies here. ".repeat(20)}`,
    ).join("\n\n");
    const capsuleId = await indexedPod(old, tmp, "alpha", long);
    const gate = deferred<boolean>();
    let requests = 0;
    const changed = depsFor(tmp, NEW_MODEL, {
      takesText: () => {
        requests += 1;
        return requests <= 4 ? Promise.resolve(true) : gate.promise;
      },
    });
    await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
      changed,
    );

    await vi.waitFor(async () => {
      const pod = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed)).pods[0];
      expect(pod?.state).toBe("reindexing");
      expect(pod?.embeddedCount).toBeGreaterThan(0);
    });
    gate.resolve(true);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(podModel(tmp, capsuleId)).toBe(NEW_MODEL);
  });

  // FU-1218-21.4: a retry showed the failed pods of the earlier run while it still checked the model.
  it("reports a start that still checks its model, without the earlier run's results", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const failing = depsFor(tmp, NEW_MODEL, { failBatch: true });
    const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
    await handleStartEmbeddingMigration(ctx("POST", body), failing);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    const gate = deferred<undefined>();
    const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate.promise });
    const starting = handleStartEmbeddingMigration(ctx("POST", body), changed);
    await vi.waitFor(async () => {
      const polled = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
      expect(polled.starting).toBe(true);
      expect(polled.pods[0]?.state).toBeUndefined();
    });
    gate.resolve(undefined);
    expect((await starting).status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
  });

  // FU-1219-20.3: a deletion that failed ended the start with the record written and no run.
  it("goes on with the change when a chosen pod cannot be deleted, and keeps that pod", async () => {
    const tmp = tempWorkspace();
    const [kept, processed] = await podPair(tmp);
    inStore(tmp, (store) => {
      store._internal.db.exec(
        `CREATE TRIGGER fixture_delete_fails BEFORE DELETE ON capsules WHEN OLD.id = '${kept}' BEGIN SELECT RAISE(ABORT, 'fixture'); END`,
      );
    });
    const changed = depsFor(tmp, NEW_MODEL);
    const sink = capture();

    const started = await handleStartEmbeddingMigration(
      ctx(
        "POST",
        {
          ...(await confirmedTarget(tmp)),
          pods: [
            { capsuleId: kept, choice: "delete" },
            { capsuleId: processed, choice: "reindex" },
          ],
        },
        "corr-migration-delete-failed",
      ),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(started.status).toBe(202);
    expect(podModel(tmp, kept)).toBe(OLD_MODEL);
    expect(podModel(tmp, processed)).toBe(NEW_MODEL);
    expect(started.body).toMatchObject({ notDeleted: [podName(tmp, kept)] });
    const failure = lineFor(sink, "embedding-migration.run-failed");
    expect(failure.correlationId).toBe("corr-migration-delete-failed");
    expect(failure.extra).toHaveProperty("capsuleIdDigest");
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
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
      changed,
    );
    for (let tick = 0; tick < 50; tick += 1) {
      const polled = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
      if (polled.running) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    const cancelled = await handleCancelEmbeddingMigration(
      ctx("POST", { runId: await openRunId(changed) }),
      changed,
    );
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

  it("does not recover indexing jobs when polling search model status", async () => {
    const tmp = tempWorkspace();
    const [id] = await podPair(tmp);
    inStore(tmp, (store) => {
      store._internal.db
        .prepare(
          "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, status, total_documents, processed_documents, failed_documents, skipped_documents, cancellation_requested) VALUES ('poll-job', ?, '[]', 1, 'running', 1, 0, 0, 0, 1)",
        )
        .run(id);
    });

    const deps = depsFor(tmp, NEW_MODEL);
    expect((await handleGetEmbeddingMigration(ctx("GET"), deps)).status).toBe(200);
    inStore(tmp, (store) => {
      const row = store._internal.db
        .prepare("SELECT status FROM indexing_jobs WHERE id = 'poll-job'")
        .get();
      expect(row?.status).toBe("running");
    });
  });

  it.each(["before", "during"])(
    "refuses a reindex choice withdrawn %s the model check before applying any choices",
    async (when) => {
      const tmp = tempWorkspace();
      const [sealed, other] = await podPair(tmp);
      const seal = (): void => {
        inStore(tmp, (store) => {
          updateCapsuleDetails(store, sealed as KnowledgeCapsuleId, {
            modelUsePolicy: sealedLocalPodModelUsePolicy(),
          });
        });
      };
      const body = {
        ...(await confirmedTarget(tmp)),
        pods: [
          { capsuleId: sealed, choice: "reindex" },
          { capsuleId: other, choice: "delete" },
        ],
      };
      if (when === "before") seal();
      const sink = capture();
      const changed = depsFor(tmp, NEW_MODEL);
      const probe = vi.fn(
        (request: OpenAIEmbeddingBatchRequest): Promise<OpenAIEmbeddingBatchOutcome> => {
          if (when === "during") seal();
          return Promise.resolve({
            ok: true,
            value: request.inputs.map(() => vectorFor(request.modelId)),
          });
        },
      );

      const result = await handleStartEmbeddingMigration(ctx("POST", body), {
        ...changed,
        localKnowledgeEmbeddingBatchRequest: probe,
      });

      expect(result.status).toBe(409);
      expect(result.body).toEqual(refusedWith("MIGRATION_CHOICES_INCOMPLETE"));
      expect(probe.mock.calls.length > 0).toBe(when === "during");
      expect(podModel(tmp, other)).toBe(OLD_MODEL);
      expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
        reason: "undecided-pods",
      });
      expect(statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed)).running).toBe(false);
    },
  );

  it("says which pods keep their content on this computer", async () => {
    const tmp = tempWorkspace();
    const [sealed, open] = await podPair(tmp);
    inStore(tmp, (store) => {
      updateCapsuleDetails(store, sealed as KnowledgeCapsuleId, {
        modelUsePolicy: sealedLocalPodModelUsePolicy(),
      });
    });
    const changed = depsFor(tmp, NEW_MODEL);

    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));

    const denied = (id: string): boolean | undefined =>
      status.pods.find((pod) => pod.capsuleId === id)?.externalEmbeddingsDenied;
    expect(denied(sealed)).toBe(true);
    expect(denied(open)).toBeUndefined();
  });

  it.each([{ vectorDimensions: 7 }, { vectorMetric: "dot" as const }])(
    "flags a Pod whose published model differs only by %j",
    async (change) => {
      const tmp = tempWorkspace();
      const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
      const deps = depsFor(tmp, NEW_MODEL);
      const pods = [{ capsuleId, choice: "reindex" }];
      await handleStartEmbeddingMigration(
        ctx("POST", { ...(await confirmedTarget(tmp)), pods }),
        deps,
      );
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
      inStore(tmp, (store) => {
        const id = capsuleId as KnowledgeCapsuleId;
        const identity = getCapsule(store, id)?.embeddingModelIdentity;
        if (identity === undefined) throw new TypeError("expected an indexed pod");
        updateCapsuleEmbeddingModelIdentity(store, id, { ...identity, ...change });
      });
      const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps));
      expect(status.pods[0]?.reindexRequired).toBe(true);
      expect(status.pods[0]?.onTargetModel).toBeUndefined();
    },
  );

  it("cancels a migration and drops its shadow work", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL, { failBatch: true });
    await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] }),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const sink = capture();

    const cancelled = await handleCancelEmbeddingMigration(
      ctx("POST", { runId: await openRunId(changed) }, "corr-migration-cancel"),
      changed,
    );

    expect(cancelled.status).toBe(200);
    expect(statusOf(cancelled).pods[0]?.choice).toBeUndefined();
    expectActivityLogProof(
      "embedding-migration.cancelled.line",
      formatActivityLogProofLine(lineFor(sink, "embedding-migration.cancelled")),
    );
  });

  // Without an identity of the run, a window that still showed an earlier change stopped whatever
  // ran now and dropped its work.
  it("never stops a newer change on a stop meant for an earlier one", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const failing = depsFor(tmp, NEW_MODEL, { failBatch: true });
    const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
    await handleStartEmbeddingMigration(ctx("POST", body), failing);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const earlier = await openRunId(failing);

    const gate = deferred<undefined>();
    const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate.promise });
    const starting = handleStartEmbeddingMigration(ctx("POST", body), changed);
    await vi.waitFor(async () => {
      expect(await openRunId(changed)).not.toBe(earlier);
    });
    const sink = capture();
    const stale = await handleCancelEmbeddingMigration(ctx("POST", { runId: earlier }), changed);
    gate.resolve(undefined);

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: { code: "MIGRATION_RUN_CHANGED" } });
    expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
      reason: "run-changed",
    });
    expect((await starting).status).toBe(202);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(podModel(tmp, capsuleId)).toBe(NEW_MODEL);
  });

  it("reports a stop as refused, never as cancelled, when nothing is open", async () => {
    const tmp = tempWorkspace();
    await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const sink = capture();

    const idle = await handleCancelEmbeddingMigration(
      ctx("POST", { runId: "run-that-ended" }),
      depsFor(tmp, NEW_MODEL),
    );

    expect(idle.status).toBe(409);
    expect(idle.body).toEqual(refusedWith("MIGRATION_RUN_CHANGED"));
    expect(sink.events.map((event) => event.op)).not.toContain("embedding-migration.cancelled");
  });

  it("refuses a stop that names no run", async () => {
    const tmp = tempWorkspace();
    const changed = depsFor(tmp, NEW_MODEL);
    expect((await handleCancelEmbeddingMigration(ctx("POST", {}), changed)).status).toBe(400);
  });

  it("refuses a start confirmed for the same model name behind another endpoint", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const confirmed = await confirmedTarget(tmp);
    const moved = depsFor(tmp, NEW_MODEL);
    const config = configWith(NEW_MODEL);
    const providers = config.providers.map((entry) =>
      entry.modelId === NEW_MODEL ? { ...entry, baseUrl: "https://other.example.test/v1" } : entry,
    );

    const result = await handleStartEmbeddingMigration(
      ctx("POST", { ...confirmed, pods: [{ capsuleId, choice: "delete" }] }),
      { ...moved, config: { ...config, providers } },
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "MIGRATION_TARGET_CHANGED" } });
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
  });

  it("rejects a stale confirmation when a legacy target masks a replacement endpoint", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    recordLostChange(tmp, capsuleId);
    inStore(tmp, (store) => {
      const row = readEmbeddingMigrationTarget(store);
      if (row === undefined) throw new TypeError("expected an unfinished run");
      startEmbeddingMigration(store, { ...row.identity, provider: "openai" }, [
        { capsuleId: capsuleId as KnowledgeCapsuleId, choice: "reindex" },
      ]);
    });
    const confirmed = await confirmedTarget(tmp);
    const moved = depsFor(tmp, NEW_MODEL);
    const config = configWith(NEW_MODEL);
    const providers = config.providers.map((entry) =>
      entry.modelId === NEW_MODEL ? { ...entry, baseUrl: "https://other.example.test/v1" } : entry,
    );

    const result = await handleStartEmbeddingMigration(
      ctx("POST", { ...confirmed, pods: [{ capsuleId, choice: "delete" }] }),
      { ...moved, config: { ...config, providers } },
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "MIGRATION_TARGET_CHANGED" } });
    expect(podModel(tmp, capsuleId)).toBe(OLD_MODEL);
  });

  // A cutover under a running indexing job handed the job rows it no longer owned: what it had
  // extracted was lost, or it stopped with a model error the person could do nothing about.
  it("waits for a pod whose documents are being processed and says so", async () => {
    const tmp = tempWorkspace();
    // The run takes pods in the order of their ids: the pod it would take first is the busy one.
    const [alpha, beta] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL);
    const release = holdPodForIndexing(alpha as KnowledgeCapsuleId);
    try {
      const started = await handleStartEmbeddingMigration(
        ctx("POST", {
          ...(await confirmedTarget(tmp)),
          pods: [alpha, beta].map((capsuleId) => ({ capsuleId, choice: "reindex" })),
        }),
        changed,
      );
      expect(started.status).toBe(202);
      await vi.waitFor(async () => {
        const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
        const pod = (id: string): unknown => status.pods.find((entry) => entry.capsuleId === id);
        expect(status.running).toBe(true);
        expect(pod(beta)).toMatchObject({ state: "ready" });
        expect(pod(alpha)).toMatchObject({ state: "pending", waitingForProcessing: true });
      });
      expect(podModel(tmp, alpha)).toBe(OLD_MODEL);
    } finally {
      release();
    }
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect([podModel(tmp, alpha), podModel(tmp, beta)]).toEqual([NEW_MODEL, NEW_MODEL]);
  });

  // A pod that is processed again after the change has embedded it: the cutover waits for that run, and
  // a pod that already failed in this round is not sent again meanwhile.
  it("waits before the cutover and never sends a failed pod twice for it", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const failing = podName(tmp, second);
    const reached = deferred<undefined>();
    const fail = deferred<undefined>();
    const sent: string[] = [];
    const changed = depsFor(tmp, NEW_MODEL, {
      takesText: async (text) => {
        if (!text.includes(failing)) return true;
        sent.push(text);
        reached.resolve(undefined);
        await fail.promise;
        return false;
      },
    });
    const sink = capture();
    const pods = [first, second].map((capsuleId) => ({ capsuleId, choice: "reindex" }));
    const body = { ...(await confirmedTarget(tmp)), pods };
    await handleStartEmbeddingMigration(ctx("POST", body, "corr-migration-wait"), changed);
    await reached.promise;
    const release = holdPodForIndexing(first as KnowledgeCapsuleId);
    try {
      fail.resolve(undefined);
      await vi.waitFor(() => {
        expect(lineFor(sink, "embedding-migration.waiting")).toBeDefined();
      });
      const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
      expect(status.running).toBe(true);
    } finally {
      release();
    }
    const sentBefore = sent.length;
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(sent).toHaveLength(sentBefore);
    const waiting = lineFor(sink, "embedding-migration.waiting");
    expect(waiting.correlationId).toBe("corr-migration-wait");
    expect(
      expectActivityLogProof(
        "embedding-migration.waiting.line",
        formatActivityLogProofLine(waiting),
      ),
    ).toMatchObject({ capsuleIdDigest: capsuleLogDigest(first as KnowledgeCapsuleId) });
  });

  it("drops what a failed run left when its repeat is stopped during the model check", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
    await handleStartEmbeddingMigration(
      ctx("POST", body),
      depsFor(tmp, NEW_MODEL, { failBatch: true }),
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    const gate = deferred<undefined>();
    const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate.promise });
    const failed = await openRunId(changed);
    const starting = handleStartEmbeddingMigration(ctx("POST", body), changed);
    await vi.waitFor(async () => {
      expect(await openRunId(changed)).not.toBe(failed);
    });

    const runId = await openRunId(changed);
    const stopped = await handleCancelEmbeddingMigration(ctx("POST", { runId }), changed);
    gate.resolve(undefined);
    expect(stopped.status).toBe(200);
    expect((await starting).status).toBe(409);

    const after = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(after.run).toBeUndefined();
    expect(after.pods[0]?.choice).toBeUndefined();
    expect(inStore(tmp, readEmbeddingMigrationTarget)).toBeUndefined();
  });

  // Without a recorded change, prepared vectors belong to a pod that is being moved on its own.
  it("leaves another pod's prepared vectors alone when a first start is stopped", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const shadowRows = (): unknown =>
      inStore(tmp, (store) =>
        store._internal.db.prepare("SELECT COUNT(*) AS n FROM vectors_shadow").get(),
      );
    inStore(tmp, (store) => {
      const columns = (table: string): readonly string[] =>
        store._internal.db
          .prepare(`SELECT name FROM pragma_table_info('${table}')`)
          .all()
          .map((row) => (row as { readonly name: string }).name);
      const shared = columns("vectors_shadow").filter((name) => columns("vectors").includes(name));
      store._internal.db.exec(
        `INSERT INTO vectors_shadow (${shared.join()}) SELECT ${shared.join()} FROM vectors`,
      );
    });
    const before = shadowRows();
    expect(before).not.toEqual({ n: 0 });
    const gate = deferred<undefined>();
    const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate.promise });
    const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
    const starting = handleStartEmbeddingMigration(ctx("POST", body), changed);
    const runId = await vi.waitFor(async () => {
      const id = await openRunId(changed);
      expect(id).toBeDefined();
      return id;
    });
    const stopped = await handleCancelEmbeddingMigration(ctx("POST", { runId }), changed);
    gate.resolve(undefined);

    expect(stopped.status).toBe(200);
    expect((await starting).status).toBe(409);
    expect(shadowRows()).toEqual(before);
  });

  it("lists a pod of a moved endpoint as incompatible, and a set that contains it", async () => {
    const tmp = tempWorkspace();
    const deps = depsFor(tmp, OLD_MODEL);
    const capsuleId = await indexedPod(deps, tmp, "alpha");
    inStore(tmp, (store) =>
      createCapsuleSet(store, {
        id: "set-alpha" as CapsuleSetId,
        displayName: "Set",
        tags: [],
        capsuleIds: [capsuleId as KnowledgeCapsuleId],
      }),
    );
    expect(await listedReason(deps)).toEqual({ pod: undefined, set: undefined });

    const config = configWith(OLD_MODEL);
    const providers = config.providers.map((entry) => ({
      ...entry,
      baseUrl: "https://other.example.test/v1",
    }));
    const moved = { ...deps, config: { ...config, providers } };
    expect(await listedReason(moved)).toEqual({
      pod: "provider-mismatch",
      set: "provider-mismatch",
    });
    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), moved));
    expect(status).toMatchObject({ activeConfigured: false, needed: true });
  });

  it("keeps the active model when stopped after one pod is prepared before cutover and resends both Pods on restart", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL);
    const release = holdPodForIndexing(second as KnowledgeCapsuleId);
    try {
      const started = await startBoth(tmp, [first, second], changed);
      expect(started.status).toBe(202);
      await vi.waitFor(() => {
        expect(recordedPod(tmp, first)).toMatchObject({ state: "ready" });
      });
      const runId = await openRunId(changed);
      const stopped = await handleCancelEmbeddingMigration(ctx("POST", { runId }), changed);
      expect(stopped.status).toBe(200);
      expect(inStore(tmp, readEmbeddingMigrationTarget)).toBeUndefined();
      expect(podModel(tmp, first)).toBe(OLD_MODEL);
      expect(podModel(tmp, second)).toBe(OLD_MODEL);
    } finally {
      release();
    }

    const sent: string[] = [];
    const restarted = depsFor(tmp, NEW_MODEL, {
      takesText: (text) => {
        sent.push(text);
        return Promise.resolve(true);
      },
    });
    const retry = await startBoth(tmp, [first, second], restarted);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    expect(retry.status).toBe(202);
    expect(sent).toHaveLength(2);
    for (const id of [first, second]) {
      expect(sent.some((text) => text.includes(podName(tmp, id)))).toBe(true);
      expect(podModel(tmp, id)).toBe(NEW_MODEL);
    }
  });

  it("reports cutover readiness only after every Pod has a choice", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL);
    recordLostChange(tmp, first);
    inStore(tmp, (store) => {
      const record = readEmbeddingMigrationTarget(store);
      if (record === undefined) throw new TypeError("expected an unfinished run");
      startEmbeddingMigration(
        store,
        record.identity,
        [{ capsuleId: first as KnowledgeCapsuleId, choice: "leave" }],
        "ready-one",
        "corr-ready",
      );
    });
    expect(statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed)).canCutOver).toBe(false);
    inStore(tmp, (store) => {
      const current = readEmbeddingMigrationTarget(store);
      if (current === undefined) throw new TypeError("expected an unfinished run");
      startEmbeddingMigration(
        store,
        current.identity,
        [{ capsuleId: second as KnowledgeCapsuleId, choice: "leave" }],
        "ready-both",
        "corr-ready",
      );
    });
    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(status.canCutOver).toBe(true);
    expect(status.totals).toMatchObject({ podCount: 2, chunkCount: 0 });
  });

  it("reports the recorded target, start and progress while another Pod is busy", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL);
    const release = holdPodForIndexing(second as KnowledgeCapsuleId);
    try {
      await startBoth(tmp, [first, second], changed);
      await vi.waitFor(() => {
        expect(recordedPod(tmp, first)).toMatchObject({ state: "ready" });
      });
      const current = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
      const target = inStore(tmp, readEmbeddingMigrationTarget);
      expect(current.run).toMatchObject({
        startedAt: target?.startedAt,
        state: "running",
        target: {
          modelId: NEW_MODEL,
          provider: "openai-compatible",
          vectorDimensions: DIMENSIONS[NEW_MODEL],
          vectorMetric: "cosine",
        },
      });
      expect(current.totals).toMatchObject({
        podCount: 2,
        readyPodCount: 1,
        failedPodCount: 0,
        chunkCount: 2,
        embeddedCount: 1,
      });
      expect(current.canCutOver).toBe(false);
      expect(JSON.stringify(current)).not.toContain("gateway.example.test");
      replaceStoredPassage(tmp, first, "A new version after the first shadow index was ready.");
      const changedAgain = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
      expect(changedAgain.totals?.embeddedCount).toBe(0);
      expect(changedAgain.canCutOver).toBe(false);
    } finally {
      release();
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    }
    const done = statusOf(await handleGetEmbeddingMigration(ctx("GET"), changed));
    expect(done.run).toBeUndefined();
    expect(done.canCutOver).toBe(false);
    expect(done.active).toMatchObject({
      provider: "openai-compatible",
      vectorDimensions: DIMENSIONS[NEW_MODEL],
      vectorMetric: "cosine",
    });
  });

  it("stops a change that waits for a pod being processed", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const changed = depsFor(tmp, NEW_MODEL);
    const release = holdPodForIndexing(capsuleId as KnowledgeCapsuleId);
    try {
      const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
      const sink = capture();
      await handleStartEmbeddingMigration(ctx("POST", body, "corr-migration-waits"), changed);
      const runId = await openRunId(changed);
      const stopped = await handleCancelEmbeddingMigration(
        ctx("POST", { runId }, "corr-migration-stop"),
        changed,
      );
      // FU-1219-31.9: the stop is linked to the start it ends.
      expect(lineFor(sink, "embedding-migration.cancelled")).toMatchObject({
        correlationId: "corr-migration-stop",
        parentCorrelationId: "corr-migration-waits",
      });
      expect(stopped.status).toBe(200);
      expect(statusOf(stopped)).toMatchObject({ running: false, needed: true });
      expect(statusOf(stopped).run).toBeUndefined();
    } finally {
      release();
    }
  });

  // An active model recorded before endpoints were part of the record names only the model.
  it("asks for no change when an old record names the configured model without its endpoint", async () => {
    const tmp = tempWorkspace();
    const deps = depsFor(tmp, OLD_MODEL);
    await indexedPod(deps, tmp, "alpha");
    inStore(tmp, (store) => {
      store._internal.db
        .prepare(
          "UPDATE schema_meta SET value = json_set(value, '$.provider', 'openai') WHERE key = ?",
        )
        .run("central_embedding:active");
    });

    const status = statusOf(await handleGetEmbeddingMigration(ctx("GET"), deps));
    expect(status).toMatchObject({ needed: false, activeConfigured: true });
    expect(status.pods[0]?.reindexRequired).toBeUndefined();
  });

  // FU-1218-35.4: no reader may turn one unreadable record into a permanent refusal of every route.
  const breakRecord = (tmp: string, key: string, value: string): void => {
    inStore(tmp, (store) => {
      store._internal.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)")
        .run(key, value);
    });
  };

  it.each(["{not json", "null", '{"provider":"openai"}', '{"modelId":"","provider":""}'])(
    "answers the status and still offers the change when the active record is %s",
    async (value) => {
      const tmp = tempWorkspace();
      const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
      breakRecord(tmp, "central_embedding:active", value);

      const result = await handleGetEmbeddingMigration(ctx("GET"), depsFor(tmp, NEW_MODEL));

      expect(result.status).toBe(200);
      const status = statusOf(result);
      expect(status).toMatchObject({
        active: { modelId: OLD_MODEL },
        activeConfigured: true,
        needed: true,
        running: false,
      });
      expect(status.pods).toMatchObject([{ capsuleId, chunkCount: 1 }]);
    },
  );

  it.each(["{not json", "null", '{"identity":{"modelId":"m","provider":"p"},"startedAt":1}'])(
    "offers the change again, and completes it, when the target record is %s",
    async (value) => {
      const tmp = tempWorkspace();
      const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
      recordLostChange(tmp, capsuleId);
      breakRecord(tmp, "central_embedding:target", value);
      const changed = depsFor(tmp, NEW_MODEL);

      const result = await handleGetEmbeddingMigration(ctx("GET"), changed);

      expect(result.status).toBe(200);
      expect(statusOf(result)).toMatchObject({ active: { modelId: OLD_MODEL }, needed: true });
      expect(statusOf(result).run).toBeUndefined();
      expect(statusOf(result).pods[0]?.state).toBeUndefined();
      const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
      expect((await handleStartEmbeddingMigration(ctx("POST", body), changed)).status).toBe(202);
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
      expect(podModel(tmp, capsuleId)).toBe(NEW_MODEL);
    },
  );

  it("tells which pods already use the model the change moves to", async () => {
    const tmp = tempWorkspace();
    const oldDeps = depsFor(tmp, OLD_MODEL);
    const ahead = await indexedPod(oldDeps, tmp, "alpha");
    const behind = await indexedPod(oldDeps, tmp, "beta");
    inStore(tmp, (store) => {
      const identity = getCapsule(store, ahead as KnowledgeCapsuleId)?.embeddingModelIdentity;
      if (identity === undefined) throw new TypeError("expected the pod");
      updateCapsuleEmbeddingModelIdentity(store, ahead as KnowledgeCapsuleId, {
        ...identity,
        modelId: NEW_MODEL,
      });
    });

    const { pods } = statusOf(
      await handleGetEmbeddingMigration(ctx("GET"), depsFor(tmp, NEW_MODEL)),
    );
    expect(pods.find((pod) => pod.capsuleId === ahead)?.onTargetModel).toBe(true);
    expect(pods.find((pod) => pod.capsuleId === behind)?.onTargetModel).toBeUndefined();
  });

  // Check the stored outcome of the run independently of the status projection.
  const recordedPod = (tmp: string, capsuleId: string): unknown =>
    inStore(tmp, listEmbeddingMigrationPods).find((pod) => pod.capsuleId === capsuleId);

  async function startBoth(
    tmp: string,
    pods: readonly string[],
    deps: UiHandlerDeps,
  ): Promise<RouteResult> {
    const body = {
      ...(await confirmedTarget(tmp)),
      pods: pods.map((capsuleId) => ({ capsuleId, choice: "reindex" })),
    };
    return handleStartEmbeddingMigration(ctx("POST", body), deps);
  }

  it("settles the pods a thrown run never reached, with an error of its own", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);

    await startBoth(tmp, [first, second], depsFor(tmp, NEW_MODEL, { failBatch: true }));
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(recordedPod(tmp, second)).toMatchObject({ state: "failed", errorCode: "unexpected" });
  });

  it("reports a failing settle write after a thrown run", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    inStore(tmp, (store) => {
      store._internal.db.exec(
        `CREATE TRIGGER fixture_settle_fails BEFORE UPDATE ON embedding_migration_pods WHEN NEW.capsule_id = '${second}' AND NEW.error_code = 'unexpected' BEGIN SELECT RAISE(ABORT, 'fixture'); END`,
      );
    });
    const sink = capture();

    await startBoth(tmp, [first, second], depsFor(tmp, NEW_MODEL, { failBatch: true }));
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(
      sink.events.filter((event) => event.op === "embedding-migration.run-failed"),
    ).toHaveLength(2);
  });

  it("answers an accepted start as running, no longer as starting", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");

    const started = await startBoth(tmp, [capsuleId], depsFor(tmp, NEW_MODEL));
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(started.status).toBe(202);
    expect(statusOf(started).running).toBe(true);
    expect(statusOf(started).starting).toBeUndefined();
  });

  it("settles the ready pods with an error of its own when the cutover is refused", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL, {
      takesText: () => {
        // The kept pod loses its choice during the run: the cutover refuses an undecided pod.
        inStore(tmp, (store) => {
          store._internal.db
            .prepare("DELETE FROM embedding_migration_pods WHERE capsule_id = :c")
            .run({ c: second });
        });
        return Promise.resolve(true);
      },
    });
    const sink = capture();

    await handleStartEmbeddingMigration(
      ctx("POST", {
        ...(await confirmedTarget(tmp)),
        pods: [
          { capsuleId: first, choice: "reindex" },
          { capsuleId: second, choice: "leave" },
        ],
      }),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
      reason: "undecided-pods",
    });
    expect(recordedPod(tmp, first)).toMatchObject({ state: "failed", errorCode: "unexpected" });
  });

  it("links a cancel during the model check to the start it stops", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    const gate = deferred<undefined>();
    const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate.promise });
    const body = { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "reindex" }] };
    const sink = capture();
    const starting = handleStartEmbeddingMigration(
      ctx("POST", body, "corr-migration-checking"),
      changed,
    );
    const runId = await vi.waitFor(() => openRunId(changed));

    await handleCancelEmbeddingMigration(
      ctx("POST", { runId }, "corr-migration-stop-checking"),
      changed,
    );
    gate.resolve(undefined);
    await starting;

    expect(lineFor(sink, "embedding-migration.cancelled")).toMatchObject({
      correlationId: "corr-migration-stop-checking",
      parentCorrelationId: "corr-migration-checking",
    });
  });

  it("goes on without a pod that is gone although its audit line failed", async () => {
    const tmp = tempWorkspace();
    const [gone, processed] = await podPair(tmp);
    inStore(tmp, (store) => {
      store._internal.db.exec(
        "CREATE TRIGGER fixture_audit_fails BEFORE INSERT ON capsule_audit_events WHEN NEW.kind = 'capsule-deleted' BEGIN SELECT RAISE(ABORT, 'fixture'); END",
      );
    });
    const sink = capture();
    const started = await handleStartEmbeddingMigration(
      ctx("POST", {
        ...(await confirmedTarget(tmp)),
        pods: [
          { capsuleId: gone, choice: "delete" },
          { capsuleId: processed, choice: "reindex" },
        ],
      }),
      depsFor(tmp, NEW_MODEL),
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(started.status).toBe(202);
    expect(started.body).not.toHaveProperty("notDeleted");
    // The audit line did fail: the start met the case and named it.
    expect(lineFor(sink, "embedding-migration.run-failed").extra).toHaveProperty("capsuleIdDigest");
    expect(podModel(tmp, gone)).toBeUndefined();
    expect(podModel(tmp, processed)).toBe(NEW_MODEL);
  });

  it("raises no diagnostic for a pod that could not be deleted", async () => {
    const tmp = tempWorkspace();
    const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
    inStore(tmp, (store) => {
      store._internal.db.exec(
        "CREATE TRIGGER fixture_delete_fails BEFORE DELETE ON capsules BEGIN SELECT RAISE(ABORT, 'fixture'); END",
      );
    });
    const record = vi.fn();
    const changed: UiHandlerDeps = { ...depsFor(tmp, NEW_MODEL), diagnostics: { record } };

    const started = await handleStartEmbeddingMigration(
      ctx("POST", { ...(await confirmedTarget(tmp)), pods: [{ capsuleId, choice: "delete" }] }),
      changed,
    );
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(started.body).toMatchObject({ notDeleted: ["alpha"] });
    expect(record).not.toHaveBeenCalled();
  });

  it("reports the error of an overtaken run and leaves the other change's pods alone", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const changed = depsFor(tmp, NEW_MODEL, {
      takesText: () => {
        inStore(tmp, (store) => {
          store._internal.db.exec(
            "UPDATE schema_meta SET value = json_set(value, '$.runId', 'run-other') " +
              "WHERE json_extract(value, '$.runId') IS NOT NULL",
          );
        });
        return Promise.reject(new TypeError("fixture"));
      },
    });
    const sink = capture();

    await startBoth(tmp, [first, second], changed);
    await awaitEmbeddingMigrationRun(dbPathOf(tmp));

    expect(sink.events.map((event) => event.op)).toContain("embedding-migration.run-failed");
    expect(recordedPod(tmp, second)).toMatchObject({ state: "pending" });
    expect(recordedPod(tmp, second)).not.toHaveProperty("errorCode", "unexpected");
  });

  // The embedding step refuses another run's pod by itself; what only the loop can prevent is the
  // wait for a pod that is no longer this run's.
  it("takes no further pod once another run replaced its change", async () => {
    const tmp = tempWorkspace();
    const [first, second] = await podPair(tmp);
    const secondName = podName(tmp, second);
    const sent: string[] = [];
    let release = (): void => undefined;
    const changed = depsFor(tmp, NEW_MODEL, {
      takesText: (text) => {
        sent.push(text);
        release = holdPodForIndexing(second as KnowledgeCapsuleId);
        inStore(tmp, (store) => {
          store._internal.db.exec(
            "UPDATE schema_meta SET value = json_set(value, '$.runId', 'run-other') " +
              "WHERE json_extract(value, '$.runId') IS NOT NULL",
          );
        });
        return Promise.resolve(true);
      },
    });
    const sink = capture();

    await startBoth(tmp, [first, second], changed);
    try {
      await vi.waitFor(() => {
        expect(lineFor(sink, "embedding-migration.refused").extra).toMatchObject({
          reason: "run-changed",
        });
      });
    } finally {
      release();
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    }

    expect(sent.join("\n")).not.toContain(`${secondName} termination`);
    expect(sink.events.map((event) => event.op)).not.toContain("embedding-migration.waiting");
  });

  // FU-1219-31.9: only a stop of a live start or run named the start. Once the run had ended, or
  // Keiko had restarted, the start was gone from memory and the last line of the change stood alone.
  describe("links the last line of a change to its start when no run is left", () => {
    interface Choice {
      readonly capsuleId: string;
      readonly choice: "reindex" | "delete";
    }
    const reindex = (capsuleId: string): Choice => ({ capsuleId, choice: "reindex" });

    /** Starts a change through the route and lets its run fail: its record stays open without a run. */
    async function failedChange(
      tmp: string,
      pods: readonly Choice[],
      correlationId?: string,
    ): Promise<void> {
      const deps = depsFor(tmp, NEW_MODEL, { failBatch: true });
      const body = { ...(await confirmedTarget(tmp)), pods };
      const started = await handleStartEmbeddingMigration(ctx("POST", body, correlationId), deps);
      expect(started.status).toBe(202);
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
    }

    /** As `failedChange`, but the second pod is never settled, as after a crash of Keiko. */
    async function lostChange(tmp: string, correlationId: string): Promise<readonly string[]> {
      const [first, second] = await podPair(tmp);
      inStore(tmp, (store) => {
        store._internal.db.exec(
          `CREATE TRIGGER fixture_crash BEFORE UPDATE ON embedding_migration_pods WHEN NEW.capsule_id = '${second}' AND NEW.error_code = 'unexpected' BEGIN SELECT RAISE(ABORT, 'fixture'); END`,
        );
      });
      await failedChange(tmp, [reindex(first), reindex(second)], correlationId);
      return [first, second];
    }

    const linesFor = (sink: BufferedServerLogSink, op: string): readonly ServerLogEvent[] =>
      sink.events.filter((event) => event.op === op);

    async function stop(tmp: string, correlationId: string): Promise<RouteResult> {
      const deps = depsFor(tmp, NEW_MODEL);
      const runId = await openRunId(deps);
      return handleCancelEmbeddingMigration(ctx("POST", { runId }, correlationId), deps);
    }

    it("for a stop after the run failed, also in the timeline of the start", async () => {
      const tmp = tempWorkspace();
      const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
      const sink = capture();
      await failedChange(tmp, [reindex(capsuleId)], "corr-start-failed");

      expect((await stop(tmp, "corr-stop-failed")).status).toBe(200);

      expect(lineFor(sink, "embedding-migration.cancelled")).toMatchObject({
        correlationId: "corr-stop-failed",
        parentCorrelationId: "corr-start-failed",
      });
      const persisted = sink.events.map((event) => formatActivityLogProofLine(event)).join("\n");
      const timeline = analyzeLogText(persisted).timelines.find(
        (entry) => entry.correlationId === "corr-start-failed",
      );
      expect(timeline?.lines.map((line) => line.op)).toContain("embedding-migration.cancelled");
    });

    it("for startup recovery after a read leaves a lost run alone", async () => {
      const tmp = tempWorkspace();
      await lostChange(tmp, "corr-start-lost");
      const sink = capture();

      await handleGetEmbeddingMigration(
        ctx("GET", {}, "corr-status-lost"),
        depsFor(tmp, NEW_MODEL),
      );

      expect(linesFor(sink, "embedding-migration.pod-settled")).toEqual([]);
      // The confirmed model is no longer configured. Startup must settle with the original parent.
      recoverEmbeddingMigrationAtStartup(depsFor(tmp, OLD_MODEL), "corr-boot-lost");
      expect(linesFor(sink, "embedding-migration.pod-settled")).toEqual([
        expect.objectContaining({
          correlationId: "corr-boot-lost",
          parentCorrelationId: "corr-start-lost",
        }),
      ]);
    });

    it("for startup recovery followed by a new start with its own timeline", async () => {
      const tmp = tempWorkspace();
      const pods = await lostChange(tmp, "corr-start-lost");
      const elsewhere = await confirmedTarget(tempWorkspace());
      const sink = capture();

      // The confirmed model is no longer configured. Startup must settle with the original parent.
      recoverEmbeddingMigrationAtStartup(depsFor(tmp, OLD_MODEL), "corr-boot-again");
      await handleStartEmbeddingMigration(
        ctx("POST", { ...elsewhere, pods: pods.map(reindex) }, "corr-start-again"),
        depsFor(tmp, NEW_MODEL),
      );
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));

      const [settled, ...own] = linesFor(sink, "embedding-migration.pod-settled");
      expect(settled).toMatchObject({
        correlationId: "corr-boot-again",
        parentCorrelationId: "corr-start-lost",
      });
      expect(own).toHaveLength(2);
      for (const line of [...own, lineFor(sink, "embedding-migration.cut-over")]) {
        expect(line.correlationId).toBe("corr-start-again");
        expect(line.parentCorrelationId).toBeUndefined();
      }
    });

    it("for the cutover that completes a change without a pod, and for its refusal", async () => {
      const tmp = tempWorkspace();
      const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
      await failedChange(tmp, [reindex(capsuleId)], "corr-start-empty");
      inStore(tmp, (store) => {
        deleteCapsule(store, capsuleId as KnowledgeCapsuleId);
        // The record of a pod that no longer exists keeps the cutover from completing the change.
        store._internal.db.exec("PRAGMA foreign_keys = OFF");
        store._internal.db.exec(
          "INSERT INTO embedding_migration_pods (capsule_id, choice, state, chunk_count, embedded_count, updated_at) VALUES ('fixture-gone', 'reindex', 'pending', 1, 0, 0)",
        );
      });
      const sink = capture();
      const recover = (): void => {
        recoverEmbeddingMigrationAtStartup(depsFor(tmp, NEW_MODEL), "corr-boot-empty");
      };
      const linked = {
        correlationId: "corr-boot-empty",
        parentCorrelationId: "corr-start-empty",
      };

      recover();
      expect(lineFor(sink, "embedding-migration.refused")).toMatchObject(linked);
      inStore(tmp, (store) => {
        store._internal.db.exec("DELETE FROM embedding_migration_pods");
      });
      recover();
      expect(lineFor(sink, "embedding-migration.cut-over")).toMatchObject(linked);
    });

    it("for a change that kept a pod it could not delete", async () => {
      const tmp = tempWorkspace();
      const [kept, processed] = await podPair(tmp);
      inStore(tmp, (store) => {
        store._internal.db.exec(
          `CREATE TRIGGER fixture_delete_fails BEFORE DELETE ON capsules WHEN OLD.id = '${kept}' BEGIN SELECT RAISE(ABORT, 'fixture'); END`,
        );
      });
      const pods: readonly Choice[] = [{ capsuleId: kept, choice: "delete" }, reindex(processed)];
      await failedChange(tmp, pods, "corr-start-kept");
      const sink = capture();

      await stop(tmp, "corr-stop-kept");

      expect(lineFor(sink, "embedding-migration.cancelled")).toMatchObject({
        parentCorrelationId: "corr-start-kept",
      });
    });

    it("for both starts when a repeat is stopped during its model check", async () => {
      const tmp = tempWorkspace();
      const [first, second] = await podPair(tmp);
      const secondName = podName(tmp, second);
      // The first pod is embedded before the run fails, so the open change holds a prepared vector.
      const failing = depsFor(tmp, NEW_MODEL, {
        takesText: (text) =>
          text.includes(secondName)
            ? Promise.reject(new TypeError("fixture"))
            : Promise.resolve(true),
      });
      const body = { ...(await confirmedTarget(tmp)), pods: [reindex(first), reindex(second)] };
      await handleStartEmbeddingMigration(ctx("POST", body, "corr-start-first"), failing);
      await awaitEmbeddingMigrationRun(dbPathOf(tmp));
      const earlier = await openRunId(failing);
      const gate = deferred<undefined>();
      const changed = depsFor(tmp, NEW_MODEL, { newModelGate: gate.promise });
      const repeat = handleStartEmbeddingMigration(ctx("POST", body, "corr-start-repeat"), changed);
      await vi.waitFor(async () => {
        expect(await openRunId(changed)).not.toBe(earlier);
      });
      const sink = capture();

      expect((await stop(tmp, "corr-stop-repeat")).status).toBe(200);
      gate.resolve(undefined);
      expect((await repeat).status).toBe(409);

      expect(
        linesFor(sink, "embedding-migration.cancelled").map((line) => [
          line.correlationId,
          line.parentCorrelationId,
          line.extra?.droppedShadowRowCount,
        ]),
      ).toEqual([
        ["corr-stop-repeat", "corr-start-first", 1],
        ["corr-stop-repeat", "corr-start-repeat", 0],
      ]);
    });

    it.each([
      ["had no correlation", undefined, "value"],
      ["is the stopping request itself", "corr-stop-unlinked", "value"],
      [
        "is missing in an older record",
        "corr-start-old",
        "json_remove(value, '$.startCorrelationId')",
      ],
      [
        "is damaged in the record",
        "corr-start-number",
        "json_set(value, '$.startCorrelationId', 7)",
      ],
      [
        "is no valid id in the record",
        "corr-start-text",
        "json_set(value, '$.startCorrelationId', 'no id')",
      ],
    ])("but writes no link when the start %s", async (_case, start, recorded) => {
      const tmp = tempWorkspace();
      const capsuleId = await indexedPod(depsFor(tmp, OLD_MODEL), tmp, "alpha");
      await failedChange(tmp, [reindex(capsuleId)], start);
      inStore(tmp, (store) => {
        store._internal.db.exec(
          `UPDATE schema_meta SET value = ${recorded} WHERE key = 'central_embedding:target'`,
        );
      });
      const sink = capture();

      expect((await stop(tmp, "corr-stop-unlinked")).status).toBe(200);

      const line = lineFor(sink, "embedding-migration.cancelled");
      expect(line.correlationId).toBe("corr-stop-unlinked");
      expect(line.parentCorrelationId).toBeUndefined();
    });
  });
});
