import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
// #204 — memory embedding boundary tests.
//
// Covers: capability-aware model selection, embed-on-
// capture storage, the graceful no-model path, the swallow-on-failure contract, and the pure
// cosine helper. The gateway is driven through an injected fake adapter (no network).

import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryVault,
  type MemoryEmbeddingInput,
  type MemoryEmbeddingRow,
  type MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import { requestOpenAIEmbedding } from "@oscharko-dev/keiko-model-gateway";
import type {
  GatewayConfig,
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import type { MemoryId, MemoryRecord, MemoryUserId } from "@oscharko-dev/keiko-contracts";
import {
  bindMemoryQueryEmbedding,
  cosineSimilarity,
  createMemoryEmbedder,
  embedAndStoreMemory,
  embedMemoryText,
  findRelatedNeighbors,
  findSemanticDuplicate,
  insertSalienceMemoryWithNoveltyGate,
  memoryEmbeddingCalibrationFor,
  memorySemanticFloorFor,
  type NoveltyInsertOutcome,
  memoryEmbeddingProviderIdentity,
  refreshMemoryEmbeddingAfterBodyEdit,
  RELATED_LINK_COSINE_THRESHOLD,
} from "./memory-embedding.js";
import { selectEmbeddingModelId } from "./local-knowledge-handlers.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  createServerLogger,
  setServerLogger,
  type ServerLogThreshold,
} from "./observability/index.js";
import { processServerLogSink } from "./process-log-sink.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";

const EMBEDDING_MODEL = "text-embedding-3-large";
const CHAT_MODEL = "gpt-4o-mini";

function fakeVector(length: number, seed = 1): Float32Array {
  return Float32Array.from({ length }, (_, i) => ((i + seed) % 7) / 7);
}

function gatewayConfig(
  modelId: string,
  baseUrl = "https://gateway.example.test/v1",
): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl,
        apiKey: "redacted",
        timeoutMs: 30_000,
        maxRetries: 1,
        retryBaseDelayMs: 100,
      },
    ],
    circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
  };
}

interface DepsOptions {
  readonly modelId?: string;
  readonly config?: GatewayConfig | undefined;
  readonly embeddingRequest?: (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>;
}

function okAdapter(
  dimensions = 3072,
): (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome> {
  return vi.fn(() =>
    Promise.resolve({
      ok: true as const,
      value: { vector: fakeVector(dimensions), modelId: EMBEDDING_MODEL },
    }),
  );
}

function makeDeps(options: DepsOptions = {}): UiHandlerDeps {
  const modelId = options.modelId ?? EMBEDDING_MODEL;
  const config = options.config ?? gatewayConfig(modelId);
  return {
    config,
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: withMemoryAllowed(createInMemoryUiStore()),
    ...(options.embeddingRequest !== undefined
      ? { localKnowledgeEmbeddingRequest: options.embeddingRequest }
      : { localKnowledgeEmbeddingRequest: okAdapter() }),
  };
}

let vaults: MemoryVaultStore[] = [];
let dirs: string[] = [];

beforeEach(() => {
  vaults = [];
  dirs = [];
});

afterEach(() => {
  for (const v of vaults) {
    try {
      v.close();
    } catch {
      // already closed
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeVault(): MemoryVaultStore {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-mem-embed-"));
  dirs.push(dir);
  const vault = createMemoryVault({ memoryDir: dir, redactString: (s) => s });
  vaults.push(vault);
  return vault;
}

function memoryId(value: string): MemoryId {
  const u: unknown = value;
  return u as MemoryId;
}

function memoryUserId(value: string): MemoryUserId {
  const u: unknown = value;
  return u as MemoryUserId;
}

function insertAccepted(
  vault: MemoryVaultStore,
  body: string,
  evidenceSpan?: string,
): MemoryRecord {
  const now = Date.now();
  const record: MemoryRecord = {
    id: memoryId(`mem-${Math.random().toString(36).slice(2, 10)}`),
    schemaVersion: "1",
    scope: { kind: "user", userId: memoryUserId("local-operator") },
    type: "preference",
    body,
    provenance: {
      sourceKind: "explicit-user-instruction",
      ...(evidenceSpan === undefined ? {} : { evidenceSpan }),
      capturedAt: now,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity: { validFrom: now },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  };
  return vault.insertMemory(record);
}

describe("selectEmbeddingModelId (#204)", () => {
  it("returns an embedding model id when one is configured", () => {
    expect(selectEmbeddingModelId(gatewayConfig(EMBEDDING_MODEL))).toBe(EMBEDDING_MODEL);
  });

  it("returns undefined when the only model is a chat model", () => {
    expect(selectEmbeddingModelId(gatewayConfig(CHAT_MODEL))).toBeUndefined();
  });

  it("accepts an explicit embedding capability even when the model id is not embed-shaped", () => {
    const modelId = "gateway-vector-01";
    expect(
      selectEmbeddingModelId({
        ...gatewayConfig(modelId),
        capabilities: [
          {
            id: modelId,
            kind: "embedding",
            contextWindow: 0,
            maxOutputTokens: 0,
            toolCalling: false,
            structuredOutput: false,
            streaming: false,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "runtime-configured",
            preferredUseCases: ["Tests"],
            knownLimitations: ["None"],
          },
        ],
      }),
    ).toBe(modelId);
  });

  it("returns undefined when no gateway config is present", () => {
    expect(selectEmbeddingModelId(undefined)).toBeUndefined();
  });
});

describe("memoryEmbeddingProviderIdentity (#204, SonarCloud S7758)", () => {
  it("strips trailing slashes correctly when the base URL contains a supplementary-plane character", () => {
    // "😀" (U+1F600) is a 2-UTF-16-code-unit surrogate pair. The trailing-slash scan must keep
    // matching only the fixed ASCII "/" boundary and not be confused by the surrogate halves.
    const [baseProvider] = gatewayConfig(EMBEDDING_MODEL).providers;
    if (baseProvider === undefined) throw new Error("expected configured embedding provider");
    const withTrailingSlashes = {
      ...baseProvider,
      baseUrl: "https://gateway.example.test/😀///",
    };
    const withoutTrailingSlashes = {
      ...baseProvider,
      baseUrl: "https://gateway.example.test/😀",
    };
    expect(memoryEmbeddingProviderIdentity(withTrailingSlashes)).toBe(
      memoryEmbeddingProviderIdentity(withoutTrailingSlashes),
    );
  });
});

describe("embedMemoryText (#204)", () => {
  it("returns a vault-ready embedding input from the adapter", async () => {
    const deps = makeDeps();
    const input = await embedMemoryText(deps, "The user is building a product named Keiko");
    const [provider] = gatewayConfig(EMBEDDING_MODEL).providers;
    expect(provider).toBeDefined();
    expect(input).not.toBeNull();
    expect(input?.metric).toBe("cosine");
    if (provider === undefined) throw new Error("expected configured embedding provider");
    expect(input?.provider).toBe(memoryEmbeddingProviderIdentity(provider));
    expect(input?.modelId).toBe(EMBEDDING_MODEL);
    expect(input?.vector.length).toBe(3072);
  });

  it.each(["azure-openai-deployment", "openai-compatible"] as const)(
    "honors %s routing in the gateway transport for both a captured body and a bound query",
    async (endpointStyle) => {
      const config = gatewayConfig(EMBEDDING_MODEL);
      const first = config.providers.at(0);
      if (first === undefined) throw new TypeError("Missing test provider");
      const provider = {
        ...first,
        endpointStyle,
        apiVersion: "2024-02-01",
        baseUrl: "https://routing.example.test",
      };
      const expected =
        endpointStyle === "azure-openai-deployment"
          ? `/openai/deployments/${EMBEDDING_MODEL}/embeddings?api-version=2024-02-01`
          : "/embeddings";
      const paths: string[] = [];
      const fetchImpl: typeof fetch = (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const path = url.pathname + url.search;
        paths.push(path);
        return Promise.resolve(
          path === expected
            ? Response.json({
                data: [{ index: 0, embedding: [...fakeVector(3072)] }],
                model: EMBEDDING_MODEL,
              })
            : new Response(null, { status: 404 }),
        );
      };
      const deps = makeDeps({
        config: { ...config, providers: [provider] },
        embeddingRequest: (request) => requestOpenAIEmbedding({ ...request, fetchImpl }),
      });
      const document = await embedMemoryText(deps, "Synthetic document");
      const query = await bindMemoryQueryEmbedding(deps, provider, "Synthetic question")();
      expect(paths).toEqual([expected, expected]);
      expect([document?.modelId, query?.modelId]).toEqual([EMBEDDING_MODEL, EMBEDDING_MODEL]);
    },
  );

  it("hands the deps activity-log sink to the embedding transport", async () => {
    const adapter = okAdapter();
    const sink = createBufferedServerLogSink();
    const deps = { ...makeDeps({ embeddingRequest: adapter }), activityLog: sink };

    await embedMemoryText(deps, "The user prefers dark mode");

    expect(adapter).toHaveBeenCalledTimes(1);
    const [request] = (adapter as ReturnType<typeof vi.fn>).mock.calls[0] as [
      OpenAIEmbeddingRequest,
    ];
    expect(request.log).toBe(sink);
  });

  it("records a real transport failure on the deps sink instead of port-unwired loss", async () => {
    const failingFetch: typeof fetch = () => Promise.reject(new Error("no route to gateway"));
    const sink = createBufferedServerLogSink();
    const deps = {
      ...makeDeps({
        embeddingRequest: (request) =>
          requestOpenAIEmbedding({ ...request, fetchImpl: failingFetch }),
      }),
      activityLog: sink,
    };

    expect(await embedMemoryText(deps, "The user prefers dark mode")).toBeNull();

    expect(sink.events.some((event) => event.op === "http.gateway.fetch.failed")).toBe(true);
  });

  it("falls back to the process sink so an unwired deps graph never loses transport lines", async () => {
    const adapter = okAdapter();
    const deps = makeDeps({ embeddingRequest: adapter });

    await embedMemoryText(deps, "The user prefers dark mode");

    const [request] = (adapter as ReturnType<typeof vi.fn>).mock.calls[0] as [
      OpenAIEmbeddingRequest,
    ];
    expect(request.log).toBe(processServerLogSink());
  });

  it("returns null when no embedding model is configured", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    expect(await embedMemoryText(deps, "anything")).toBeNull();
  });

  it("returns null on empty text without calling the adapter", async () => {
    const adapter = okAdapter();
    const deps = makeDeps({ embeddingRequest: adapter });
    expect(await embedMemoryText(deps, "")).toBeNull();
    expect(adapter).not.toHaveBeenCalled();
  });

  it("returns null when the adapter reports a failure", async () => {
    const failing = vi.fn(() =>
      Promise.resolve({ ok: false as const, kind: "rate-limited" as const }),
    );
    const deps = makeDeps({ embeddingRequest: failing });
    expect(await embedMemoryText(deps, "text")).toBeNull();
  });

  it("does not fall back to a later embedding provider when the first one fails", async () => {
    const unhealthyModelId = "text-embedding-3-small";
    const healthyModelId = "Qwen3-Embedding-8B";
    const seenModelIds: string[] = [];
    const adapter = vi.fn((request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
      seenModelIds.push(request.modelId);
      if (request.modelId === unhealthyModelId) {
        return Promise.resolve({ ok: false as const, kind: "unsupported-model" as const });
      }
      return Promise.resolve({
        ok: true as const,
        value: { vector: fakeVector(1536), modelId: request.modelId },
      });
    });
    const deps = makeDeps({
      config: {
        providers: [
          {
            modelId: unhealthyModelId,
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "redacted",
            timeoutMs: 30_000,
            maxRetries: 1,
            retryBaseDelayMs: 100,
          },
          {
            modelId: healthyModelId,
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "redacted",
            timeoutMs: 30_000,
            maxRetries: 1,
            retryBaseDelayMs: 100,
          },
        ],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
      },
      embeddingRequest: adapter,
    });

    const input = await embedMemoryText(deps, "semantic memory probe");

    expect(seenModelIds).toEqual([unhealthyModelId]);
    expect(input).toBeNull();
  });

  it("returns null (never throws) when the adapter throws", async () => {
    const throwing = vi.fn(() => Promise.reject(new Error("boom")));
    const deps = makeDeps({ embeddingRequest: throwing });
    await expect(embedMemoryText(deps, "text")).resolves.toBeNull();
  });
});

describe("embedAndStoreMemory (#204)", () => {
  it("stores an embedding for a captured memory", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const record = insertAccepted(vault, "The user is building a product named Keiko");
    await embedAndStoreMemory(deps, vault, record.id, record.body);
    const stored = vault.getEmbedding(record.id);
    expect(stored).toBeDefined();
    expect(stored?.dimensions).toBe(3072);
    expect(stored?.metric).toBe("cosine");
  });

  it("is a no-op when no embedding model is configured", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    const vault = makeVault();
    const record = insertAccepted(vault, "no model so no embedding");
    await embedAndStoreMemory(deps, vault, record.id, record.body);
    expect(vault.getEmbedding(record.id)).toBeUndefined();
  });

  it("swallows a vault rejection so capture is never broken", async () => {
    // An empty vector is rejected by gateEmbeddingInput. embedAndStoreMemory must not throw.
    const emptyVec = vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        value: { vector: new Float32Array(0), modelId: EMBEDDING_MODEL },
      }),
    );
    const deps = makeDeps({ embeddingRequest: emptyVec });
    const vault = makeVault();
    const record = insertAccepted(vault, "body");
    await expect(embedAndStoreMemory(deps, vault, record.id, record.body)).resolves.toBeUndefined();
    expect(vault.getEmbedding(record.id)).toBeUndefined();
  });
});

describe("cosineSimilarity (#204)", () => {
  it("is 1 for identical vectors", () => {
    const v = Float32Array.from([1, 2, 3]);
    expect(cosineSimilarity(v, Float32Array.from([1, 2, 3]))).toBeCloseTo(1);
  });

  it("is 0 for orthogonal vectors", () => {
    expect(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([0, 1]))).toBe(0);
  });

  it("clamps a negative cosine (opposite vectors) to 0", () => {
    expect(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([-1, 0]))).toBe(0);
  });

  it("returns 0 for length mismatch", () => {
    expect(cosineSimilarity(Float32Array.from([1, 2]), Float32Array.from([1, 2, 3]))).toBe(0);
  });

  it("returns 0 for a zero-magnitude vector", () => {
    expect(cosineSimilarity(Float32Array.from([0, 0]), Float32Array.from([1, 1]))).toBe(0);
  });
});

function makeRecord(
  body: string,
  id = `mem-${Math.random().toString(36).slice(2, 10)}`,
  user = "local-operator",
): MemoryRecord {
  const now = Date.now();
  return {
    id: memoryId(id),
    schemaVersion: "1",
    scope: { kind: "user", userId: memoryUserId(user) },
    type: "preference",
    body,
    provenance: {
      sourceKind: "system-default",
      capturedAt: now,
      confidence: 0.6,
      sensitivity: "public",
    },
    validity: { validFrom: now },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  };
}

describe("memoryEmbeddingCalibrationFor", () => {
  it("resolves thresholds from provider/model and model fallback keys", () => {
    const env = {
      KEIKO_MEMORY_EMBEDDING_CALIBRATION: JSON.stringify({
        "qwen/qwen3-embedding": {
          semanticDedupThreshold: 0.91,
          relatedLinkThreshold: 0.76,
          mmrLambda: 0.62,
        },
        "text-embedding-3-large": {
          semanticDedupThreshold: 0.95,
        },
      }),
    };
    expect(
      memoryEmbeddingCalibrationFor(env, {
        provider: "qwen",
        modelId: "qwen3-embedding",
      }),
    ).toEqual({
      semanticDedupThreshold: 0.91,
      relatedLinkThreshold: 0.76,
      mmrLambda: 0.62,
    });
    expect(
      memoryEmbeddingCalibrationFor(env, {
        provider: "openai",
        modelId: "text-embedding-3-large",
      }),
    ).toEqual({ semanticDedupThreshold: 0.95 });
  });

  it("keeps a broader entry's thresholds when a more specific entry names only a floor (#4228)", () => {
    const env = {
      KEIKO_MEMORY_EMBEDDING_CALIBRATION: JSON.stringify({
        "openai/text-embedding-3-large": { semanticMinScore: 0.5 },
        "text-embedding-3-large": { mmrLambda: 0.6, semanticDedupThreshold: 0.95 },
      }),
    };
    expect(
      memoryEmbeddingCalibrationFor(env, { provider: "openai", modelId: "text-embedding-3-large" }),
    ).toEqual({ semanticMinScore: 0.5, mmrLambda: 0.6, semanticDedupThreshold: 0.95 });
  });

  it("lets the more specific entry win a field both entries name", () => {
    const env = {
      KEIKO_MEMORY_EMBEDDING_CALIBRATION: JSON.stringify({
        "openai/text-embedding-3-large": { mmrLambda: 0.5 },
        "text-embedding-3-large": { mmrLambda: 0.6 },
      }),
    };
    expect(
      memoryEmbeddingCalibrationFor(env, { provider: "openai", modelId: "text-embedding-3-large" }),
    ).toEqual({ mmrLambda: 0.5 });
  });

  it("parses semanticMinScore as a unit number and ignores invalid values (#4228)", () => {
    const entry = (value: unknown): Readonly<Record<string, string>> => ({
      KEIKO_MEMORY_EMBEDDING_CALIBRATION: JSON.stringify({
        "openai/text-embedding-3-large": { semanticMinScore: value },
      }),
    });
    const identity = { provider: "openai", modelId: "text-embedding-3-large" };
    expect(memoryEmbeddingCalibrationFor(entry(0.37), identity)).toEqual({
      semanticMinScore: 0.37,
    });
    expect(memoryEmbeddingCalibrationFor(entry(0), identity)).toEqual({ semanticMinScore: 0 });
    expect(memoryEmbeddingCalibrationFor(entry(1.2), identity)).toEqual({});
    expect(memoryEmbeddingCalibrationFor(entry(-0.1), identity)).toEqual({});
    expect(memoryEmbeddingCalibrationFor(entry("0.4"), identity)).toEqual({});
  });

  it.each([
    ["qwen3-embedding-8b", 0.4],
    ["Qwen/Qwen3-Embedding-8B", 0.4],
    ["openai/qwen3-embedding:8b", 0.4],
    ["qwen3-embedding-8b-q4", 0.4],
    ["qwen3_embedding_8B", 0.4],
    ["qwen3-embedding", undefined],
    ["qwen3-embedding-4b", undefined],
    ["Qwen3-Embedding-0.6B", undefined],
    ["qwen3-embedding-0.8b", undefined],
    ["qwen3-embedding-18b", undefined],
    ["qwen3-embedding-8bit", undefined],
    ["qwen3-reranker-8b", undefined],
    ["text-embedding-3-large", undefined],
  ])("memorySemanticFloorFor the configured model %s is %s", (configured, expected) => {
    const identity = { provider: "p", modelId: "response-model" };
    expect(memorySemanticFloorFor({}, configured, identity)).toBe(expected);
  });

  it("lets the operator's floor, looked up on the response identity, win (#4228)", () => {
    const env = {
      KEIKO_MEMORY_EMBEDDING_CALIBRATION: JSON.stringify({
        "response-model": { semanticMinScore: 0.5 },
        "other-model": { mmrLambda: 0.6 },
      }),
    };
    const floorOf = (configured: string, modelId: string): number | undefined =>
      memorySemanticFloorFor(env, configured, { provider: "p", modelId });
    expect(floorOf("qwen3-embedding-8b", "response-model")).toBe(0.5);
    expect(floorOf("qwen3-embedding-8b", "other-model")).toBe(0.4);
    expect(floorOf("text-embedding-3-large", "response-model")).toBe(0.5);
  });

  it("ignores malformed calibration config and out-of-range values", () => {
    expect(
      memoryEmbeddingCalibrationFor(
        {
          KEIKO_MEMORY_EMBEDDING_CALIBRATION: JSON.stringify({
            "openai/text-embedding-3-large": {
              semanticDedupThreshold: 2,
              relatedLinkThreshold: -1,
              mmrLambda: "0.7",
            },
          }),
        },
        { provider: "openai", modelId: "text-embedding-3-large" },
      ),
    ).toEqual({});
    expect(
      memoryEmbeddingCalibrationFor(
        { KEIKO_MEMORY_EMBEDDING_CALIBRATION: "not json" },
        { provider: "openai", modelId: "text-embedding-3-large" },
      ),
    ).toEqual({});
  });
});

describe("findSemanticDuplicate (#204, O-F1)", () => {
  const embRow = (id: string, vector: Float32Array): MemoryEmbeddingRow => ({
    memoryId: memoryId(id),
    provider: "openai",
    modelId: EMBEDDING_MODEL,
    dimensions: vector.length,
    metric: "cosine",
    vector,
    createdAt: 0,
  });
  const candidate: MemoryEmbeddingInput = {
    provider: "openai",
    modelId: EMBEDDING_MODEL,
    metric: "cosine",
    vector: Float32Array.from([1, 0, 0]),
  };

  it("returns null for a null candidate (no embedder)", () => {
    expect(findSemanticDuplicate(null, new Map())).toBeNull();
  });

  it("returns null when no neighbour is similar enough", () => {
    const neighbors = new Map([[memoryId("a"), embRow("a", Float32Array.from([0, 1, 0]))]]);
    expect(findSemanticDuplicate(candidate, neighbors)).toBeNull();
  });

  it("returns the nearest neighbour at or above the threshold", () => {
    const neighbors = new Map([
      [memoryId("far"), embRow("far", Float32Array.from([0, 1, 0]))],
      [memoryId("near"), embRow("near", Float32Array.from([1, 0, 0]))],
    ]);
    expect(findSemanticDuplicate(candidate, neighbors)).toBe(memoryId("near"));
  });

  it("does not merge a moderately-similar value-change below the threshold", () => {
    // A vector that shares direction but is clearly distinct (cosine ~0.83 < 0.95).
    const neighbors = new Map([[memoryId("v"), embRow("v", Float32Array.from([1, 0.66, 0]))]]);
    expect(findSemanticDuplicate(candidate, neighbors)).toBeNull();
  });
});

// Narrows the discriminated outcome instead of matching a partial object, so the assertion stays
// fully typed (expect.objectContaining widens to `any`).
function expectInserted(outcome: NoveltyInsertOutcome, id: MemoryId): void {
  expect(outcome.kind).toBe("inserted");
  if (outcome.kind !== "inserted") return;
  expect(outcome.record.id).toBe(id);
}

describe("insertSalienceMemoryWithNoveltyGate (#204, O-F1)", () => {
  it("inserts a genuinely new memory and stores its embedding", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const rec = makeRecord("the user prefers tabs over spaces");
    const outcome = await insertSalienceMemoryWithNoveltyGate(deps, vault, rec);
    expectInserted(outcome, rec.id);
    expect(vault.getEmbedding(rec.id)).toBeDefined();
  });

  it("merges a semantic near-duplicate into the canonical and reinforces it instead of inserting", async () => {
    // okAdapter returns one fixed vector for every input => candidate cosine 1 to the canonical.
    const deps = makeDeps();
    const vault = makeVault();
    const canonical = makeRecord("the user prefers postgres", "id-canonical");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, canonical);
    const before = vault.getAccessStats([canonical.id]).get(canonical.id)?.accessCount ?? 0;
    const readBodies = vi.spyOn(vault, "listMemoriesByScope");
    const readMetadata = vi.spyOn(vault, "listMemoryMetadataByScope");

    // The one same-fact rule merges only a proven restatement (#4698): case and punctuation differ.
    const dup = makeRecord("The user prefers Postgres.", "id-dup");
    const result = await insertSalienceMemoryWithNoveltyGate(deps, vault, dup);
    expect(result).toEqual({ kind: "merged", mergedInto: canonical.id });
    expect(vault.getMemory(dup.id)).toBeUndefined();
    const after = vault.getAccessStats([canonical.id]).get(canonical.id)?.accessCount ?? 0;
    expect(after).toBe(before + 1);
    expect(readBodies).not.toHaveBeenCalled();
    expect(readMetadata.mock.calls.map(([, options]) => options?.status)).toEqual([
      ["rejected"],
      ["accepted"],
    ]);
    for (const [scope, options] of readMetadata.mock.calls) {
      expect(scope).toEqual(canonical.scope);
      expect(options?.limit).toBeGreaterThan(0);
    }
  });

  // #4698: the same-fact rule fails toward keeping facts. A near vector alone never merges: another
  // value, a negation, another label or an added word is a fact of its own, and a reworded duplicate
  // is kept twice (visible and deletable) rather than risking a lost value.
  it.each([
    [
      "an added word and another time",
      "Backups for Atlas run at 02:20.",
      "Backups for Atlas run daily at 02:50.",
    ],
    ["a negation", "Atlas uses PostgreSQL.", "Atlas does not use PostgreSQL."],
    ["another label", "Team A owns the release.", "Team B owns the release."],
    ["another number", "The user runs postgres 14", "The user runs postgres 16"],
    [
      "a reworded duplicate, kept twice",
      "the user prefers postgres",
      "postgres is the database the user works with",
    ],
  ])("stores %s as a second fact however close the vectors lie", async (_case, first, second) => {
    const deps = makeDeps();
    const vault = makeVault();
    await insertSalienceMemoryWithNoveltyGate(deps, vault, makeRecord(first, "id-first"));
    const next = makeRecord(second, "id-second");
    expectInserted(await insertSalienceMemoryWithNoveltyGate(deps, vault, next), next.id);
  });

  it("keeps a changed value in the same slot apart from a semantic near-duplicate (#4212)", async () => {
    // okAdapter returns one fixed vector for every input, so only the fact check can tell them apart.
    const deps = makeDeps();
    const vault = makeVault();
    const known = makeRecord("the user runs postgres 14", "id-known");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, known);

    const changed = makeRecord("the user runs postgres 16", "id-changed");
    expectInserted(await insertSalienceMemoryWithNoveltyGate(deps, vault, changed), changed.id);
  });

  it("keeps using and liking one tool as two facts through the semantic gate (#4212)", async () => {
    // One fixed vector for every input: only the predicate class can tell the two apart.
    const deps = makeDeps();
    const vault = makeVault();
    const use = makeRecord("The user uses Python", "id-use");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, use);
    const before = vault.getAccessStats([use.id]).get(use.id)?.accessCount ?? 0;

    const like = makeRecord("The user likes Python", "id-like");
    expectInserted(await insertSalienceMemoryWithNoveltyGate(deps, vault, like), like.id);
    expect(vault.getMemory(use.id)?.status).toBe("accepted");
    expect(vault.getMemory(like.id)?.status).toBe("accepted");
    expect(vault.getAccessStats([use.id]).get(use.id)?.accessCount ?? 0).toBe(before);
  });

  it("does not confirm a clause whose values were reassigned (#4212)", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const known = makeRecord("The user has 2 cats and 3 dogs", "id-known");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, known);
    const before = vault.getAccessStats([known.id]).get(known.id)?.accessCount ?? 0;

    const swapped = makeRecord("The user has 3 cats and 2 dogs", "id-swapped");
    expectInserted(await insertSalienceMemoryWithNoveltyGate(deps, vault, swapped), swapped.id);
    expect(vault.getMemory(known.id)?.body).toBe("The user has 2 cats and 3 dogs");
    expect(vault.getAccessStats([known.id]).get(known.id)?.accessCount ?? 0).toBe(before);
  });

  it("does not take the fact a candidate replaces for its duplicate (#4212)", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const known = makeRecord("the user prefers postgres", "id-known");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, known);

    const replacement = makeRecord("postgres is the database the user works with", "id-new");
    const outcome = await insertSalienceMemoryWithNoveltyGate(deps, vault, replacement, {
      replaces: known.id,
    });
    expectInserted(outcome, replacement.id);
  });

  it.each(["forget", "reject"] as const)(
    "keeps a different model space independent of a prior %s",
    async (refusal) => {
      const originalDeps = makeDeps();
      const otherModel = "text-embedding-3-small";
      const newDeps = makeDeps({
        modelId: otherModel,
        embeddingRequest: () =>
          Promise.resolve({ ok: true, value: { vector: fakeVector(3072), modelId: otherModel } }),
      });
      const vault = makeVault();
      const first = makeRecord("My preference is coffee", "space-before");
      await insertSalienceMemoryWithNoveltyGate(originalDeps, vault, first);
      if (refusal === "forget") {
        vault.deleteMemory(first.id, {
          tombstone: true,
          forgetterSurface: "test",
          nowMs: Date.now(),
        });
        expect(vault.hasForgetTombstoneForBody(first.scope, first.body)).toBe(true);
      } else {
        vault.updateMemory(first.id, { status: "rejected" }, Date.now());
      }
      const different = makeRecord("I cycle on weekends", "space-after");
      expect((await insertSalienceMemoryWithNoveltyGate(newDeps, vault, different)).kind).toBe(
        "inserted",
      );
      expect(vault.getMemory(different.id)?.body).toBe(different.body);
      const paraphrase = makeRecord("I like coffee", "space-paraphrase");
      expect(await insertSalienceMemoryWithNoveltyGate(originalDeps, vault, paraphrase)).toEqual({
        kind: "suppressed",
        reason: refusal === "forget" ? "suppressed-by-forget" : "suppressed-by-rejection",
      });
    },
  );

  it("RB-4 (GEN-AI-MEMORY-003): suppresses a PARAPHRASED re-capture of a forgotten memory (semantic, not exact-hash)", async () => {
    // Keyed embedding: any "dark" text → V_DARK; anything else → an orthogonal V_OTHER. The original
    // and its paraphrase both embed to V_DARK (cosine 1.0); the unrelated capture embeds to V_OTHER.
    const vDark = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
    const vOther = Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]);
    const keyed = vi.fn((request: OpenAIEmbeddingRequest) =>
      Promise.resolve({
        ok: true as const,
        value: {
          vector: request.input.toLowerCase().includes("dark") ? vDark : vOther,
          modelId: EMBEDDING_MODEL,
        },
      }),
    );
    const deps = makeDeps({ embeddingRequest: keyed });
    const vault = makeVault();

    // 1. Capture + store the original (embedding V_DARK), then FORGET it (tombstone keeps V_DARK).
    const original = makeRecord("the user prefers dark mode", "id-original");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, original);
    expect(vault.getEmbedding(original.id)).toBeDefined();
    vault.deleteMemory(original.id, {
      tombstone: true,
      forgetterSurface: "test",
      reason: "user-request",
      nowMs: Date.now(),
    });

    // 2. A PARAPHRASE (different body ⇒ different body_hash) must be suppressed by SEMANTIC match.
    const paraphrase = makeRecord("a dark interface is what the user likes", "id-paraphrase");
    // Prove the exact-hash forget check does NOT catch it (different normalized body).
    expect(vault.hasForgetTombstoneForBody(paraphrase.scope, paraphrase.body)).toBe(false);
    const suppressed = await insertSalienceMemoryWithNoveltyGate(deps, vault, paraphrase);
    // A refusal is NOT a merge: nothing was stored and nothing was reinforced, and the outcome says
    // so in its own right instead of being inferred from a null `inserted`.
    expect(suppressed).toEqual({ kind: "suppressed", reason: "suppressed-by-forget" });
    expect(vault.getMemory(paraphrase.id)).toBeUndefined();

    // 3. An UNRELATED capture (orthogonal embedding) is NOT suppressed.
    const unrelated = makeRecord("the build uses webpack", "id-unrelated");
    const kept = await insertSalienceMemoryWithNoveltyGate(deps, vault, unrelated);
    expectInserted(kept, unrelated.id);
  });

  it("suppresses a PARAPHRASE of a memory the operator REJECTED in the review queue", async () => {
    const vDark = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
    const vOther = Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]);
    const keyed = vi.fn((request: OpenAIEmbeddingRequest) =>
      Promise.resolve({
        ok: true as const,
        value: {
          vector: request.input.toLowerCase().includes("dark") ? vDark : vOther,
          modelId: EMBEDDING_MODEL,
        },
      }),
    );
    const deps = makeDeps({ embeddingRequest: keyed });
    const vault = makeVault();

    const original = makeRecord("the user prefers dark mode", "id-original");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, original);
    vault.updateMemory(original.id, { status: "rejected", staleReason: "no" }, Date.now());

    const paraphrase = makeRecord("a dark interface is what the user likes", "id-paraphrase");
    const suppressed = await insertSalienceMemoryWithNoveltyGate(deps, vault, paraphrase);
    expect(suppressed).toEqual({ kind: "suppressed", reason: "suppressed-by-rejection" });
    expect(vault.getMemory(paraphrase.id)).toBeUndefined();

    const unrelated = makeRecord("the build uses webpack", "id-unrelated");
    const kept = await insertSalienceMemoryWithNoveltyGate(deps, vault, unrelated);
    expect(kept.kind).toBe("inserted");
  });

  // #4223: an unattended pass (retention) removed a REJECTED record. Its tombstone keeps refusing
  // learned paraphrases, but the person's own statement outranks it, as the rejection did while the
  // record existed; a tombstone the person wrote refuses both.
  it.each([
    ["retention", "learned capture", false, "suppressed-by-forget"],
    ["retention", "the person's statement", true, undefined],
    ["memory-center", "the person's statement", true, "suppressed-by-forget"],
  ] as const)(
    "after a %s tombstone, a paraphrase through %s settles as the person's refusal allows",
    async (surface, _path, explicitStatement, reason) => {
      const vDark = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]);
      const keyed = vi.fn((_request: OpenAIEmbeddingRequest) =>
        Promise.resolve({
          ok: true as const,
          value: { vector: vDark, modelId: EMBEDDING_MODEL },
        }),
      );
      const deps = makeDeps({ embeddingRequest: keyed });
      const vault = makeVault();
      const original = makeRecord("the user prefers dark mode", "id-original");
      await insertSalienceMemoryWithNoveltyGate(deps, vault, original);
      vault.updateMemory(original.id, { status: "rejected", staleReason: "no" }, Date.now());
      vault.deleteMemory(original.id, {
        tombstone: true,
        forgetterSurface: surface,
        reason: "user-request",
        nowMs: Date.now(),
      });

      const paraphrase = makeRecord("a dark interface is what the user likes", "id-paraphrase");
      const outcome = await insertSalienceMemoryWithNoveltyGate(deps, vault, paraphrase, {
        explicitStatement,
      });

      if (reason === undefined) expect(outcome.kind).toBe("inserted");
      else expect(outcome).toEqual({ kind: "suppressed", reason });
    },
  );

  it("keeps a legacy proposal untouched when a fresh fact is a semantic near-duplicate", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const canonical: MemoryRecord = {
      ...makeRecord("the user prefers postgres", "id-canonical"),
      status: "proposed",
    };
    await insertSalienceMemoryWithNoveltyGate(deps, vault, canonical);
    const saved = vault.getMemory(canonical.id);
    expect(saved).toMatchObject({ status: "proposed" });
    expect(vault.getEmbedding(canonical.id)).toBeDefined();

    const dup = makeRecord("postgres is the database the user works with", "id-dup");
    const result = await insertSalienceMemoryWithNoveltyGate(deps, vault, dup);
    expectInserted(result, dup.id);
    expect(vault.getMemory(dup.id)?.status).toBe("accepted");
    expect(vault.getMemory(canonical.id)).toEqual(saved);
    expect(vault.getAccessStats([canonical.id]).get(canonical.id)?.accessCount ?? 0).toBe(0);
  });

  it("does not merge into superseded memories during the semantic novelty check", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const canonical = makeRecord("the user prefers postgres", "id-canonical");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, canonical);
    vault.updateMemory(canonical.id, { status: "superseded" }, Date.now());

    const dup = makeRecord("postgres is the database the user works with", "id-dup");
    const result = await insertSalienceMemoryWithNoveltyGate(deps, vault, dup);
    expectInserted(result, dup.id);
  });

  it("does NOT merge across scopes even with an identical vector (isolation)", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const alice = makeRecord("shared body text", "id-alice", "alice");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, alice);
    const bob = makeRecord("shared body text", "id-bob", "bob");
    const result = await insertSalienceMemoryWithNoveltyGate(deps, vault, bob);
    expectInserted(result, bob.id);
  });

  // #4223: the neighbour window holds the 200 newest live rows, so a repeat of an older fact was
  // stored a second time.
  function insertNewerFillers(vault: MemoryVaultStore, count: number): void {
    const start = Date.now() + 1;
    for (let index = 0; index < count; index += 1) {
      vault.insertMemory({
        ...makeRecord(`filler fact number ${String(index)}`, `filler-${String(index)}`),
        createdAt: start + index,
        updatedAt: start + index,
      });
    }
  }

  it("merges an exact repeat of a fact older than the neighbour window (#4223)", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const canonical = makeRecord("I hand over my on-call duty every Monday morning.", "id-oncall");
    await insertSalienceMemoryWithNoveltyGate(deps, vault, canonical);
    insertNewerFillers(vault, 210);

    const repeat = makeRecord("i hand over my on-call duty every monday morning", "id-repeat");
    const result = await insertSalienceMemoryWithNoveltyGate(deps, vault, repeat);

    expect(result).toEqual({ kind: "merged", mergedInto: canonical.id });
    expect(vault.getMemory(repeat.id)).toBeUndefined();
  });

  it("merges an exact repeat without an embedding model, and never into the fact it replaces", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    const vault = makeVault();
    const canonical = makeRecord("the user works in Leeds", "id-leeds");
    vault.insertMemory(canonical);
    insertNewerFillers(vault, 3);

    const repeat = makeRecord("The user works in Leeds.", "id-repeat");
    expect(await insertSalienceMemoryWithNoveltyGate(deps, vault, repeat)).toEqual({
      kind: "merged",
      mergedInto: canonical.id,
    });
    const replacement = makeRecord("The user works in Leeds.", "id-replacement");
    expectInserted(
      await insertSalienceMemoryWithNoveltyGate(deps, vault, replacement, {
        replaces: canonical.id,
      }),
      replacement.id,
    );
  });

  it("does not merge a fact whose fingerprint agrees but whose wording differs in symbols (#4223)", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    const vault = makeVault();
    vault.insertMemory(makeRecord("the user prefers C++", "id-cpp"));

    const other = makeRecord("the user prefers C#", "id-csharp");
    expectInserted(await insertSalienceMemoryWithNoveltyGate(deps, vault, other), other.id);
  });

  it("merges a repeat of an older fact behind more newer variants than one page holds (#4223)", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    const vault = makeVault();
    const oldest = makeRecord("the user prefers C++", "id-cpp");
    vault.insertMemory({ ...oldest, createdAt: oldest.createdAt - 60_000 });
    ["C#", "C", "C!", "C?", "C;", "C:", "C…", "C*", "C/", "C--", "C@"].forEach((suffix, index) => {
      vault.insertMemory(makeRecord(`the user prefers ${suffix}`, `id-variant-${String(index)}`));
    });

    const repeat = makeRecord("The user prefers C++.", "id-repeat");
    expect(await insertSalienceMemoryWithNoveltyGate(deps, vault, repeat)).toEqual({
      kind: "merged",
      mergedInto: oldest.id,
    });
  });

  it("inserts without reading the neighborhood when no embedding model is configured", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    const vault = makeVault();
    const neighbor = makeRecord("accepted fixture", "neighbor-with-vector");
    vault.insertMemory(neighbor);
    vault.upsertEmbedding(neighbor.id, {
      provider: "test-provider",
      modelId: EMBEDDING_MODEL,
      metric: "cosine",
      vector: fakeVector(8),
    });
    const readBodies = vi.spyOn(vault, "listMemoriesByScope");
    const readVectors = vi.spyOn(vault, "getEmbeddings");
    const rec = makeRecord("anything at all");
    const outcome = await insertSalienceMemoryWithNoveltyGate(deps, vault, rec);
    expectInserted(outcome, rec.id);
    expect(vault.getEmbedding(rec.id)).toBeUndefined();
    expect({
      bodies: readBodies.mock.calls.length,
      vectors: readVectors.mock.calls.length,
    }).toEqual({ bodies: 0, vectors: 0 });
  });
});

describe("findRelatedNeighbors (#204, O-P4)", () => {
  const row = (id: string, vector: Float32Array): MemoryEmbeddingRow => ({
    memoryId: memoryId(id),
    provider: "openai",
    modelId: EMBEDDING_MODEL,
    dimensions: vector.length,
    metric: "cosine",
    vector,
    createdAt: 0,
  });
  const candidate: MemoryEmbeddingInput = {
    provider: "openai",
    modelId: EMBEDDING_MODEL,
    metric: "cosine",
    vector: Float32Array.from([1, 0, 0]),
  };

  it("returns nothing for a null candidate", () => {
    expect(findRelatedNeighbors(null, new Map())).toEqual([]);
  });

  it("includes a band neighbour but excludes below-band and duplicate neighbours", () => {
    const neighbors = new Map([
      [memoryId("below"), row("below", Float32Array.from([1, 1, 0]))], // cosine ~0.707 < 0.82
      [memoryId("band"), row("band", Float32Array.from([0.9, 0.436, 0]))], // cosine ~0.9, in band
      [memoryId("dup"), row("dup", Float32Array.from([1, 0, 0]))], // cosine 1.0 >= 0.95, a duplicate
    ]);
    expect(findRelatedNeighbors(candidate, neighbors)).toEqual([memoryId("band")]);
  });

  it("ranks by similarity descending and caps at maxLinks", () => {
    const neighbors = new Map([
      [memoryId("n1"), row("n1", Float32Array.from([0.85, 0.527, 0]))], // ~0.85
      [memoryId("n2"), row("n2", Float32Array.from([0.93, 0.367, 0]))], // ~0.93
      [memoryId("n3"), row("n3", Float32Array.from([0.9, 0.436, 0]))], // ~0.90
      [memoryId("n4"), row("n4", Float32Array.from([0.88, 0.475, 0]))], // ~0.88
    ]);
    // top-3 by similarity desc: n2, n3, n4; n1 dropped by the cap of 3.
    expect(findRelatedNeighbors(candidate, neighbors)).toEqual([
      memoryId("n2"),
      memoryId("n3"),
      memoryId("n4"),
    ]);
  });

  it("honours the configured lower-band threshold constant", () => {
    expect(RELATED_LINK_COSINE_THRESHOLD).toBeGreaterThan(0.5);
    expect(RELATED_LINK_COSINE_THRESHOLD).toBeLessThan(0.95);
  });
});

describe("insertSalienceMemoryWithNoveltyGate auto-linking (#204, O-P4)", () => {
  function perTextAdapter(): (r: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome> {
    return vi.fn((r: OpenAIEmbeddingRequest) => {
      const text = typeof r.input === "string" ? r.input : "";
      const vector = text.includes("alpha")
        ? Float32Array.from([1, 0, 0])
        : text.includes("beta")
          ? Float32Array.from([0.9, 0.436, 0]) // cosine ~0.9 to alpha => related band
          : Float32Array.from([0, 0, 1]);
      return Promise.resolve({ ok: true as const, value: { vector, modelId: EMBEDDING_MODEL } });
    });
  }

  it("links a novel capture to its in-band neighbour when KEIKO_MEMORY_AUTO_LINK=1", async () => {
    const deps: UiHandlerDeps = {
      ...makeDeps({ embeddingRequest: perTextAdapter() }),
      env: { KEIKO_MEMORY_AUTO_LINK: "1" },
    };
    const vault = makeVault();
    const a = await insertSalienceMemoryWithNoveltyGate(
      deps,
      vault,
      makeRecord("alpha note", "id-alpha"),
    );
    const b = await insertSalienceMemoryWithNoveltyGate(
      deps,
      vault,
      makeRecord("beta note", "id-beta"),
    );
    expect(a.kind).toBe("inserted");
    expect(b.kind).toBe("inserted");
    const edges = vault.listOutgoingEdges(memoryId("id-beta"));
    expect(edges).toHaveLength(1);
    expect(edges[0]?.kind).toBe("related");
    expect(edges[0]?.toMemoryId).toBe(memoryId("id-alpha"));
    // The first capture had no neighbours, so it forms no link.
    expect(vault.listOutgoingEdges(memoryId("id-alpha"))).toEqual([]);
  });

  it("forms no links when the flag is off (default — byte-identical)", async () => {
    const deps = makeDeps({ embeddingRequest: perTextAdapter() });
    const vault = makeVault();
    await insertSalienceMemoryWithNoveltyGate(deps, vault, makeRecord("alpha note", "id-alpha"));
    await insertSalienceMemoryWithNoveltyGate(deps, vault, makeRecord("beta note", "id-beta"));
    expect(vault.listOutgoingEdges(memoryId("id-beta"))).toEqual([]);
  });
});

// Every failure in this module degrades silently by contract: the caller keeps its pre-semantic
// behaviour and never learns that memory stopped being embedded, deduplicated or searchable.
// These lines are the only signal an operator has that semantic memory is not actually running.
describe("memory embedding activity log", () => {
  afterEach(() => {
    resetServerLogger();
  });

  function capture(level: ServerLogThreshold): BufferedServerLogSink {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level }));
    return sink;
  }

  function opsIn(sink: BufferedServerLogSink): readonly string[] {
    return sink.events.map((event) => event.op);
  }

  it("classifies a refused embedding request without reading the provider's message", async () => {
    const deps = makeDeps({
      embeddingRequest: () =>
        Promise.resolve({ ok: false as const, kind: "rate-limited" as const, status: 429 }),
    });
    const sink = capture("info");

    expect(await embedMemoryText(deps, "the user prefers tabs")).toBeNull();

    const [event] = sink.events;
    expect(event?.level).toBe("warn");
    expect(event?.category).toBe("embedding");
    expect(event?.op).toBe("embedding.memory.failed");
    expect(event?.errorKind).toBe("rate-limited");
    expect(event?.status).toBe(429);
    expect(event?.extra).toMatchObject({
      modelId: EMBEDDING_MODEL,
      failureKind: "rate-limited",
    });
    expect(sink.lines().join("\n")).not.toContain("the user prefers tabs");

    const persisted = expectActivityLogProof(
      "embedding.memory.failed.line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(persisted).toMatchObject({ modelId: EMBEDDING_MODEL, failureKind: "rate-limited" });
  });

  it("classifies a thrown transport failure by its code and never by its message", async () => {
    const deps = makeDeps({
      embeddingRequest: () =>
        Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })),
    });
    const sink = capture("info");

    expect(await embedMemoryText(deps, "a durable preference")).toBeNull();

    expect(sink.events[0]?.errorKind).toBe("unknown");
    expect(sink.events[0]?.extra?.failureKind).toBe("ENOTFOUND");
    expect(sink.lines().join("\n")).not.toContain("getaddrinfo");
  });

  it("reduces a 128-character machine token to the registered failure-kind vocabulary", async () => {
    const failureKind = `E${"X".repeat(127)}`;
    const deps = makeDeps({
      embeddingRequest: () =>
        Promise.reject(Object.assign(new Error("secret"), { code: failureKind })),
    });
    const sink = capture("info");

    await expect(embedMemoryText(deps, "a durable preference")).resolves.toBeNull();

    expect(sink.events[0]?.extra?.failureKind).toBe("unknown");
    expect(sink.lines().join("\n")).not.toContain(failureKind);
  });

  it("hashes a non-machine model id without breaking never-throw degradation", async () => {
    const modelId = "Llama Embedding 3.1 8B Instruct";
    const deps = makeDeps({
      modelId,
      embeddingRequest: () => Promise.reject(new Error("provider unavailable")),
    });
    const sink = capture("info");

    await expect(embedMemoryText(deps, "a durable preference")).resolves.toBeNull();

    expect(sink.events[0]?.extra?.modelId).toMatch(/^model-[a-f0-9]{64}$/u);
    expect(sink.lines().join("\n")).not.toContain(modelId);
  });

  it("keeps an unconfigured install at debug and reports the dimensions of a success there too", async () => {
    const unconfigured = makeDeps({ modelId: CHAT_MODEL });
    const configured = makeDeps({ embeddingRequest: okAdapter(8) });

    const atInfo = capture("info");
    expect(await embedMemoryText(unconfigured, "no model here")).toBeNull();
    expect(await embedMemoryText(configured, "a durable preference")).not.toBeNull();
    expect(atInfo.events).toEqual([]);

    const atDebug = capture("debug");
    expect(await embedMemoryText(unconfigured, "no model here")).toBeNull();
    expect(await embedMemoryText(configured, "a durable preference")).not.toBeNull();

    expect(opsIn(atDebug)).toEqual(["embedding.memory.unavailable", "embedding.memory.succeeded"]);
    expect(atDebug.events[0]?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      reason: "no-embedding-capable-model",
      providerCount: 0,
    });
    expect(atDebug.events[1]?.extra).toMatchObject({ dimensions: 8, embeddingKind: "document" });
    expect(typeof atDebug.events[1]?.durationMs).toBe("number");

    const unavailablePersisted = expectActivityLogProof(
      "embedding.memory.unavailable.line",
      formatActivityLogProofLine(atDebug.events[0] ?? {}),
    );
    expect(unavailablePersisted).toMatchObject({
      reason: "no-embedding-capable-model",
      providerCount: 0,
    });

    const succeededPersisted = expectActivityLogProof(
      "embedding.memory.succeeded.line",
      formatActivityLogProofLine(atDebug.events[1] ?? {}),
    );
    expect(succeededPersisted).toMatchObject({ dimensions: 8, embeddingKind: "document" });
  });

  it("names the novelty gate's decision for an insert and for a merge", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const sink = capture("info");

    await insertSalienceMemoryWithNoveltyGate(deps, vault, makeRecord("the user prefers postgres"));
    await insertSalienceMemoryWithNoveltyGate(
      deps,
      vault,
      makeRecord("The user prefers Postgres."),
    );

    const decisions = sink.events.filter((event) => event.op === "memory.capture.novelty-gate");
    expect(decisions.map((event) => event.extra?.outcome)).toEqual(["inserted", "merged"]);
    expect(decisions[0]?.category).toBe("memory");
    expect(decisions[0]?.extra).toMatchObject({
      scopeKind: "user",
      embedded: true,
      neighborCount: 0,
    });
    expect(decisions[1]?.extra).toMatchObject({ neighborCount: 1 });
    // The scoping id and the memory body are the two things this line must never carry.
    expect(sink.lines().join("\n")).not.toContain("local-operator");
    expect(sink.lines().join("\n").toLowerCase()).not.toContain("postgres");

    const persisted = expectActivityLogProof(
      "memory.capture.novelty-gate.line",
      formatActivityLogProofLine(decisions[0] ?? {}),
    );
    expect(persisted).toMatchObject({ outcome: "inserted", scopeKind: "user" });
  });

  it("records that a capture was suppressed as a paraphrase of a refusal, and why", async () => {
    const vDark = Float32Array.from([1, 0, 0, 0]);
    const deps = makeDeps({
      embeddingRequest: () =>
        Promise.resolve({ ok: true as const, value: { vector: vDark, modelId: EMBEDDING_MODEL } }),
    });
    const vault = makeVault();
    const rejected = makeRecord("the user dislikes dark mode", "id-rejected");
    vault.insertMemory({ ...rejected, status: "rejected" });
    vault.upsertEmbedding(rejected.id, {
      provider: memoryEmbeddingProviderIdentity({
        modelId: EMBEDDING_MODEL,
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "redacted",
        timeoutMs: 30_000,
        maxRetries: 2,
        retryBaseDelayMs: 500,
      }),
      modelId: EMBEDDING_MODEL,
      metric: "cosine",
      vector: vDark,
    });
    const sink = capture("info");

    const outcome = await insertSalienceMemoryWithNoveltyGate(
      deps,
      vault,
      makeRecord("dark mode is not for this user", "id-paraphrase"),
    );

    expect(outcome.kind).toBe("suppressed");
    const [decision] = sink.events.filter((event) => event.op === "memory.capture.novelty-gate");
    expect(decision?.extra).toMatchObject({ outcome: "suppressed", embedded: true });
    expect(decision?.extra?.reason).toBe(
      outcome.kind === "suppressed" ? outcome.reason : undefined,
    );
  });

  it("surfaces a vault rejection that the capture path deliberately swallows", async () => {
    const deps = makeDeps();
    const vault = makeVault();
    const stored = insertAccepted(vault, "a durable preference");
    const rejection = Object.assign(new Error("dimension mismatch"), { code: "EDIMENSION" });
    vi.spyOn(vault, "replaceEmbeddingForMemoryBody").mockImplementation(() => {
      throw rejection;
    });
    const sink = capture("info");

    await expect(embedAndStoreMemory(deps, vault, stored.id, stored.body)).resolves.toBeUndefined();

    expect(sink.events).toEqual([
      {
        level: "warn",
        category: "memory",
        op: "memory.embedding.store-rejected",
        correlationId: undefined,
        parentCorrelationId: undefined,
        durationMs: undefined,
        status: undefined,
        errorKind: "unknown",
        extra: { completeness: "complete", failureKind: "EDIMENSION", loss: "none" },
      },
    ]);
    expect(sink.lines().join("\n")).not.toContain("dimension mismatch");

    const persisted = expectActivityLogProof(
      "memory.embedding.store-rejected.line",
      formatActivityLogProofLine(sink.events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ failureKind: "EDIMENSION" });
  });

  it("names the stale-vector invalidation a body edit falls back to when re-embedding fails", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    const vault = makeVault();
    const stored = insertAccepted(vault, "the user prefers tabs");
    vault.upsertEmbedding(stored.id, {
      provider: "openai-compatible:0123456789abcdef",
      modelId: EMBEDDING_MODEL,
      metric: "cosine",
      vector: Float32Array.from([1, 0, 0, 0]),
    });
    vault.updateMemory(stored.id, { body: "the user prefers spaces" }, stored.updatedAt);
    const sink = capture("info");

    await refreshMemoryEmbeddingAfterBodyEdit(deps, vault, stored.id, "the user prefers spaces");

    expect(vault.getEmbedding(stored.id)).toBeUndefined();
    expect(opsIn(sink)).toEqual(["memory.embedding.invalidated"]);
    expect(sink.events[0]?.level).toBe("warn");
    expect(sink.events[0]?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      reason: "no-embedding",
    });

    const persisted = expectActivityLogProof(
      "memory.embedding.invalidated.line",
      formatActivityLogProofLine(sink.events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ reason: "no-embedding" });
  });

  it("surfaces a vault rejection when the stale embedding cannot even be deleted", async () => {
    const deps = makeDeps({ modelId: CHAT_MODEL });
    const vault = makeVault();
    const stored = insertAccepted(vault, "the user prefers tabs");
    vault.upsertEmbedding(stored.id, {
      provider: "openai-compatible:0123456789abcdef",
      modelId: EMBEDDING_MODEL,
      metric: "cosine",
      vector: Float32Array.from([1, 0, 0, 0]),
    });
    vault.updateMemory(stored.id, { body: "the user prefers spaces" }, stored.updatedAt);
    const deletionFailure = Object.assign(new Error("row locked"), { code: "EBUSY" });
    vi.spyOn(vault, "replaceEmbeddingForMemoryBody").mockImplementation(() => {
      throw deletionFailure;
    });
    const sink = capture("info");

    await refreshMemoryEmbeddingAfterBodyEdit(deps, vault, stored.id, "the user prefers spaces");

    expect(opsIn(sink)).toEqual(["memory.embedding.invalidation-failed"]);
    const [failure] = sink.events;
    expect(failure?.level).toBe("warn");
    expect(failure?.category).toBe("memory");
    expect(failure?.extra).toMatchObject({ failureKind: "EBUSY" });
    expect(sink.lines().join("\n")).not.toContain("row locked");

    const persisted = expectActivityLogProof(
      "memory.embedding.invalidation-failed.line",
      formatActivityLogProofLine(failure ?? {}),
    );
    expect(persisted).toMatchObject({ failureKind: "EBUSY" });
  });
});

// Capture keeps an email address or a telephone number public since #4205 L1, so the stored
// sensitivity label no longer keeps such a body off an external embedding provider. The one egress
// rule in requestMemoryEmbedding does, on every path that embeds memory text.
describe("memory embedding egress", () => {
  const IN_TENANT = "http://127.0.0.1:4000/v1";
  const EMAIL_BODY = "The user can be reached at alice@example.com";
  const PHONE_BODY = "The user's desk phone is +49 30 1234 5678";
  const SECRET_BODY = `The user's key is ${["sk-", "abcdefghijklmnopqrstuvwxyz12345"].join("")}`;

  afterEach(() => {
    resetServerLogger();
  });

  function depsAt(baseUrl: string, request = okAdapter(8)): UiHandlerDeps {
    return makeDeps({ config: gatewayConfig(EMBEDDING_MODEL, baseUrl), embeddingRequest: request });
  }

  it.each([
    ["an email address", EMAIL_BODY],
    ["a telephone number", PHONE_BODY],
  ])("keeps a document with %s off an external provider", async (_, body) => {
    const request = okAdapter(8);
    expect(
      await embedMemoryText(depsAt("https://gateway.example.test/v1", request), body),
    ).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("sends the same document to a provider inside the tenant", async () => {
    const request = okAdapter(8);
    expect(await embedMemoryText(depsAt(IN_TENANT, request), EMAIL_BODY)).not.toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([embedAndStoreMemory, refreshMemoryEmbeddingAfterBodyEdit])(
    "screens the complete statement and evidence on %s",
    async (store) => {
      const request = okAdapter(8);
      const deps = depsAt("https://gateway.example.test/v1", request);
      const vault = makeVault();
      const quote = "I use numbered lists.";
      const clean = insertAccepted(vault, "Prefers lists", quote);
      await store(deps, vault, clean.id, clean.body);
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ input: `${clean.body}\n${quote}` }),
      );
      const withheld = insertAccepted(vault, "Uses email", EMAIL_BODY);
      await store(deps, vault, withheld.id, withheld.body);
      expect(request).toHaveBeenCalledOnce();
      expect(vault.getEmbedding(withheld.id)).toBeUndefined();
    },
  );

  it("embeds the statement with the evidence in the novelty gate", async () => {
    const request = okAdapter(8);
    const vault = makeVault();
    const fact = makeRecord("Prefers tables");
    const record = {
      ...fact,
      provenance: { ...fact.provenance, evidenceSpan: "Show my results as tables." },
    };
    await insertSalienceMemoryWithNoveltyGate(
      makeDeps({ embeddingRequest: request }),
      vault,
      record,
    );
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ input: "Prefers tables\nShow my results as tables." }),
    );
  });

  it("sends an ordinary document to an external provider", async () => {
    const request = okAdapter(8);
    const deps = depsAt("https://gateway.example.test/v1", request);
    expect(await embedMemoryText(deps, "The user prefers tables")).not.toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps a secret off every provider, inside the tenant too", async () => {
    const request = okAdapter(8);
    expect(await embedMemoryText(depsAt(IN_TENANT, request), SECRET_BODY)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("stores no embedding for a captured body with an email address", async () => {
    const request = okAdapter(8);
    const vault = makeVault();
    const record = insertAccepted(vault, EMAIL_BODY);
    await embedAndStoreMemory(
      depsAt("https://gateway.example.test/v1", request),
      vault,
      record.id,
      record.body,
    );
    expect(request).not.toHaveBeenCalled();
    expect(vault.getEmbedding(record.id)).toBeUndefined();
  });

  it("keeps an edited body with an email address off an external provider", async () => {
    const request = okAdapter(8);
    const vault = makeVault();
    const record = insertAccepted(vault, EMAIL_BODY);
    const deps = depsAt("https://gateway.example.test/v1", request);
    await refreshMemoryEmbeddingAfterBodyEdit(deps, vault, record.id, record.body);
    expect(request).not.toHaveBeenCalled();
    expect(vault.getEmbedding(record.id)).toBeUndefined();
  });

  it("keeps a learned body with an email address off an external provider", async () => {
    const request = okAdapter(8);
    const vault = makeVault();
    const deps = depsAt("https://gateway.example.test/v1", request);
    await insertSalienceMemoryWithNoveltyGate(deps, vault, makeRecord(EMAIL_BODY, "id-email"));
    expect(request).not.toHaveBeenCalled();
    expect(vault.getEmbedding(memoryId("id-email"))).toBeUndefined();
  });

  it("holds the rule for an embedder composed without server deps, as the CLI backfill does", async () => {
    const request = okAdapter(8);
    const embed = createMemoryEmbedder(
      gatewayConfig(EMBEDDING_MODEL),
      request,
      createBufferedServerLogSink(),
    );
    expect(embed).not.toBeNull();
    expect(await embed?.(EMAIL_BODY, "document")).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("holds the rule for a bound query embedding too", async () => {
    const request = okAdapter(8);
    const deps = depsAt("https://gateway.example.test/v1", request);
    const provider = gatewayConfig(EMBEDDING_MODEL).providers[0];
    if (provider === undefined) throw new Error("fixture has a provider");
    expect(await bindMemoryQueryEmbedding(deps, provider, EMAIL_BODY)()).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("records the refusal body-free at info", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    await embedMemoryText(depsAt("https://gateway.example.test/v1"), EMAIL_BODY);
    await embedMemoryText(depsAt(IN_TENANT), SECRET_BODY);

    expect(sink.events.map((event) => event.extra?.reason)).toEqual([
      "egress-refused-outside-tenant",
      "egress-refused-secret",
    ]);
    expect(sink.lines().join("\n")).not.toContain("alice@example.com");
    const persisted = expectActivityLogProof(
      "embedding.memory.unavailable.line",
      formatActivityLogProofLine(sink.events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ reason: "egress-refused-outside-tenant", providerCount: 1 });
  });
});
