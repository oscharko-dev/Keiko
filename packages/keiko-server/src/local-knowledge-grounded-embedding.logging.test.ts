import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readSourceDeliveries } from "./chat-source-delivery.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContentRedactionPolicy } from "@oscharko-dev/keiko-contracts";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { updateCapsuleState, type KnowledgeStore } from "@oscharko-dev/keiko-local-knowledge";
import {
  deterministicVector,
  seedCapsuleWithVectors,
} from "@oscharko-dev/keiko-local-knowledge/testing";
import {
  createDefaultChatCapability,
  createDefaultEmbeddingCapability,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
  verifyEmbeddingCapability,
  type GatewayConfig,
  type RerankerConfig,
} from "@oscharko-dev/keiko-model-gateway";
import {
  buildRedactor,
  buildUiHandlerDeps,
  type UiHandlerDeps,
  type RuntimeGatewayConfig,
} from "./deps.js";
import { installKnowledgeChatCatalogRuntime } from "./knowledge-chat-catalog.js";
import { createEmbeddingAdapter } from "./local-knowledge-grounded-qa.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import { handleGroundedAsk } from "./grounded-qa.js";
import { mockRequest, mockResponse } from "./_support.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";

import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";

const MODEL = "pod-embedding-log-chat";
const EMBEDDING_MODEL = "text-embedding-3-small";
const QUESTION = "alpha validation policy";
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  resetServerLogger();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const DELIVERY_KEY = "status-delivery-0000001";

function model(): ModelPort {
  return {
    call: (request) =>
      Promise.resolve({
        modelId: MODEL,
        content: request.messages[0]?.content.startsWith("Rewrite broad retrieval questions")
          ? '{"queries":[]}'
          : "The alpha validation policy is documented. [1]",
        toolCalls: [],
        structuredOutput: null,
        finishReason: "stop",
        usage: {
          requestId: "pod-embedding-proof",
          promptTokens: 1,
          completionTokens: 1,
          latencyMs: 1,
          costClass: "medium",
        },
      }),
  };
}

function fixtureConfig(): GatewayConfig {
  const providers = [MODEL, EMBEDDING_MODEL].map((modelId) => ({
    modelId,
    baseUrl: "https://pod-embedding.example.invalid/v1",
    apiKey: "fixture-secret",
    timeoutMs: 1000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  }));
  const provider = providers[0];
  if (provider === undefined) throw new TypeError("Missing chat provider fixture");
  return parseGatewayConfig({
    providers,
    capabilities: [
      {
        ...createDefaultChatCapability(MODEL),
        contextWindow: 32768,
        maxOutputTokens: 1024,
        toolCalling: true,
        toolCallingVerification: {
          status: "verified",
          checkedAt: new Date().toISOString(),
          probe: "gateway-tool-calling-v1",
          configurationFingerprint: toolCallingConfigurationFingerprint(provider),
        },
      },
      createDefaultEmbeddingCapability(EMBEDDING_MODEL),
    ],
    groundedAnswers: { ownAssessment: "disabled" },
  });
}

// Use the existing observation-owned runtime fixture shape without launching unrelated startup work.
function readyGateway(config: GatewayConfig): RuntimeGatewayConfig {
  let current = config;
  let generation = 0;
  const observations = new Map<string, ReturnType<RuntimeGatewayConfig["verifiedCapability"]>>();
  const holder: RuntimeGatewayConfig = {
    storagePath: "synthetic-gateway.json",
    current: () => current,
    present: () => true,
    set(next): void {
      if (next === undefined) throw new TypeError("Fixture config must stay configured");
      current = next;
      generation += 1;
      observations.clear();
    },
    generation: () => generation,
    verification: () => UNVERIFIED_GATEWAY,
    recordVerification: () => undefined,
    verifiedCapability: (modelId) => observations.get(modelId),
    recordVerifiedCapability(modelId, fields, checkedAt, observedGeneration): void {
      if (observedGeneration !== undefined && observedGeneration !== generation) return;
      observations.set(modelId, {
        modelId,
        generation,
        checkedAt,
        fields: { ...fields },
      });
    },
    clearVerifiedCapability(modelId, observedGeneration): boolean {
      if (observedGeneration !== undefined && observedGeneration !== generation) return false;
      return observations.delete(modelId);
    },
  };
  holder.recordVerifiedCapability(MODEL, { conversationReady: true }, new Date().toISOString());
  return holder;
}

interface GroundedFixtureOptions {
  readonly config?: GatewayConfig;
  readonly contentRedaction?: ContentRedactionPolicy;
  readonly podText?: string;
  readonly distinctPods?: boolean;
}

async function fixture(
  hybrid = false,
  options: GroundedFixtureOptions = {},
): Promise<{
  readonly deps: UiHandlerDeps;
  readonly chatIds: readonly [string, string];
}> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-pod-embedding-log-")));
  const root = join(directory, "repository");
  mkdirSync(root);
  writeFileSync(join(root, "validation.ts"), "export const alphaValidationPolicy = true;\n");
  vi.stubEnv("KEIKO_STATE_DIR", join(directory, "state"));
  const config = options.config ?? fixtureConfig();
  const store = createInMemoryUiStore();
  store.createProject(root, "Embedding logging");
  const chats = [store.createChat(root, "Alpha", MODEL), store.createChat(root, "Beta", MODEL)];
  const base = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(directory, "evidence"),
    uiDbPath: join(directory, "state/runtime-ui.db"),
    env: { KEIKO_STATE_DIR: join(directory, "state") },
  });
  const deps = installKnowledgeChatCatalogRuntime(
    Object.assign(base, {
      config,
      gatewayConfig: readyGateway(config),
      configPresent: true,
      env: {},
      store,
      uiDbPath: join(directory, "state/ui.db"),
      redactor: buildRedactor({}, config),
      contentRedaction: options.contentRedaction ?? "redact",
      registry: createRunRegistry(),
      evidenceStore: createInMemoryEvidenceStore(),
      modelPortFactory: model,
    }),
    {
      primary: createBufferedServerLogSink(),
      diagnostics: { record: () => undefined },
    },
  );
  cleanups.push(async () => {
    await deps.dispose?.();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await connectPods(
    deps,
    chats.map((chat) => chat.id),
    hybrid ? root : undefined,
    options,
  );
  const first = chats[0];
  const second = chats[1];
  if (first === undefined || second === undefined) throw new TypeError("Missing fixture chats");
  return { deps, chatIds: [first.id, second.id] };
}

async function connectPods(
  deps: UiHandlerDeps,
  chatIds: readonly string[],
  folderRoot: string | undefined,
  options: GroundedFixtureOptions,
): Promise<void> {
  const handle = openKnowledgeStoreForDeps(deps);
  const { store } = handle;
  try {
    const pod = await seedFixturePod(
      store,
      "alpha",
      options.podText ??
        (options.distinctPods === true ? undefined : "The alpha validation policy is documented."),
    );
    for (const [index, chatId] of chatIds.entries()) {
      const connected =
        options.distinctPods === true && index > 0
          ? await seedFixturePod(store, "beta", options.podText)
          : pod;
      deps.store.updateChat(chatId, {
        localKnowledgeScopes: [
          { kind: "capsule", capsuleId: connected.capsuleId, connectedAtMs: 1 },
        ],
        ...(folderRoot === undefined
          ? {}
          : {
              connectedScopes: [
                {
                  kind: "workspace-root",
                  root: folderRoot,
                  relativePaths: [],
                  connectedAtMs: 1,
                },
              ],
            }),
      });
    }
  } finally {
    handle.close();
  }
}

async function seedFixturePod(
  store: KnowledgeStore,
  label: string,
  text = `The alpha validation policy is documented. Pod fixture: ${label}.`,
): ReturnType<typeof seedCapsuleWithVectors> {
  const pod = await seedCapsuleWithVectors(store, {
    capsuleId: `cap-${label}`,
    sourceId: `src-${label}`,
    documentId: `doc-${label}`,
    text,
    chunkingOptions: { maxTokens: 128, minTokens: 0, overlapTokens: 0 },
  });
  updateCapsuleState(store, pod.capsuleId, "ready");
  return pod;
}

function ask(
  deps: UiHandlerDeps,
  chatId: string,
  correlationId: string,
  statusKey?: string,
): ReturnType<typeof handleGroundedAsk> {
  return startAsk(deps, chatId, correlationId, statusKey).promise;
}

function startAsk(
  deps: UiHandlerDeps,
  chatId: string,
  correlationId: string,
  statusKey?: string,
): {
  readonly response: ReturnType<typeof mockResponse>;
  readonly promise: ReturnType<typeof handleGroundedAsk>;
} {
  const response = mockResponse();
  const request = mockRequest({ body: JSON.stringify({ chatId, content: QUESTION }) });
  if (statusKey !== undefined) request.headers["x-keiko-chat-status-key"] = statusKey;
  const promise = handleGroundedAsk(
    {
      params: {},
      correlationId,
      url: new URL("http://localhost/api/chats/messages/grounded"),
      req: request,
      res: response.res,
    },
    deps,
  );
  return { response, promise };
}

function dispatchedInput(init: RequestInit | undefined): string {
  if (typeof init?.body !== "string") throw new TypeError("Expected native embedding JSON body");
  const body: unknown = JSON.parse(init.body);
  if (
    body === null ||
    typeof body !== "object" ||
    !("input" in body) ||
    typeof body.input !== "string"
  )
    throw new TypeError("Expected native scalar embedding input");
  return body.input;
}

function embeddingResponse(input: string): Response {
  return Response.json({
    model: EMBEDDING_MODEL,
    data: [{ index: 0, embedding: [...deterministicVector(input, 1536)] }],
  });
}

function capture(): ReturnType<typeof createBufferedServerLogSink> {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  return sink;
}

describe("default grounded pod embedding activity", () => {
  it.each([false, true])(
    "binds overlapping native calls and keeps the warm cache (%s hybrid)",
    async (hybrid) => {
      const { deps, chatIds } = await fixture(hybrid);
      const sink = capture();
      let dispatches = 0;
      vi.stubGlobal(
        "fetch",
        async (_url: unknown, init: RequestInit | undefined): Promise<Response> => {
          dispatches += 1;
          const input = dispatchedInput(init);
          await new Promise<void>((resolve) => setTimeout(resolve, 2));
          return embeddingResponse(input);
        },
      );
      const adapter = createEmbeddingAdapter(deps);
      const answers = await Promise.all([
        ask(deps, chatIds[0], "pod-embedding-alpha"),
        ask(deps, chatIds[1], "pod-embedding-beta"),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      expect(dispatches).toBe(6);
      const events = sink.events.filter((event) => event.op === "embedding.request.dispatch");
      expect(events).toHaveLength(dispatches);
      // Both turns share one connection-owned four-input preflight. Each retains its own query.
      expect(
        ["pod-embedding-alpha", "pod-embedding-beta"]
          .map(
            (correlationId) =>
              events.filter((event) => event.correlationId === correlationId).length,
          )
          .sort((a, b) => a - b),
      ).toEqual([1, 5]);
      expect(createEmbeddingAdapter(deps)).toBe(adapter);
      expect((await ask(deps, chatIds[0], "pod-embedding-warm", DELIVERY_KEY)).status).toBe(200);
      // The pod's search reaches the window that follows this request.
      expect(
        readSourceDeliveries(deps.store, DELIVERY_KEY).deliveries.map((entry) => entry.source),
      ).toContainEqual({ kind: "capsule", id: "cap-alpha" });
      expect(dispatches).toBe(6);
      expect(
        sink.events.filter(
          (event) => event.correlationId === "pod-embedding-warm" && event.category === "embedding",
        ),
      ).toHaveLength(0);
      const lines = sink.lines().join("\n");
      for (const forbidden of [QUESTION, "fixture-secret", "https://pod-embedding.example.invalid"])
        expect(lines).not.toContain(forbidden);
    },
  );

  it("records a native preflight failure and requires explicit recovery with a new request context", async () => {
    const { deps, chatIds } = await fixture();
    const sink = capture();
    let failing = true;
    vi.stubGlobal("fetch", (_url: unknown, init: RequestInit | undefined): Promise<Response> => {
      const input = dispatchedInput(init);
      return Promise.resolve(
        failing ? new Response("{}", { status: 503 }) : embeddingResponse(input),
      );
    });
    expect((await ask(deps, chatIds[0], "pod-embedding-failed")).status).toBe(200);
    expect(sink.events.find((event) => event.op === "embedding.request.failed")).toMatchObject({
      correlationId: "pod-embedding-failed",
      status: 503,
      errorKind: "unavailable",
    });
    expect(sink.events.find((event) => event.op === "http.gateway.fetch.completed")).toMatchObject({
      correlationId: "pod-embedding-failed",
      status: 503,
    });
    failing = false;
    const beforeRecovery = sink.events.filter(
      (event) => event.op === "embedding.request.dispatch",
    ).length;
    expect((await ask(deps, chatIds[0], "pod-embedding-still-unavailable")).status).toBe(200);
    expect(sink.events.filter((event) => event.op === "embedding.request.dispatch")).toHaveLength(
      beforeRecovery,
    );
    const adapter = createEmbeddingAdapter(deps);
    if ("status" in adapter) throw new TypeError("Missing embedding adapter");
    expect(
      await verifyEmbeddingCapability(
        adapter,
        {
          provider: "openai",
          modelId: EMBEDDING_MODEL,
          vectorMetric: "cosine",
          expectedDimensions: 1536,
          normalization: "l2",
          instructionVersion: "keiko-embedding-input-v1",
          includeSpaceFingerprint: true,
          logContext: { correlationId: "pod-embedding-recovered" },
        },
        "refresh",
      ),
    ).toMatchObject({ ok: true });
    expect((await ask(deps, chatIds[0], "pod-embedding-recovered")).status).toBe(200);
    expect(
      sink.events.filter(
        (event) =>
          event.op === "embedding.request.dispatch" &&
          event.correlationId === "pod-embedding-recovered",
      ),
    ).toHaveLength(5);
  });

  it("keeps caller cancellation local while a second caller completes the shared probe", async () => {
    const { deps, chatIds } = await fixture(true);
    const sink = capture();
    let started: (() => void) | undefined;
    let release: (() => void) | undefined;
    let physicalSignal: AbortSignal | null | undefined;
    let dispatches = 0;
    const dispatched = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.stubGlobal("fetch", (_url: unknown, init: RequestInit | undefined): Promise<Response> => {
      dispatches += 1;
      const input = dispatchedInput(init);
      if (dispatches > 1) return Promise.resolve(embeddingResponse(input));
      physicalSignal = init?.signal;
      started?.();
      return new Promise<Response>((resolve, reject) => {
        release = (): void => {
          resolve(embeddingResponse(input));
        };
        physicalSignal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Fixture request aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });
    const adapter = createEmbeddingAdapter(deps);
    const pending = startAsk(deps, chatIds[0], "pod-embedding-cancelled");
    await dispatched;
    pending.response.res.emit("close");
    expect((await pending.promise).status).toBe(499);
    // Cancelling a person's wait must not cancel the connection-owned physical preflight.
    expect(physicalSignal).toBeDefined();
    expect(physicalSignal?.aborted).toBe(false);
    expect(dispatches).toBe(1);
    const joined = ask(deps, chatIds[1], "pod-embedding-after-cancel");
    release?.();
    expect((await joined).status).toBe(200);
    expect(dispatches).toBe(5);
    expect(createEmbeddingAdapter(deps)).toBe(adapter);
    expect(sink.events.filter((event) => event.op === "embedding.request.dispatch")).toHaveLength(
      5,
    );
    expect(sink.events.filter((event) => event.op === "embedding.request.failed")).toHaveLength(0);
    expect(sink.events.filter((event) => event.op === "http.gateway.fetch.failed")).toHaveLength(0);
    expect(
      sink.events.filter(
        (event) =>
          event.op === "embedding.request.dispatch" &&
          event.correlationId === "pod-embedding-after-cancel",
      ),
    ).toHaveLength(1);
    expect((await ask(deps, chatIds[0], "pod-embedding-warm-after-cancel")).status).toBe(200);
    expect(dispatches).toBe(5);
    expect(
      sink.events.filter(
        (event) =>
          event.correlationId === "pod-embedding-warm-after-cancel" &&
          event.category === "embedding",
      ),
    ).toHaveLength(0);
  });
});

function rerankerConfig(modelId: string): RerankerConfig {
  return {
    modelId,
    baseUrl: "https://pod-rerank.example.invalid/v1",
    apiKey: "fixture-rerank-key",
    timeoutMs: 1000,
  };
}

interface NativeRerankCall {
  readonly model: string;
  readonly documents: readonly string[];
}

function readRerankCall(init: RequestInit | undefined): NativeRerankCall {
  if (typeof init?.body !== "string") throw new TypeError("Expected native rerank JSON body");
  const body: unknown = JSON.parse(init.body);
  if (
    body === null ||
    typeof body !== "object" ||
    !("model" in body) ||
    typeof body.model !== "string" ||
    !("documents" in body) ||
    !Array.isArray(body.documents)
  )
    throw new TypeError("Expected model and passages");
  const documents: unknown[] = body.documents;
  if (!documents.every((value): value is string => typeof value === "string")) {
    throw new TypeError("Expected string passages");
  }
  return { model: body.model, documents };
}

function installNativeTransport(calls: NativeRerankCall[]): ReturnType<typeof vi.fn> {
  const transport = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
    switch (new URL(url).pathname) {
      case "/v1/embeddings":
        return Promise.resolve(embeddingResponse(dispatchedInput(init)));
      case "/v1/rerank":
        calls.push(readRerankCall(init));
        return Promise.resolve(Response.json({ results: [{ index: 0, relevance_score: 0.9 }] }));
      default:
        throw new TypeError("Unexpected gateway path");
    }
  });
  vi.stubGlobal("fetch", transport);
  return transport;
}

function activeIndexRows(deps: UiHandlerDeps): readonly unknown[] {
  const handle = openKnowledgeStoreForDeps(deps);
  const { store } = handle;
  try {
    return store._internal.db
      .prepare("SELECT * FROM vectors ORDER BY capsule_id, chunk_id, embedding_model_id")
      .all();
  } finally {
    handle.close();
  }
}

describe("central models on the grounded Pod API (#4821)", () => {
  it("uses a changed central reranker for the next answer in each Pod without rebuilding either index", async () => {
    const initial = { ...fixtureConfig(), reranker: rerankerConfig("reranker-before") };
    const { deps, chatIds } = await fixture(false, { config: initial, distinctPods: true });
    const calls: NativeRerankCall[] = [];
    installNativeTransport(calls);
    const indexes = activeIndexRows(deps);
    expect(indexes).toHaveLength(2);
    for (const chatId of chatIds) {
      expect((await ask(deps, chatId, "before-reranker-change")).status).toBe(200);
    }

    const runtime = deps.gatewayConfig;
    if (runtime === undefined) throw new TypeError("Missing runtime gateway config");
    const observed = runtime.verifiedCapability(MODEL);
    if (observed === undefined) throw new TypeError("Missing verified chat model");
    runtime.set({ ...initial, reranker: rerankerConfig("reranker-after") }, true);
    runtime.recordVerifiedCapability(MODEL, observed.fields, observed.checkedAt);
    for (const chatId of chatIds) {
      expect((await ask(deps, chatId, "after-reranker-change")).status).toBe(200);
    }

    expect(calls.map((call) => call.model)).toEqual([
      "reranker-before",
      "reranker-before",
      "reranker-after",
      "reranker-after",
    ]);
    for (const [index, label] of ["alpha", "beta", "alpha", "beta"].entries()) {
      expect(calls[index]?.documents.join(" ")).toContain(`Pod fixture: ${label}`);
    }
    expect(activeIndexRows(deps)).toEqual(indexes);
  });

  it.each([false, true])(
    "applies native embedding egress before transport (private network allowed: %s)",
    async (allowPrivateNetwork) => {
      const initial = fixtureConfig();
      // Model a stricter deployment egress policy applied to a previously approved endpoint.
      const config: GatewayConfig = {
        ...initial,
        providers: initial.providers.map((provider) =>
          provider.modelId === EMBEDDING_MODEL
            ? { ...provider, baseUrl: "https://10.100.40.2/v1" }
            : provider,
        ),
        egress: { allowPrivateNetwork },
      };
      const { deps, chatIds } = await fixture(false, { config });
      const sink = capture();
      const transport = installNativeTransport([]);
      const answer = await ask(deps, chatIds[0], "pod-private-embedding");
      expect(answer.status).toBe(200);
      const refused = sink.events.filter((event) => event.op === "embedding.request.failed");
      if (allowPrivateNetwork) {
        expect(transport).toHaveBeenCalled();
        expect(refused).toHaveLength(0);
      } else {
        expect(transport).not.toHaveBeenCalled();
        expect(refused).toEqual([
          expect.objectContaining({
            correlationId: "pod-private-embedding",
            errorKind: "permission-denied",
          }),
        ]);
      }
      expect(sink.lines().join("\n")).not.toContain("10.100.40.2");
    },
  );

  it.each(["redact", "preserve"] as const)(
    "projects passages through the %s policy and credential floor before native reranking",
    async (contentRedaction) => {
      const phone = "+49 30 00000001";
      const config = { ...fixtureConfig(), reranker: rerankerConfig("reranker-redaction") };
      const { deps, chatIds } = await fixture(false, {
        config,
        contentRedaction,
        podText: `The alpha validation policy is documented. Contact ${phone}. Credential fixture-secret.`,
      });
      const calls: NativeRerankCall[] = [];
      installNativeTransport(calls);
      expect((await ask(deps, chatIds[0], "pod-reranking-redaction")).status).toBe(200);

      expect(calls).toHaveLength(1);
      const passage = calls[0]?.documents.join(" ") ?? "";
      expect(passage).toContain("The alpha validation policy is documented.");
      expect(passage).not.toContain("fixture-secret");
      expect(passage.includes(phone)).toBe(contentRedaction === "preserve");
    },
  );
});
