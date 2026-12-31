import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { ServerResponse, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewaySetupEmbeddingChangeResponse } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import type { GatewayReadinessReport } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  ERROR_CODES,
  createDefaultChatCapability,
  createDefaultEmbeddingCapability,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
  type LiteLLMRerankRequest,
  type RerankOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import {
  buildUiHandlerDeps,
  currentGatewayConfig,
  type RuntimeGatewayConfig,
  type UiHandlerDeps,
} from "./deps.js";
import {
  MAX_DISCOVERED_MODELS,
  handleApplyGatewayVerifiedCapabilities,
  handleGatewaySetup,
  normalizeDiscoveryPayloadForSetup,
  parseModelDiscovery,
  persistAdoptedContextWindow,
  persistObservedCitationBehaviour,
  reconcileGatewayContextWindowReadiness,
  reconcileGatewayToolCallingReadiness,
} from "./gateway-setup.js";
import { configuredEmbeddingModelIds } from "./local-knowledge-handlers.js";
import { createServerLogger, getServerLogger, setServerLogger } from "./observability/index.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { stopConfiguredConversationReadiness } from "./gateway-readiness.js";
import type { RouteContext, RouteResult } from "./routes.js";

// Discovery puts EVERY model into the right place — for both gateways. These tests pin the roles a
// LiteLLM-style `/model/info` inventory resolves to (chat, embedding, voice, rerank, unsupported),
// the context-window declarations a vLLM- or OpenAI-compatible proxy publishes, and the one lane
// that used to be reported and then forgotten: a discovered reranker is wired into retrieval after
// the same live probe an embedding model passes.

const VAULT_ENV: Readonly<Record<string, string>> = {
  KEIKO_PROVIDER_CREDENTIALS_KEY: Buffer.alloc(32, 0x21).toString("base64"),
  KEIKO_FIGMA_KEY: Buffer.alloc(32, 0x42).toString("base64"),
};

const tmpDirs: string[] = [];
const handlerDeps: UiHandlerDeps[] = [];

afterEach(async () => {
  vi.useRealTimers();
  resetServerLogger();
  await Promise.all(handlerDeps.splice(0).map(stopConfiguredConversationReadiness));
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(realpathSync(tmpdir()), prefix));
  tmpDirs.push(dir);
  return dir;
}

function ctx(body: unknown): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.complete = true;
  return {
    req,
    res: new ServerResponse(req),
    params: {},
    url: new URL("http://127.0.0.1/api/gateway/setup"),
    correlationId: "corr-discovery-roles",
  };
}

describe("discovery roles", () => {
  it("puts a declared reranker in the rerank lane, never chat or embedding", () => {
    const parsed = normalizeDiscoveryPayloadForSetup({
      data: [
        { model_name: "qwen-chat", model_info: { mode: "chat" } },
        // The "bge" family prefix is what once bound a reranker to every Knowledge Pod.
        { model_name: "bge-reranker-v2-m3", model_info: { mode: "rerank" } },
        { model_name: "cohere-rerank", model_info: { mode: "rerank" } },
      ],
    });
    expect(parsed.chatModelIds).toEqual(["qwen-chat"]);
    expect(parsed.embeddingModelIds).toEqual([]);
    expect(parsed.rerankModelIds).toEqual(["bge-reranker-v2-m3", "cohere-rerank"]);
    // Still REPORTED until setup admits one: the operator sees what Keiko did not configure.
    expect(parsed.unsupportedModels).toEqual([
      { id: "bge-reranker-v2-m3", reason: "rerank" },
      { id: "cohere-rerank", reason: "rerank" },
    ]);
  });

  it.each(["bge-reranker-v2-m3", "jina-reranker-v2-base-multilingual", "rerank-english-v3.0"])(
    "recognises the mode-less rerank-named id %s as a rerank engine, not an embedding or chat model",
    (id) => {
      const parsed = normalizeDiscoveryPayloadForSetup({
        data: [{ id: "qwen-chat" }, { id }],
      });
      expect(parsed.rerankModelIds).toEqual([id]);
      expect(parsed.chatModelIds).toEqual(["qwen-chat"]);
      expect(parsed.embeddingModelIds).toEqual([]);
    },
  );

  it("keeps the sibling embedding models of the same families as embeddings", () => {
    const parsed = normalizeDiscoveryPayloadForSetup({
      data: [{ id: "qwen-chat" }, { id: "bge-m3" }, { id: "jina-embeddings-v3" }],
    });
    expect(parsed.embeddingModelIds).toEqual(["bge-m3", "jina-embeddings-v3"]);
    expect(parsed.rerankModelIds).toBeUndefined();
  });

  it("does not let an explicit chat_completion=false hide a rerank-named id", () => {
    const parsed = normalizeDiscoveryPayloadForSetup({
      data: [
        { id: "qwen-chat" },
        { id: "bge-reranker-large", capabilities: { chat_completion: false } },
      ],
    });
    expect(parsed.rerankModelIds).toEqual(["bge-reranker-large"]);
  });

  it("partitions rerank engines before the discovery cap", () => {
    const chatAliases = Array.from({ length: MAX_DISCOVERED_MODELS + 5 }, (_value, index) => ({
      model_name: `chat-${String(index)}`,
      model_info: { mode: "chat" },
    }));
    const parsed = normalizeDiscoveryPayloadForSetup({
      data: [...chatAliases, { model_name: "late-reranker", model_info: { mode: "rerank" } }],
    });
    expect(parsed.truncated).toBe(true);
    expect(parsed.rerankModelIds).toEqual(["late-reranker"]);
  });

  it("merges load-balanced replicas of one declared reranker into one rerank engine", () => {
    const parsed = normalizeDiscoveryPayloadForSetup({
      data: [
        { model_name: "qwen-chat", model_info: { mode: "chat" } },
        { model_name: "house-reranker", model_info: { mode: "rerank" } },
        { model_name: "house-reranker", model_info: { mode: "rerank" } },
      ],
    });
    expect(parsed.rerankModelIds).toEqual(["house-reranker"]);
    expect(parsed.unsupportedModels).toEqual([{ id: "house-reranker", reason: "rerank" }]);
  });

  it("still refuses a routing alias that mixes a declared reranker with chat", () => {
    const entries = [
      { model_name: "shared-alias", model_info: { mode: "rerank" } },
      { model_name: "shared-alias", model_info: { mode: "chat" } },
    ];
    for (const data of [entries, [...entries].reverse()]) {
      expect(() => parseModelDiscovery({ data })).toThrow();
    }
  });

  it("classifies the whole 15-model LiteLLM inventory into the right lanes", () => {
    const parsed = normalizeDiscoveryPayloadForSetup({ data: litellmInventory() });
    // Chat, in gateway order: declared chat aliases, the mode-less hosted_vllm models and the OCR
    // model that declares nothing (it stays a candidate; the ranking, not discovery, demotes it).
    expect(parsed.chatModelIds).toEqual([
      "gpt-4o",
      "qwen3-235b",
      "hosted-vllm-llama",
      "dotsocr",
      "multi-deployment-alias",
      "gpt-*",
    ]);
    expect(parsed.embeddingModelIds).toEqual(["multilingual-e5-large"]);
    expect(parsed.rerankModelIds).toEqual(["bge-reranker-v2-m3"]);
    expect(parsed.voiceSpeechInputModelIds).toEqual(["whisper-1"]);
    expect(parsed.voiceSpeechOutputModelIds).toEqual(["tts-1"]);
    expect(parsed.unsupportedModels).toEqual([
      { id: "bge-reranker-v2-m3", reason: "rerank" },
      { id: "dall-e-3", reason: "image_generation" },
      { id: "omni-moderation-latest", reason: "moderation" },
    ]);
  });
});

function litellmInventory(): readonly Record<string, unknown>[] {
  return [
    { model_name: "gpt-4o", model_info: { mode: "chat", max_input_tokens: 128_000 } },
    { model_name: "qwen3-235b", model_info: { mode: "chat", max_input_tokens: 131_072 } },
    // hosted_vllm models declare no mode and no window in /model/info.
    { model_name: "hosted-vllm-llama", litellm_params: { model: "hosted_vllm/llama" } },
    { model_name: "dotsocr", litellm_params: { model: "hosted_vllm/dotsocr" } },
    { model_name: "multilingual-e5-large", model_info: { mode: "embedding" } },
    { model_name: "bge-reranker-v2-m3", model_info: { mode: "rerank" } },
    { model_name: "whisper-1", model_info: { mode: "audio_transcription" } },
    { model_name: "tts-1", model_info: { mode: "audio_speech" } },
    { model_name: "dall-e-3", model_info: { mode: "image_generation" } },
    { model_name: "omni-moderation-latest", model_info: { mode: "moderation" } },
    // A multi-deployment alias: two chat deployments behind one name.
    {
      model_name: "multi-deployment-alias",
      model_info: { mode: "chat", max_input_tokens: 64_000 },
    },
    {
      model_name: "multi-deployment-alias",
      model_info: { mode: "chat", max_input_tokens: 32_000 },
    },
    { model_name: "gpt-*", model_info: { mode: "chat" } },
  ];
}

describe("declared context windows", () => {
  function windowOf(item: Record<string, unknown>): number | undefined {
    const parsed = parseModelDiscovery({ data: [{ model_name: "m", ...item }] });
    return parsed.modelMetadata?.m?.contextWindow;
  }

  it("keeps input limits separate from total context and accepts compatible context spellings", () => {
    expect(windowOf({ model_info: { max_input_tokens: 8_192, max_model_len: 32_768 } })).toBe(
      32_768,
    );
    expect(windowOf({ max_model_len: 32_768 })).toBe(32_768);
    expect(windowOf({ context_length: 65_536 })).toBe(65_536);
    expect(windowOf({ context_window: 16_384 })).toBe(16_384);
    // Two total-window declarations intersect independently from the input-only ceiling.
    expect(windowOf({ context_window: 16_384, max_model_len: 32_768 })).toBe(16_384);
    expect(windowOf({ context_window: 16_384, context_length: 65_536 })).toBe(16_384);
  });

  it("reads the nested records LiteLLM uses", () => {
    expect(windowOf({ model_info: { max_model_len: 131_072 } })).toBe(131_072);
    expect(windowOf({ litellm_params: { context_length: 40_960 } })).toBe(40_960);
  });

  it("falls through a null or invalid declaration to the next field", () => {
    expect(windowOf({ model_info: { max_input_tokens: null }, max_model_len: 32_768 })).toBe(
      32_768,
    );
  });

  it.each([0, -1, 1.5, "32768", null, Number.MAX_SAFE_INTEGER + 2])(
    "never accepts %j as a declared window",
    (value) => {
      expect(windowOf({ max_model_len: value })).toBeUndefined();
      expect(windowOf({ context_length: value })).toBeUndefined();
      expect(windowOf({ context_window: value })).toBeUndefined();
    },
  );

  it("declares nothing when the gateway publishes no window at all", () => {
    expect(windowOf({ model_info: { mode: "chat" } })).toBeUndefined();
  });
});

describe("discovery role evidence", () => {
  it("records the role of every discovered alias, body-free", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    parseModelDiscovery({ data: litellmInventory() }, "corr-role-evidence");
    const lines = sink.events.filter(
      (event) => event.op === "gateway.discovery.alias-intersection",
    );
    const roles = lines.map((event) => event.extra?.role);
    expect(new Set(roles)).toEqual(
      new Set(["chat", "embedding", "voice", "rerank", "unsupported"]),
    );
    expect(lines.every((event) => event.correlationId === "corr-role-evidence")).toBe(true);
    const rerank = lines.find((event) => event.extra?.role === "rerank");
    expect(rerank?.extra?.modelIdDigest).toMatch(/^[a-f0-9]{16}$/u);
    expect(JSON.stringify(sink.events)).not.toContain("bge-reranker-v2-m3");
    expectActivityLogProof(
      "gateway.discovery.alias-intersection.line",
      formatActivityLogProofLine(rerank ?? {}),
    );
  });
});

describe("discovery candidate order", () => {
  // Two declared engines (`mode` stated by the gateway) and two whose ROLE Keiko only inferred from
  // the id. Neither the listing order nor the alphabet may decide which one is tried or bound first
  // ahead of what the gateway itself declared.
  const RERANKERS: readonly Record<string, unknown>[] = [
    { model_name: "a-inferred-reranker" },
    { model_name: "z-declared-reranker", model_info: { mode: "rerank" } },
    { model_name: "b-inferred-reranker" },
    { model_name: "m-declared-reranker", model_info: { mode: "rerank" } },
  ];
  const EMBEDDINGS: readonly Record<string, unknown>[] = [
    { model_name: "text-embedding-ada-002" },
    { model_name: "z-house-embed", model_info: { mode: "embedding" } },
    { model_name: "bge-m3" },
    { model_name: "a-house-embed", model_info: { mode: "embedding" } },
  ];
  const CHAT = { model_name: "qwen-chat", model_info: { mode: "chat" } };

  it("orders rerank candidates declared-first, then by id, whatever the listing order", () => {
    const forward = normalizeDiscoveryPayloadForSetup({ data: [CHAT, ...RERANKERS] });
    const reverse = normalizeDiscoveryPayloadForSetup({
      data: [CHAT, ...[...RERANKERS].reverse()],
    });
    const expected = [
      "m-declared-reranker",
      "z-declared-reranker",
      "a-inferred-reranker",
      "b-inferred-reranker",
    ];
    expect(forward.rerankModelIds).toEqual(expected);
    expect(reverse.rerankModelIds).toEqual(expected);
  });

  it("orders embedding candidates declared-first, then by id, whatever the listing order", () => {
    const forward = normalizeDiscoveryPayloadForSetup({ data: [CHAT, ...EMBEDDINGS] });
    const reverse = normalizeDiscoveryPayloadForSetup({
      data: [CHAT, ...[...EMBEDDINGS].reverse()],
    });
    const expected = ["a-house-embed", "z-house-embed", "bge-m3", "text-embedding-ada-002"];
    expect(forward.embeddingModelIds).toEqual(expected);
    expect(reverse.embeddingModelIds).toEqual(expected);
    // The listing itself is not reordered: only the two role lanes carry an order.
    expect(forward.modelIds).toEqual([
      "qwen-chat",
      "text-embedding-ada-002",
      "z-house-embed",
      "bge-m3",
      "a-house-embed",
    ]);
  });

  it.each([
    { title: "declared first", replicas: [{ mode: "rerank" }, {}] },
    { title: "name-inferred first", replicas: [{}, { mode: "rerank" }] },
  ])(
    "merges a declared and a name-inferred replica of one rerank alias as declared ($title)",
    ({ replicas }) => {
      const merged = replicas.map((info) => ({
        model_name: "house-reranker",
        ...(info.mode === undefined ? {} : { model_info: info }),
      }));
      const parsed = normalizeDiscoveryPayloadForSetup({
        data: [CHAT, { model_name: "a-inferred-reranker" }, ...merged],
      });
      // One engine, and it sorts as DECLARED — ahead of the name-inferred "a-inferred-reranker" —
      // in either replica order: the merge must not let the first replica decide.
      expect(parsed.rerankModelIds).toEqual(["house-reranker", "a-inferred-reranker"]);
      expect(parsed.unsupportedModels).toEqual([
        { id: "a-inferred-reranker", reason: "rerank" },
        { id: "house-reranker", reason: "rerank" },
      ]);
    },
  );
});

interface RerankPort {
  readonly requests: LiteLLMRerankRequest[];
  readonly rerankRequest: (request: LiteLLMRerankRequest) => Promise<RerankOutcome>;
}

// What a working engine answers: the document that matches the query verbatim first, then the rest.
// The order is derived from the request itself — the probe owns where its matching document sits,
// and a fixture that restated that position would keep passing after the probe moved it.
function rankedByQuery(request: LiteLLMRerankRequest, wrongOrder = false): RerankOutcome {
  const best = Math.max(0, request.documents.indexOf(request.query));
  const ranked = [best, ...request.documents.map((_document, index) => index)].filter(
    (index, position, all) => all.indexOf(index) === position,
  );
  const order = wrongOrder ? [...ranked].reverse() : ranked;
  return {
    ok: true,
    value: {
      modelId: request.modelId,
      results: order.map((index, rank) => ({ index, relevanceScore: 1 - rank / 10 })),
    },
  };
}

// The provider ranks the document that matches the probe query first — a working reranker.
function answeringRerankPort(): RerankPort {
  return scriptedRerankPort((request) => rankedByQuery(request));
}

function scriptedRerankPort(script: (request: LiteLLMRerankRequest) => RerankOutcome): RerankPort {
  const requests: LiteLLMRerankRequest[] = [];
  return {
    requests,
    rerankRequest: (request): Promise<RerankOutcome> => {
      requests.push(request);
      return Promise.resolve(script(request));
    },
  };
}

interface SetupFixture {
  readonly deps: UiHandlerDeps;
}

async function setupFixture(
  payload: readonly Record<string, unknown>[],
  port: RerankPort,
  env: Readonly<Record<string, string>> = {},
  saved?: Record<string, unknown>,
): Promise<SetupFixture> {
  const uiDir = await tempDir("keiko-rerank-ui-");
  const configPath = saved === undefined ? undefined : join(uiDir, "keiko.config.json");
  if (configPath !== undefined) writeFileSync(configPath, JSON.stringify(saved));
  const deps = buildUiHandlerDeps({
    configPath,
    evidenceDir: await tempDir("keiko-rerank-ev-"),
    env: { ...VAULT_ENV, ...env },
    uiDbPath: join(uiDir, "ui.db"),
    // The REAL classifier drives the roles: stubbing the discovery result would assert the fixture.
    gatewayModelDiscovery: () =>
      Promise.resolve(normalizeDiscoveryPayloadForSetup({ data: payload })),
    gatewayEmbeddingProbe: (_config, ids) => Promise.resolve(ids),
    gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
  });
  handlerDeps.push(deps);
  Object.assign(deps, { rerankRequest: port.rerankRequest });
  return { deps };
}

// Store a configuration the way an earlier setup leaves it: the durable file AND the running view.
// Only the file can prove that a reranker rides the gateway connection (audit of #4464).
function storeGatewayConfig(deps: UiHandlerDeps, raw: Record<string, unknown>): void {
  const storagePath = deps.gatewayConfig?.storagePath;
  if (storagePath === undefined) throw new Error("expected a gateway config store");
  writeFileSync(storagePath, JSON.stringify(raw));
  deps.gatewayConfig?.set(parseGatewayConfig(raw), true);
}

const CHAT_AND_RERANKER: readonly Record<string, unknown>[] = [
  { model_name: "qwen-chat", model_info: { mode: "chat" } },
  { model_name: "house-reranker", model_info: { mode: "rerank" } },
];

describe("Setup verifies the effective reranker before wiring it", () => {
  const savedEndpoint = "https://llm-gateway.example.com/v1";
  const temporaryEndpoint = "https://temporary-reranker.example.invalid/v1";
  const temporaryAlias = "temporary-reranker";
  const temporaryKey = "synthetic-temporary-reranker-key";
  const env = {
    KEIKO_RERANKER_MODEL_ID: temporaryAlias,
    KEIKO_RERANKER_BASE_URL: temporaryEndpoint,
    KEIKO_RERANKER_API_KEY: temporaryKey,
    KEIKO_RERANKER_API_KEY_HEADER_NAME: "X-Api-Key",
    KEIKO_RERANKER_API: "tei",
    KEIKO_RERANKER_TIMEOUT_MS: "1777",
  };

  function submit(deps: UiHandlerDeps): Promise<RouteResult> {
    return handleGatewaySetup(
      ctx({
        baseUrl: savedEndpoint,
        apiKey: "synthetic-shared-gateway-key",
        deploymentNames: ["qwen-chat", "house-reranker"],
      }),
      deps,
    );
  }

  it.each([
    { source: "effective", denied: temporaryAlias, attempted: [temporaryAlias] },
    { source: "durable", denied: "house-reranker", attempted: [temporaryAlias, "house-reranker"] },
  ])(
    "keeps a discovered reranker off when the $source target denies verification",
    async ({ denied, attempted }) => {
      const port = scriptedRerankPort((request) =>
        request.modelId === denied
          ? { ok: false, kind: "proxy-blocked-by-policy" }
          : rankedByQuery(request),
      );
      const { deps } = await setupFixture(CHAT_AND_RERANKER, port, env);
      const result = await submit(deps);
      expect(result).toMatchObject({
        status: 200,
        body: { unsupportedModels: [{ id: "house-reranker", reason: "rerank" }] },
      });
      expect(port.requests.map(({ modelId }) => modelId)).toEqual(attempted);
      expect(port.requests[0]).toMatchObject({
        endpoint: temporaryEndpoint,
        modelId: temporaryAlias,
        api: "tei",
        apiKey: temporaryKey,
        apiKeyHeaderName: "x-api-key",
      });
      expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
      const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
      expect(saved).not.toContain(temporaryKey);
      expect(JSON.parse(saved) as unknown).not.toHaveProperty("reranker");
    },
  );

  it("does not send the setup credential to a different reranker origin", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port, {
      KEIKO_RERANKER_BASE_URL: temporaryEndpoint,
    });
    const result = await submit(deps);
    expect(result).toMatchObject({
      status: 200,
      body: { unsupportedModels: [{ id: "house-reranker", reason: "rerank" }] },
    });
    expect(port.requests).toEqual([]);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
  });

  it("proves both targets and writes only the durable reranker on successful setup and re-save", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port, env);
    expect((await submit(deps)).status).toBe(200);
    expect(port.requests.map(({ endpoint, modelId }) => ({ endpoint, modelId }))).toEqual([
      { endpoint: temporaryEndpoint, modelId: temporaryAlias },
      { endpoint: savedEndpoint, modelId: "house-reranker" },
    ]);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      baseUrl: temporaryEndpoint,
      modelId: temporaryAlias,
      api: "tei",
      apiKey: temporaryKey,
      timeoutMs: 1777,
    });
    expect((await submit(deps)).status).toBe(200);
    expect(port.requests).toHaveLength(2);
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    expect(saved).not.toContain(temporaryAlias);
    expect(saved).not.toContain(temporaryEndpoint);
    expect(saved).not.toContain(temporaryKey);
    expect(JSON.parse(saved) as unknown).toMatchObject({
      reranker: { modelId: "house-reranker", baseUrl: savedEndpoint, timeoutMs: 120000 },
    });
  });
});

describe("Gateway metadata saves keep temporary connection settings in memory", () => {
  const modelId = "qwen-chat";
  const savedReranker = {
    modelId: "house-reranker",
    api: "cohere",
    baseUrl: "https://llm-gateway.example.invalid/v1",
    apiKeyHeaderName: "authorization",
    timeoutMs: 1_000,
  };
  const savedGateway = {
    providers: [
      {
        modelId,
        baseUrl: savedReranker.baseUrl,
        apiKey: "synthetic-metadata-gateway-key",
        capability: createDefaultChatCapability(modelId),
      },
    ],
    reranker: { ...savedReranker, apiKey: "synthetic-metadata-reranker-key" },
  };
  const liveReranker = {
    modelId: "temporary-reranker",
    api: "tei",
    baseUrl: "https://temporary-reranker.example.invalid/v1",
    apiKeyHeaderName: "x-api-key",
    timeoutMs: 7_788,
  };
  const savedEmbedding = {
    modelId: "vectors-secondary",
    baseUrl: "https://vectors.example.invalid/v1",
    apiKeyHeaderName: "authorization",
    endpointStyle: "openai-compatible",
    realtimeAuthMode: "api-key",
  };
  const liveEmbedding = {
    modelId: savedEmbedding.modelId,
    baseUrl: "https://temporary-vectors.example.invalid/v1",
    apiKey: "synthetic-metadata-temporary-vector-key",
    apiKeyHeaderName: "x-api-key",
    endpointStyle: "azure-openai-deployment",
    apiVersion: "2025-01-01-preview",
    realtimeAuthMode: "ephemeral-session",
  };
  const env = {
    KEIKO_RERANKER_MODEL_ID: liveReranker.modelId,
    KEIKO_RERANKER_API: liveReranker.api,
    KEIKO_RERANKER_BASE_URL: liveReranker.baseUrl,
    KEIKO_RERANKER_API_KEY_HEADER_NAME: liveReranker.apiKeyHeaderName,
    KEIKO_RERANKER_TIMEOUT_MS: String(liveReranker.timeoutMs),
    KEIKO_RERANKER_API_KEY: "synthetic-metadata-temporary-key",
    KEIKO_MODEL_VECTORS_SECONDARY_BASE_URL: liveEmbedding.baseUrl,
    KEIKO_MODEL_VECTORS_SECONDARY_API_KEY: liveEmbedding.apiKey,
    KEIKO_MODEL_VECTORS_SECONDARY_API_KEY_HEADER_NAME: liveEmbedding.apiKeyHeaderName,
    KEIKO_MODEL_VECTORS_SECONDARY_ENDPOINT_STYLE: liveEmbedding.endpointStyle,
    KEIKO_MODEL_VECTORS_SECONDARY_API_VERSION: liveEmbedding.apiVersion,
    KEIKO_MODEL_VECTORS_SECONDARY_REALTIME_AUTH_MODE: liveEmbedding.realtimeAuthMode,
  };
  const checkedAt = "2026-08-02T08:00:00.000Z";
  const report: GatewayReadinessReport = {
    modelId,
    checkedAt,
    overallStatus: "ready",
    probes: [{ name: "tool_calling", status: "passed", latencyMs: 0, evidence: "" }],
    verifiedCapabilities: { testedContextTokens: 8192 },
  };

  function liveGateway(deps: UiHandlerDeps): RuntimeGatewayConfig {
    const holder = deps.gatewayConfig;
    if (holder === undefined) throw new Error("Expected a gateway configuration holder.");
    return holder;
  }

  function saveSettings(deps: UiHandlerDeps): Promise<RouteResult> {
    return handleGatewaySetup(ctx({ preserveExisting: true, timeoutMs: 40_000 }), deps);
  }

  async function disableStreaming(deps: UiHandlerDeps): Promise<RouteResult> {
    liveGateway(deps).recordVerifiedCapability(modelId, { streaming: false }, checkedAt);
    return handleApplyGatewayVerifiedCapabilities(
      {
        ...ctx({ fields: { streaming: false } }),
        params: { modelId },
      },
      deps,
    );
  }

  async function sourceFixture(): Promise<UiHandlerDeps> {
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort(), env, {
      ...savedGateway,
      providers: [
        ...savedGateway.providers,
        {
          ...savedEmbedding,
          apiKey: "synthetic-metadata-vector-key",
          capability: createDefaultEmbeddingCapability(savedEmbedding.modelId),
        },
      ],
      retrieval: { embeddingModelId: savedEmbedding.modelId },
    });
    return deps;
  }

  function recordCitation(deps: UiHandlerDeps): void {
    const holder = liveGateway(deps);
    const provider = holder.current()?.providers[0];
    if (provider === undefined) throw new Error("Expected the fixture Chat model.");
    expect(
      persistObservedCitationBehaviour(
        deps,
        modelId,
        "never",
        holder.generation(),
        toolCallingConfigurationFingerprint(provider),
      ),
    ).toBe(true);
  }

  it.each([
    {
      source: "Setup metadata",
      update: async (deps: UiHandlerDeps): Promise<void> => {
        expect((await saveSettings(deps)).status).toBe(200);
      },
      savedChange: { providers: [{ modelId, timeoutMs: 40_000 }] },
    },
    {
      source: "verified capability patch",
      update: async (deps: UiHandlerDeps): Promise<void> => {
        expect((await disableStreaming(deps)).status).toBe(200);
      },
      savedChange: { capabilities: [{ id: modelId, streaming: false }] },
    },
    {
      source: "an adopted context window",
      update: (deps: UiHandlerDeps): void => {
        expect(persistAdoptedContextWindow(deps, modelId, 8192, "metadata-window").state).toBe(
          "adopted",
        );
      },
      savedChange: { capabilities: [{ id: modelId, contextWindow: 8192 }] },
    },
    {
      source: "a verified context window",
      update: (deps: UiHandlerDeps): void => {
        reconcileGatewayContextWindowReadiness(deps, report, liveGateway(deps).generation());
      },
      savedChange: { capabilities: [{ id: modelId, contextWindow: 8192 }] },
    },
    {
      source: "tool-calling readiness",
      update: (deps: UiHandlerDeps): void => {
        reconcileGatewayToolCallingReadiness(deps, report, liveGateway(deps).generation());
      },
      savedChange: { capabilities: [{ id: modelId, toolCalling: true }] },
    },
    {
      source: "a citation observation",
      update: recordCitation,
      savedChange: {
        capabilities: [{ id: modelId, citationBehaviour: "never" }],
      },
    },
  ])("retains the declared connections when saving $source", async ({ update, savedChange }) => {
    const deps = await sourceFixture();
    await update(deps);
    const bytes = readFileSync(liveGateway(deps).storagePath, "utf8");
    const config = JSON.parse(bytes) as {
      providers: { modelId: string }[];
      capabilities: { id: string }[];
    };
    expect({
      providers: config.providers.filter((provider) => provider.modelId === modelId),
      capabilities: config.capabilities.filter((capability) => capability.id === modelId),
    }).toMatchObject(savedChange);
    expect(config).toMatchObject({ reranker: savedReranker });
    const storedEmbedding = config.providers.find(
      (provider) => provider.modelId === savedEmbedding.modelId,
    );
    expect(storedEmbedding).toMatchObject(savedEmbedding);
    expect(storedEmbedding).not.toHaveProperty("apiVersion");
    expect(bytes).not.toContain(env.KEIKO_RERANKER_API_KEY);
    expect(bytes).not.toContain(liveEmbedding.apiKey);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject(liveReranker);
    expect(
      currentGatewayConfig(deps)?.providers.find(
        (provider) => provider.modelId === liveEmbedding.modelId,
      ),
    ).toMatchObject(liveEmbedding);
  });

  const drift = [
    {
      reason: "edited",
      bytes: JSON.stringify({ ...savedGateway, grounding: { maxRerankCandidates: 24 } }),
    },
    { reason: "deleted", bytes: undefined },
    { reason: "invalid", bytes: "{" },
  ];
  it.each(drift)("keeps a $reason durable source intact", async ({ bytes }) => {
    const deps = await sourceFixture();
    const holder = liveGateway(deps);
    const current = holder.current();
    if (bytes === undefined) rmSync(holder.storagePath);
    else writeFileSync(holder.storagePath, bytes);
    expect((await saveSettings(deps)).status).toBe(409);
    expect((await disableStreaming(deps)).status).toBe(409);
    expect(holder.current()).toBe(current);
    expect(holder.verifiedCapability(modelId)?.fields.streaming).toBe(false);
    expect(persistAdoptedContextWindow(deps, modelId, 8192, "metadata-window").state).toBe(
      "adopted",
    );
    expect(holder.current()?.capabilities?.[0]?.contextWindow).toBe(8192);
    expect(
      existsSync(holder.storagePath) ? readFileSync(holder.storagePath, "utf8") : undefined,
    ).toBe(bytes);
  });

  it("keeps metadata writable for a first in-memory configuration without a reranker", async () => {
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort(), env);
    const holder = liveGateway(deps);
    holder.set(parseGatewayConfig({ providers: savedGateway.providers }), true);
    expect(existsSync(holder.storagePath)).toBe(false);
    expect((await saveSettings(deps)).status).toBe(200);
    expect((await disableStreaming(deps)).status).toBe(200);
    const saved = JSON.parse(readFileSync(holder.storagePath, "utf8")) as unknown;
    expect(saved).toMatchObject({
      providers: [{ modelId, timeoutMs: 40_000 }],
      capabilities: [{ id: modelId, streaming: false }],
    });
    expect(saved).not.toHaveProperty("reranker");
  });

  it("retains the declared reranker when its credential is supplied by the environment", async () => {
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort(), env, {
      ...savedGateway,
      reranker: savedReranker,
    });
    expect((await saveSettings(deps)).status).toBe(200);
    const saved = JSON.parse(readFileSync(liveGateway(deps).storagePath, "utf8")) as {
      reranker?: unknown;
    };
    expect(saved.reranker).toEqual(savedReranker);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject(liveReranker);
  });

  it("keeps temporary connection fields out of the first environment-only Gateway save", async () => {
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort(), {
      KEIKO_MODEL_QWEN_CHAT_BASE_URL: savedReranker.baseUrl,
      KEIKO_MODEL_QWEN_CHAT_API_KEY: "synthetic-bootstrapped-credential",
      KEIKO_MODEL_QWEN_CHAT_ENDPOINT_STYLE: liveEmbedding.endpointStyle,
      KEIKO_MODEL_QWEN_CHAT_API_VERSION: liveEmbedding.apiVersion,
    });
    const holder = liveGateway(deps);
    expect(existsSync(holder.storagePath)).toBe(false);
    expect((await saveSettings(deps)).status).toBe(200);
    const saved = JSON.parse(readFileSync(holder.storagePath, "utf8")) as {
      providers: Record<string, unknown>[];
    };
    expect(saved.providers[0]).toMatchObject({ modelId, timeoutMs: 40_000 });
    for (const field of ["baseUrl", "apiKey", "endpointStyle", "apiVersion"])
      expect(saved.providers[0]).not.toHaveProperty(field);
    expect(holder.current()?.providers[0]).toMatchObject({
      baseUrl: savedReranker.baseUrl,
      endpointStyle: liveEmbedding.endpointStyle,
      apiVersion: liveEmbedding.apiVersion,
    });
  });

  it("keeps an alias discovered only at a temporary endpoint in the runtime catalog", async () => {
    const alias = "temporary-discovered-chat";
    const { deps } = await setupFixture(
      [
        { model_name: modelId, model_info: { mode: "chat" } },
        { model_name: alias, model_info: { mode: "chat" } },
      ],
      answeringRerankPort(),
      { KEIKO_MODEL_QWEN_CHAT_BASE_URL: liveEmbedding.baseUrl },
      {
        providers: savedGateway.providers.map((provider) => ({
          ...provider,
          tokenCounter: "litellm",
          catalogOrigin: "discovered",
        })),
      },
    );
    const holder = liveGateway(deps);
    await deps.waitForStartupGatewayCatalog?.();
    expect(
      holder.current()?.providers.find((provider) => provider.modelId === alias),
    ).toMatchObject({
      baseUrl: liveEmbedding.baseUrl,
      apiKeySourceModelId: modelId,
    });
    expect((await saveSettings(deps)).status).toBe(200);
    const bytes = readFileSync(holder.storagePath, "utf8");
    expect(JSON.parse(bytes) as unknown).toMatchObject({
      providers: [{ modelId, baseUrl: savedReranker.baseUrl, timeoutMs: 40_000 }],
    });
    expect(bytes).not.toContain(alias);
    expect(holder.current()?.providers.map((provider) => provider.modelId)).toContain(alias);
    holder.recordVerifiedCapability(alias, { streaming: false }, checkedAt);
    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { streaming: false } }), params: { modelId: alias } },
      deps,
    );
    expect(result.status).toBe(409);
    expect(holder.verifiedCapability(alias)?.fields.streaming).toBe(false);
    expect(readFileSync(holder.storagePath, "utf8")).toBe(bytes);
  });
});

describe("Setup keeps environment connection data separate from gateway declarations", () => {
  const savedEndpoint = "https://declared-gateway.example.invalid/v1";
  const temporaryEndpoint = "https://temporary-gateway.example.invalid/v1";
  const provider = {
    modelId: "qwen-chat",
    baseUrl: savedEndpoint,
    apiKey: "synthetic-declared-gateway-key",
  };

  it("retains the declared reranker when a different provider requires an environment credential", async () => {
    const embedding = "vectors-secondary";
    const port = answeringRerankPort();
    const { deps } = await setupFixture(
      [...CHAT_AND_RERANKER, { model_name: embedding, model_info: { mode: "embedding" } }],
      port,
      {
        KEIKO_MODEL_VECTORS_SECONDARY_API_KEY: "synthetic-secondary-key",
        KEIKO_RERANKER_BASE_URL: temporaryEndpoint,
        KEIKO_RERANKER_API_KEY: "synthetic-temporary-reranker-key",
        KEIKO_RERANKER_MODEL_ID: "temporary-reranker",
      },
      {
        providers: [
          provider,
          {
            modelId: embedding,
            baseUrl: savedEndpoint,
            capability: createDefaultEmbeddingCapability(embedding),
          },
        ],
        reranker: {
          modelId: "house-reranker",
          baseUrl: savedEndpoint,
          apiKey: "synthetic-declared-reranker-key",
        },
      },
    );
    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        deploymentNames: [provider.modelId, embedding, "house-reranker"],
        embeddingModelIds: [embedding],
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    expect(JSON.parse(saved) as unknown).toMatchObject({
      reranker: { modelId: "house-reranker", baseUrl: savedEndpoint },
    });
    expect(saved).not.toContain(temporaryEndpoint);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "temporary-reranker",
      baseUrl: temporaryEndpoint,
    });
    expect(port.requests).toEqual([]);
  });

  it.each([
    { source: "replacement transcription", voice: { voiceSpeechToTextModelId: "new-voice" } },
    {
      source: "added speech output",
      voice: { voiceSpeechOutputModelId: "new-voice", voiceOutputVoiceId: "ash" },
    },
  ])("uses the declared source for $source", async ({ voice }) => {
    const { deps } = await setupFixture(
      CHAT_AND_RERANKER,
      answeringRerankPort(),
      {
        KEIKO_MODEL_AZURE_STT_BASE_URL: temporaryEndpoint,
        KEIKO_MODEL_AZURE_STT_API_VERSION: "2025-09-01-preview",
      },
      {
        providers: [
          provider,
          {
            modelId: "azure-stt",
            baseUrl: savedEndpoint,
            apiKey: "synthetic-declared-voice-key",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: {
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "azure-foundry",
            },
          },
        ],
      },
    );
    expect((await handleGatewaySetup(ctx({ preserveExisting: true, ...voice }), deps)).status).toBe(
      200,
    );
    const bytes = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    const saved = JSON.parse(bytes) as { providers: { modelId: string }[] };
    expect(saved.providers.find(({ modelId }) => modelId === "new-voice")).toMatchObject({
      baseUrl: savedEndpoint,
      apiVersion: "2025-03-01-preview",
      endpointStyle: "azure-openai-deployment",
    });
    expect(bytes).not.toContain(temporaryEndpoint);
    expect(
      currentGatewayConfig(deps)?.providers.find(({ modelId }) => modelId === "new-voice")?.baseUrl,
    ).toBe(savedEndpoint);
  });
});

it("keeps an environment-only audio credential bound to its original deployment", async () => {
  const { deps } = await setupFixture(
    CHAT_AND_RERANKER,
    answeringRerankPort(),
    { KEIKO_MODEL_AZURE_STT_API_KEY: "synthetic-environment-only-audio" },
    {
      providers: [
        {
          modelId: "qwen-chat",
          baseUrl: "https://declared-gateway.example.invalid/v1",
          apiKey: "synthetic-declared-gateway-key",
        },
        {
          modelId: "azure-stt",
          baseUrl: "https://declared-audio.example.invalid/v1",
          endpointStyle: "azure-openai-deployment",
          apiVersion: "2025-03-01-preview",
          capability: {
            kind: "voice",
            supportsSpeechInput: true,
            voiceProviderLocality: "azure-foundry",
          },
        },
      ],
    },
  );
  const storagePath = deps.gatewayConfig?.storagePath ?? "";
  const before = readFileSync(storagePath, "utf8");
  const result = await handleGatewaySetup(
    ctx({ preserveExisting: true, voiceSpeechToTextModelId: "another-stt" }),
    deps,
  );
  expect(result.status).toBe(400);
  expect(readFileSync(storagePath, "utf8")).toBe(before);
  expect(currentGatewayConfig(deps)?.providers.some(({ modelId }) => modelId === "azure-stt")).toBe(
    true,
  );
});

describe("reranker wiring from discovery", () => {
  it("wires a discovered reranker that passes the live two-document probe", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = currentGatewayConfig(deps);
    expect(config?.reranker).toMatchObject({
      modelId: "house-reranker",
      baseUrl: "https://llm-gateway.example.com/v1",
      apiKey: "example-secret-token",
    });
    // The very two-document request readiness sends: the matching document ranks first.
    expect(port.requests).toHaveLength(1);
    expect(port.requests[0]).toMatchObject({
      modelId: "house-reranker",
      endpoint: "https://llm-gateway.example.com/v1",
      // The matching document is NOT first, so an engine answering in input order cannot pass.
      documents: ["unrelated beta", "alpha readiness match"],
      topN: 2,
    });
    // The reranker is not a chat or embedding provider, and it is no longer "unsupported".
    expect(config?.providers.map((provider) => provider.modelId)).toEqual(["qwen-chat"]);
    expect(result.body).not.toHaveProperty("unsupportedModels");
    expect(result.body).toMatchObject({
      config: { reranker: { modelId: "house-reranker" } },
    });
  });

  it.each([
    { model: "house-quality", info: { mode: "rerank" } },
    { model: "bge-reranker-house", info: {} },
  ])(
    "wires the named reranker $model without offering it as chat or embedding",
    async ({ model, info }) => {
      const port = answeringRerankPort();
      const { deps } = await setupFixture(
        [
          { model_name: "qwen-chat", model_info: { mode: "chat" } },
          { model_name: "bge-m3", model_info: { mode: "embedding" } },
          { model_name: model, model_info: info },
        ],
        port,
      );

      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["qwen-chat", "bge-m3", model],
        }),
        deps,
      );

      expect(result.status).toBe(200);
      const config = currentGatewayConfig(deps);
      expect(config?.reranker?.modelId).toBe(model);
      expect(config?.providers.map((provider) => provider.modelId)).toEqual([
        "qwen-chat",
        "bge-m3",
      ]);
      expect(configuredEmbeddingModelIds(config)).toEqual(["bge-m3"]);
      expect(port.requests.map((request) => request.modelId)).toEqual([model]);
    },
  );

  it("probes declared named rerankers before inferred ones and stays within the submitted list", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(
      [
        { model_name: "qwen-chat", model_info: { mode: "chat" } },
        { model_name: "a-inferred-reranker" },
        { model_name: "z-house-quality", model_info: { mode: "rerank" } },
        { model_name: "a-unselected-reranker", model_info: { mode: "rerank" } },
      ],
      port,
    );

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        deploymentNames: ["qwen-chat", "a-inferred-reranker", "z-house-quality"],
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(port.requests.map((request) => request.modelId)).toEqual(["z-house-quality"]);
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "a-inferred-reranker", reason: "rerank" }],
    });
  });

  it.each([
    { info: { mode: "chat" }, assertedEmbedding: false, role: "chat" },
    { info: { mode: "embedding" }, assertedEmbedding: false, role: "embedding" },
    { info: {}, assertedEmbedding: true, role: "embedding" },
    { info: { mode: "rerank" }, assertedEmbedding: true, role: "rerank" },
  ])(
    "uses the declared $role role before a name inference",
    async ({ info, assertedEmbedding, role }) => {
      const model = "house-reranker";
      const { deps } = await setupFixture(
        [
          { model_name: "qwen-chat", model_info: { mode: "chat" } },
          { model_name: model, model_info: info },
        ],
        answeringRerankPort(),
      );

      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["qwen-chat", model],
          ...(assertedEmbedding ? { embeddingModelIds: [model] } : {}),
        }),
        deps,
      );

      expect(result.status).toBe(200);
      const config = currentGatewayConfig(deps);
      const configuredRole =
        config?.reranker?.modelId === model
          ? "rerank"
          : config?.capabilities?.find(({ id }) => id === model)?.kind;
      expect(configuredRole).toBe(role);
    },
  );

  it("keeps a named alias with mixed reranker and chat replicas out of both roles", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(
      [...CHAT_AND_RERANKER, { model_name: "house-reranker", model_info: { mode: "chat" } }],
      port,
    );

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        deploymentNames: ["qwen-chat", "house-reranker"],
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(port.requests).toHaveLength(0);
    expect(currentGatewayConfig(deps)?.providers.map(({ modelId }) => modelId)).toEqual([
      "qwen-chat",
    ]);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "house-reranker", reason: "not-chat-capable" }],
    });
  });

  it("keeps a named reranker out of chat after a correctly ordered probe with tied scores", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const port = scriptedRerankPort((request) => {
      const ranked = rankedByQuery(request);
      if (!ranked.ok) return ranked;
      return {
        ok: true,
        value: {
          ...ranked.value,
          results: ranked.value.results.map(({ index }) => ({ index, relevanceScore: 0.6 })),
        },
      };
    });
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        deploymentNames: ["qwen-chat", "house-reranker"],
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(port.requests.map((request) => request.modelId)).toEqual(["house-reranker"]);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    expect(currentGatewayConfig(deps)?.providers.map((provider) => provider.modelId)).toEqual([
      "qwen-chat",
    ]);
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "house-reranker", reason: "rerank" }],
    });
    const events = sink.events.filter((event) => event.op === "gateway.reranker.setup.resolved");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId: "corr-discovery-roles",
      extra: { outcome: "probe-failed", candidateCount: 1, probedCount: 1 },
    });
    expect(JSON.stringify(events)).not.toContain("house-reranker");
    expect(JSON.stringify(events)).not.toContain("alpha readiness match");
  });

  it("seals the wired reranker credential like every provider key", async () => {
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    const storagePath = deps.gatewayConfig?.storagePath;
    if (storagePath === undefined) throw new Error("expected a gateway config store");
    const persisted = readFileSync(storagePath, "utf8");
    expect(persisted).not.toContain("example-secret-token");
    const block = (JSON.parse(persisted) as { reranker?: Record<string, unknown> }).reranker;
    expect(block).toMatchObject({ modelId: "house-reranker" });
    expect(block).toHaveProperty("apiKeySecretRef");
    expect(block).not.toHaveProperty("apiKey");
    // The proof that it rides the verified connection survives the save, for a team export.
    expect(block).toMatchObject({ credentialOrigin: "gateway-connection" });
  });

  it("does not wire a reranker that answers but ranks the wrong document first", async () => {
    const port = scriptedRerankPort((request) => rankedByQuery(request, true));
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "house-reranker", reason: "rerank" }],
    });
  });

  it("leaves retrieval reranking off when the endpoint refuses the probe", async () => {
    const port = scriptedRerankPort(() => ({ ok: false, kind: "unsupported-model" }));
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "house-reranker", reason: "rerank" }],
    });
  });

  it("never replaces or even probes when the operator already owns a reranker", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "qwen-chat",
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "old-token",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        reranker: {
          modelId: "operator-reranker",
          baseUrl: "https://rerank.example.com",
          apiKey: "operator-rerank-token",
          timeoutMs: 10_000,
        },
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "operator-reranker",
      apiKey: "operator-rerank-token",
    });
    expect(port.requests).toHaveLength(0);
    // The discovered engine is reported, not configured.
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "house-reranker", reason: "rerank" }],
    });
  });

  it("makes a wired reranker follow a gateway credential rotation, like every shared provider", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const first = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "first-token" }),
      deps,
    );
    expect(first.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker?.apiKey).toBe("first-token");

    const rotated = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "rotated-token" }),
      deps,
    );

    expect(rotated.status).toBe(200);
    // Left behind, the reranker would keep sending the dead token and silently degrade retrieval.
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "house-reranker",
      apiKey: "rotated-token",
      credentialOrigin: "gateway-connection",
    });
    // Already wired: the second run neither probes nor replaces it.
    expect(port.requests).toHaveLength(1);
  });

  it("probes a shared reranker whose stored address differs from the submitted base, though both normalize alike", async () => {
    // Review finding on PR #4464: `.../v1` and `.../v1/chat/completions` compare equal as a base
    // identity, but the rerank request appends `/rerank` to the stored string, so they reach
    // different endpoints. Only a byte-identical base may skip the probe.
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const stored = "https://llm-gateway.example.com/v1/chat/completions";
    storeGatewayConfig(deps, {
      providers: [{ modelId: "qwen-chat", baseUrl: stored, apiKey: "token" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      reranker: { modelId: "house-reranker", baseUrl: stored, apiKey: "token" },
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(port.requests.length).toBeGreaterThan(0);
  });

  it("marks a reranker that shares the gateway credential, also one saved before the mark", async () => {
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    storeGatewayConfig(deps, {
      providers: [
        { modelId: "qwen-chat", baseUrl: "https://llm-gateway.example.com/v1", apiKey: "token" },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      reranker: {
        modelId: "house-reranker",
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "token",
      },
    });
    await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "token" }),
      deps,
    );
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "house-reranker",
      credentialOrigin: "gateway-connection",
    });
  });

  it("never marks a reranker with its own key on the gateway's address and header", async () => {
    // Review finding on PR #4464: a team export handed the gateway token to every reranker on the
    // gateway's address and header, also one the operator gave its own key.
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    storeGatewayConfig(deps, {
      providers: [
        { modelId: "qwen-chat", baseUrl: "https://llm-gateway.example.com/v1", apiKey: "token" },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      reranker: {
        modelId: "operator-reranker",
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "operator-rerank-token",
        // A mark written by hand proves nothing: setup compares the credential itself.
        credentialOrigin: "gateway-connection",
      },
    });
    await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "token" }),
      deps,
    );
    const reranker = currentGatewayConfig(deps)?.reranker;
    expect(reranker).toMatchObject({
      modelId: "operator-reranker",
      apiKey: "operator-rerank-token",
    });
    expect(reranker).not.toHaveProperty("credentialOrigin");
  });

  it("never moves a reranker with its own connection onto the gateway's new credential", async () => {
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    storeGatewayConfig(deps, {
      providers: [
        {
          modelId: "qwen-chat",
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "old-token",
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      reranker: {
        modelId: "operator-reranker",
        baseUrl: "https://rerank.example.com",
        apiKey: "operator-rerank-token",
      },
    });
    await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "rotated-token" }),
      deps,
    );
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      baseUrl: "https://rerank.example.com",
      apiKey: "operator-rerank-token",
    });
  });

  it("wires the first candidate that ranks and stops probing", async () => {
    const port = scriptedRerankPort((request) =>
      request.modelId === "second-reranker"
        ? rankedByQuery(request)
        : { ok: false, kind: "transport" },
    );
    const { deps } = await setupFixture(
      [
        { model_name: "qwen-chat", model_info: { mode: "chat" } },
        { model_name: "first-reranker", model_info: { mode: "rerank" } },
        { model_name: "second-reranker", model_info: { mode: "rerank" } },
        { model_name: "third-reranker", model_info: { mode: "rerank" } },
      ],
      port,
    );
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker?.modelId).toBe("second-reranker");
    expect(port.requests.map((request) => request.modelId)).toEqual([
      "first-reranker",
      "second-reranker",
    ]);
    // Only the engines Keiko did not configure remain in the report.
    expect(result.body).toMatchObject({
      unsupportedModels: [
        { id: "first-reranker", reason: "rerank" },
        { id: "third-reranker", reason: "rerank" },
      ],
    });
  });

  it("bounds the probes so a gateway with many rerank aliases cannot stretch setup", async () => {
    const port = scriptedRerankPort(() => ({ ok: false, kind: "transport" }));
    const { deps } = await setupFixture(
      [
        { model_name: "qwen-chat", model_info: { mode: "chat" } },
        ...Array.from({ length: 8 }, (_value, index) => ({
          model_name: `reranker-${String(index)}`,
          model_info: { mode: "rerank" },
        })),
      ],
      port,
    );
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(port.requests).toHaveLength(3);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
  });

  it("does not wire an engine that answers in input order without ranking anything", async () => {
    // The pass condition must not be reachable by an engine that ignores the query: with the
    // matching document at index 0, "first in, first out" and a zero-score answer looked exactly
    // like a working reranker.
    const port = scriptedRerankPort((request) => ({
      ok: true,
      value: {
        modelId: request.modelId,
        results: request.documents.map((_document, index) => ({ index })),
      },
    }));
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(port.requests).toHaveLength(1);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "house-reranker", reason: "rerank" }],
    });
  });

  it("does not probe at all when discovery found no reranker", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(
      [{ model_name: "qwen-chat", model_info: { mode: "chat" } }],
      port,
    );
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(port.requests).toHaveLength(0);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
  });

  it.each([
    { outcome: "wired", makePort: (): RerankPort => answeringRerankPort() },
    {
      outcome: "probe-failed",
      makePort: (): RerankPort => scriptedRerankPort(() => ({ ok: false, kind: "transport" })),
    },
  ] as const)(
    "leaves one body-free activity line when the outcome is $outcome",
    async ({ outcome, makePort }) => {
      const probedCount = 1;
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const { deps } = await setupFixture(CHAT_AND_RERANKER, makePort());
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      const lines = sink.events.filter((event) => event.op === "gateway.reranker.setup.resolved");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        correlationId: "corr-discovery-roles",
        extra: { outcome, candidateCount: 1, probedCount, completeness: "complete", loss: "none" },
      });
      expect(JSON.stringify(sink.events)).not.toContain("house-reranker");
      expect(JSON.stringify(sink.events)).not.toContain("example-secret-token");
      expectActivityLogProof(
        "gateway.reranker.setup.resolved.line",
        formatActivityLogProofLine(lines[0] ?? {}),
      );
    },
  );

  it("records kept-existing when the operator's reranker blocks the wiring", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "qwen-chat",
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "old-token",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        reranker: {
          modelId: "operator-reranker",
          baseUrl: "https://rerank.example.com",
          apiKey: "operator-rerank-token",
        },
      }),
      true,
    );
    await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    const lines = sink.events.filter((event) => event.op === "gateway.reranker.setup.resolved");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.extra).toMatchObject({ outcome: "kept-existing", probedCount: 0 });
  });
});

const GATEWAY_A = "https://gw-a.example.com/v1";
const GATEWAY_B = "https://gw-b.example.com/v1";
const CHAT_ONLY: readonly Record<string, unknown>[] = [
  { model_name: "qwen-chat", model_info: { mode: "chat" } },
];

// What discovery lists from now on — the gateway the operator moved to hosts other engines.
function listInventory(deps: UiHandlerDeps, payload: readonly Record<string, unknown>[]): void {
  Object.assign(deps, {
    gatewayModelDiscovery: () =>
      Promise.resolve(normalizeDiscoveryPayloadForSetup({ data: payload })),
  });
}

// The chat smoke test refuses every candidate URL the predicate names.
function refuseChatAt(deps: UiHandlerDeps, refuses: (baseUrl: string) => boolean): void {
  const tester: NonNullable<UiHandlerDeps["gatewaySetupTester"]> = (config, modelIds) =>
    config.providers.some((provider) => refuses(provider.baseUrl))
      ? Promise.reject(new Error("chat smoke refused"))
      : Promise.resolve(modelIds);
  Object.assign(deps, { gatewaySetupTester: tester });
}

function captureDiagnostics(deps: UiHandlerDeps): ServerDiagnosticRecord[] {
  const records: ServerDiagnosticRecord[] = [];
  Object.assign(deps, {
    diagnostics: {
      record: (record: ServerDiagnosticRecord): void => {
        records.push(record);
      },
    },
  });
  return records;
}

function setupAt(
  deps: UiHandlerDeps,
  baseUrl: string,
  apiKey: string,
): ReturnType<typeof handleGatewaySetup> {
  return handleGatewaySetup(ctx({ baseUrl, apiKey }), deps);
}

function resolutionLines(
  sink: ReturnType<typeof createBufferedServerLogSink>,
): ReturnType<typeof createBufferedServerLogSink>["events"] {
  return sink.events.filter((event) => event.op === "gateway.reranker.setup.resolved");
}

function infoSink(): ReturnType<typeof createBufferedServerLogSink> {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  return sink;
}

describe("reranker resolution is decided at commit", () => {
  it("emits one resolution for a request whose first candidate URL was refused", async () => {
    const sink = infoSink();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    // The bare host is tried first, then `<host>/v1`: two admission attempts, one commit.
    refuseChatAt(deps, (baseUrl) => !baseUrl.endsWith("/v1"));
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    const lines = resolutionLines(sink);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.extra).toMatchObject({ outcome: "wired", candidateCount: 1, probedCount: 1 });
  });

  it("emits one resolution when a temporary provider failure defers the chat admission", async () => {
    const sink = infoSink();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    // Every candidate URL is rate-limited: the setup is kept, chat unverified, and committed once.
    Object.assign(deps, {
      gatewaySetupTester: () =>
        Promise.reject(Object.assign(new Error("rate limited"), { code: ERROR_CODES.RATE_LIMIT })),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker?.modelId).toBe("house-reranker");
    expect(resolutionLines(sink)).toHaveLength(1);
  });

  it("emits nothing for a reranker whose setup never committed", async () => {
    const sink = infoSink();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    refuseChatAt(deps, () => true);
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(502);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    expect(resolutionLines(sink)).toHaveLength(0);
  });
});

describe("a failed reranker probe is loud", () => {
  it("logs probe-failed at warn and leaves one body-free diagnostic", async () => {
    const sink = infoSink();
    const port = scriptedRerankPort(() => ({ ok: false, kind: "unsupported-model" }));
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const records = captureDiagnostics(deps);
    const result = await setupAt(deps, GATEWAY_A, "example-secret-token");
    expect(result.status).toBe(200);
    const lines = resolutionLines(sink);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", extra: { outcome: "probe-failed" } });
    const failed = records.filter((record) => record.source === "gateway.setup.reranker-probe");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      operation: "POST /api/gateway/setup",
      correlationId: "corr-discovery-roles",
      code: "GATEWAY_RERANKER_PROBE_FAILED",
    });
    expect(JSON.stringify(failed)).not.toContain("house-reranker");
    expect(JSON.stringify(failed)).not.toContain("example-secret-token");
  });

  it("keeps a wired reranker at info with no probe diagnostic", async () => {
    const sink = infoSink();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    const records = captureDiagnostics(deps);
    await setupAt(deps, GATEWAY_A, "example-secret-token");
    expect(resolutionLines(sink)[0]).toMatchObject({ level: "info", extra: { outcome: "wired" } });
    expect(records.filter((record) => record.source === "gateway.setup.reranker-probe")).toEqual(
      [],
    );
  });

  it("treats a probe that throws as not admitted, reports it, and still completes the setup", async () => {
    const sink = infoSink();
    // The rerank facade logs its own outcome through `.log`; a logger that throws there is a probe
    // that rejects rather than answers — the branch the transport-level catch never reaches.
    const real = getServerLogger();
    setServerLogger({
      ...real,
      log: (level, source) => {
        const event = typeof source === "function" ? source() : source;
        if (event.op === "search.rerank.completed") {
          throw new Error("rerank outcome line could not be written");
        }
        real.log(level, source);
      },
    });
    const { deps } = await setupFixture(CHAT_AND_RERANKER, answeringRerankPort());
    const records = captureDiagnostics(deps);
    const result = await setupAt(deps, GATEWAY_A, "example-secret-token");
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    const thrown = records.filter(
      (record) => record.source === "gateway.setup.reranker-probe" && record.errorClass === "Error",
    );
    expect(thrown).toHaveLength(1);
    expect(resolutionLines(sink)[0]?.extra).toMatchObject({ outcome: "probe-failed" });
  });
});

// A reranker the gateway hosts answers only on the endpoints that host it.
function rerankerHostedAt(...endpoints: readonly string[]): RerankPort {
  return scriptedRerankPort((request) =>
    endpoints.includes(request.endpoint)
      ? rankedByQuery(request)
      : { ok: false, kind: "unsupported-model" },
  );
}

describe("a wired reranker follows the gateway to a new endpoint", () => {
  it("re-probes it on the new connection and keeps it when that gateway hosts it too", async () => {
    const sink = infoSink();
    const port = rerankerHostedAt(GATEWAY_A, GATEWAY_B);
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    expect((await setupAt(deps, GATEWAY_A, "token-a")).status).toBe(200);
    listInventory(deps, CHAT_ONLY);

    const moved = await setupAt(deps, GATEWAY_B, "token-b");

    expect(moved.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "house-reranker",
      baseUrl: GATEWAY_B,
      apiKey: "token-b",
    });
    expect(port.requests.map((request) => request.endpoint)).toEqual([GATEWAY_A, GATEWAY_B]);
    expect(resolutionLines(sink).map((line) => line.extra)).toMatchObject([
      { outcome: "wired" },
      { outcome: "kept-existing", candidateCount: 0, probedCount: 1 },
    ]);
  });

  it("drops it when the new gateway does not host it, instead of pointing it at a dead route", async () => {
    const sink = infoSink();
    const port = rerankerHostedAt(GATEWAY_A);
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    expect((await setupAt(deps, GATEWAY_A, "token-a")).status).toBe(200);
    listInventory(deps, CHAT_ONLY);

    const moved = await setupAt(deps, GATEWAY_B, "token-b");

    expect(moved.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    const line = resolutionLines(sink).at(-1);
    expect(line).toMatchObject({
      level: "warn",
      extra: { outcome: "probe-failed", candidateCount: 0, probedCount: 1 },
    });
  });

  it("lets discovery on the new gateway decide when the carried-over reranker fails", async () => {
    const sink = infoSink();
    const port = scriptedRerankPort((request) =>
      request.endpoint === GATEWAY_A || request.modelId === "backup-reranker"
        ? rankedByQuery(request)
        : { ok: false, kind: "unsupported-model" },
    );
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    expect((await setupAt(deps, GATEWAY_A, "token-a")).status).toBe(200);
    listInventory(deps, [
      ...CHAT_ONLY,
      { model_name: "backup-reranker", model_info: { mode: "rerank" } },
    ]);

    const moved = await setupAt(deps, GATEWAY_B, "token-b");

    expect(moved.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "backup-reranker",
      baseUrl: GATEWAY_B,
    });
    expect(resolutionLines(sink).at(-1)?.extra).toMatchObject({
      outcome: "wired",
      candidateCount: 1,
      probedCount: 2,
    });
  });

  it("never re-probes a reranker with its own connection, moved gateway or not", async () => {
    const port = rerankerHostedAt(GATEWAY_A, GATEWAY_B);
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [{ modelId: "qwen-chat", baseUrl: GATEWAY_A, apiKey: "token-a" }],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        reranker: {
          modelId: "operator-reranker",
          baseUrl: "https://rerank.example.com",
          apiKey: "operator-rerank-token",
        },
      }),
      true,
    );
    expect((await setupAt(deps, GATEWAY_B, "token-b")).status).toBe(200);
    expect(port.requests).toHaveLength(0);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "operator-reranker",
      baseUrl: "https://rerank.example.com",
    });
  });
});

describe("a stored reranker is owned even when only the durable file names it", () => {
  it("keeps it through a rewrite and neither probes nor replaces it", async () => {
    const port = answeringRerankPort();
    const { deps } = await setupFixture(CHAT_AND_RERANKER, port);
    const storagePath = deps.gatewayConfig?.storagePath;
    if (storagePath === undefined) throw new Error("expected a gateway config store");
    const provider = { modelId: "qwen-chat", baseUrl: GATEWAY_A, apiKey: "token-a" };
    const circuitBreaker = { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 };
    // The durable file holds the reranker; the runtime view (an env override, a hot config) does not.
    writeFileSync(
      storagePath,
      JSON.stringify({
        providers: [provider],
        circuitBreaker,
        reranker: {
          modelId: "operator-reranker",
          baseUrl: "https://rerank.example.com",
          apiKey: "operator-rerank-token",
        },
      }),
    );
    deps.gatewayConfig?.set(parseGatewayConfig({ providers: [provider], circuitBreaker }), true);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();

    const result = await setupAt(deps, GATEWAY_A, "token-a2");

    expect(result.status).toBe(200);
    expect(port.requests).toHaveLength(0);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({
      modelId: "operator-reranker",
      apiKey: "operator-rerank-token",
    });
  });
});

describe("the probe budget of one setup request", () => {
  it("is shared by every engine and every candidate URL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Each probe "takes" its full 30 s deadline: an unreachable endpoint. Without a shared budget a
    // gateway listing many rerank aliases held the setup response for 3 x 30 s per candidate URL.
    const port = scriptedRerankPort(() => {
      vi.advanceTimersByTime(30_000);
      return { ok: false, kind: "timeout" };
    });
    const { deps } = await setupFixture(
      [
        ...CHAT_ONLY,
        ...Array.from({ length: 6 }, (_value, index) => ({
          model_name: `reranker-${String(index)}`,
          model_info: { mode: "rerank" },
        })),
      ],
      port,
    );
    refuseChatAt(deps, (baseUrl) => !baseUrl.endsWith("/v1"));
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    // 30 s + 30 s of a 45 s budget: the second probe is still admitted (with the 15 s left), the
    // third — on this URL or the next — is not.
    expect(port.requests).toHaveLength(2);
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
  });
});

describe("a reranker stored as an embedding model", () => {
  // The field incident's stored state: the gateway declared `mode: "rerank"`, an old build filed
  // the endpoint as an embedding model, and every Settings save kept it there.
  function storeRerankerAsEmbedding(deps: UiHandlerDeps): void {
    const raw = (modelId: string, capability: unknown): Record<string, unknown> => ({
      modelId,
      baseUrl: GATEWAY_A,
      apiKey: "old-token",
      capability,
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          raw("qwen-chat", createDefaultChatCapability("qwen-chat")),
          raw("bge-reranker-v2-m3", createDefaultEmbeddingCapability("bge-reranker-v2-m3")),
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );
  }

  async function approveReclassification(deps: UiHandlerDeps): Promise<RouteResult> {
    const body = { preserveExisting: true, apiKey: "rotated-token" };
    const previous = currentGatewayConfig(deps);
    const preview = await handleGatewaySetup(ctx(body), deps);
    expect(preview.status).toBe(202);
    const { embeddingChange } = preview.body as GatewaySetupEmbeddingChangeResponse;
    expect(embeddingChange).toMatchObject({ fromModelId: "bge-reranker-v2-m3", toModelId: null });
    expect(currentGatewayConfig(deps)).toBe(previous);
    return handleGatewaySetup(
      ctx({
        ...body,
        embeddingSelection: { action: "confirm", revision: embeddingChange.revision },
      }),
      deps,
    );
  }

  it("re-classifies it as a reranker on a preserve-mode save and wires it after the probe", async () => {
    const { deps } = await setupFixture(CHAT_ONLY, rerankerHostedAt(GATEWAY_A));
    storeRerankerAsEmbedding(deps);

    const result = await approveReclassification(deps);

    expect(result.status).toBe(200);
    const config = currentGatewayConfig(deps);
    expect(config?.capabilities?.filter((capability) => capability.kind === "embedding")).toEqual(
      [],
    );
    expect(config?.providers.map((provider) => provider.modelId)).toEqual(["qwen-chat"]);
    expect(config?.reranker).toMatchObject({
      modelId: "bge-reranker-v2-m3",
      baseUrl: GATEWAY_A,
      apiKey: "rotated-token",
    });
    expect(result.body).not.toHaveProperty("unverifiedEmbeddingModelIds");
    expect(result.body).not.toHaveProperty("droppedEmbeddingModelIds");
  });

  it("leaves it unconfigured, and reported, when the probe refuses it", async () => {
    const { deps } = await setupFixture(CHAT_ONLY, rerankerHostedAt());
    storeRerankerAsEmbedding(deps);

    const result = await approveReclassification(deps);

    expect(result.status).toBe(200);
    const config = currentGatewayConfig(deps);
    expect(config?.providers.map((provider) => provider.modelId)).toEqual(["qwen-chat"]);
    expect(config?.reranker).toBeUndefined();
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "bge-reranker-v2-m3", reason: "rerank" }],
    });
  });
});

describe("the default embedding model", () => {
  const ADA = { model_name: "text-embedding-ada-002" };
  const BGE = { model_name: "bge-m3" };

  it("stays the stored one when a later discovery lists another model first", async () => {
    const { deps } = await setupFixture([...CHAT_ONLY, ADA], answeringRerankPort());
    expect((await setupAt(deps, GATEWAY_A, "token-a")).status).toBe(200);
    expect(configuredEmbeddingModelIds(currentGatewayConfig(deps))).toEqual([
      "text-embedding-ada-002",
    ]);

    // The gateway grows a second embedding engine that sorts (and lists) ahead of the first.
    listInventory(deps, [...CHAT_ONLY, BGE, ADA]);
    expect((await setupAt(deps, GATEWAY_A, "token-a2")).status).toBe(200);

    // A key rotation must not silently rebind every NEW Knowledge Pod to another model.
    expect(configuredEmbeddingModelIds(currentGatewayConfig(deps))).toEqual([
      "text-embedding-ada-002",
      "bge-m3",
    ]);
  });

  it("is chosen the same way whatever order the gateway lists its embeddings in", async () => {
    const chosen: string[][] = [];
    for (const embeddings of [
      [ADA, BGE],
      [BGE, ADA],
    ]) {
      const { deps } = await setupFixture([...CHAT_ONLY, ...embeddings], answeringRerankPort());
      expect((await setupAt(deps, GATEWAY_A, "token-a")).status).toBe(200);
      chosen.push([...configuredEmbeddingModelIds(currentGatewayConfig(deps))]);
    }
    expect(chosen[0]).toEqual(["bge-m3", "text-embedding-ada-002"]);
    expect(chosen[1]).toEqual(chosen[0]);
  });
});

describe("a reranker's credential provenance comes from its durable key", () => {
  const GATEWAY = "https://llm-gateway.example.com/v1";

  function depsFor(
    uiDir: string,
    evidenceDir: string,
    env: Readonly<Record<string, string>>,
  ): UiHandlerDeps {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...env },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve(normalizeDiscoveryPayloadForSetup({ data: CHAT_AND_RERANKER })),
      gatewayEmbeddingProbe: (_config, ids) => Promise.resolve(ids),
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    handlerDeps.push(deps);
    Object.assign(deps, { rerankRequest: answeringRerankPort().rerankRequest });
    return deps;
  }

  it("never marks a separately vaulted reranker because a transient override equalled the gateway key", async () => {
    // Review finding on PR #4464: KEIKO_RERANKER_API_KEY supplied the primary key for one session, so
    // the effective credentials compared equal and the reranker was marked as sharing the gateway
    // credential, while the vault kept its own, different durable key. A team export then replaced it.
    const uiDir = await tempDir("keiko-rerank-origin-ui-");
    const evidenceDir = await tempDir("keiko-rerank-origin-ev-");
    // Two keys, each sealed into the vault by the startup migration, and no origin mark anywhere.
    const storagePath = join(uiDir, "keiko.config.json");
    writeFileSync(
      storagePath,
      JSON.stringify({
        providers: [{ modelId: "qwen-chat", baseUrl: GATEWAY, apiKey: "gateway-token" }],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        reranker: { modelId: "house-reranker", baseUrl: GATEWAY, apiKey: "own-rerank-token" },
      }),
    );
    await depsFor(uiDir, evidenceDir, VAULT_ENV).dispose?.();
    expect(readFileSync(storagePath, "utf8")).not.toContain("own-rerank-token");

    const overridden = depsFor(uiDir, evidenceDir, {
      ...VAULT_ENV,
      KEIKO_RERANKER_API_KEY: "gateway-token",
    });
    expect(currentGatewayConfig(overridden)?.reranker?.apiKey).toBe("gateway-token");
    const result = await handleGatewaySetup(
      ctx({ baseUrl: GATEWAY, apiKey: "gateway-token" }),
      overridden,
    );
    expect(result.status).toBe(200);
    await overridden.dispose?.();

    const persisted = JSON.parse(readFileSync(storagePath, "utf8")) as {
      reranker?: Record<string, unknown>;
    };
    expect(persisted.reranker).toHaveProperty("apiKeySecretRef", "model-gateway:reranker");
    expect(persisted.reranker).not.toHaveProperty("credentialOrigin");
    // With the override gone, the two vault references still resolve to different keys.
    const plain = depsFor(uiDir, evidenceDir, VAULT_ENV);
    expect(currentGatewayConfig(plain)?.reranker?.apiKey).toBe("own-rerank-token");
    expect(currentGatewayConfig(plain)?.providers[0]?.apiKey).toBe("gateway-token");
    await plain.dispose?.();
  });

  it("never marks a reranker that only the running configuration names", async () => {
    // Audit of the round above: with no reranker in the durable file, the runtime one fell back to
    // judging itself, so its session credential decided the mark the durable view never proved.
    const uiDir = await tempDir("keiko-rerank-runtime-ui-");
    const evidenceDir = await tempDir("keiko-rerank-runtime-ev-");
    const storagePath = join(uiDir, "keiko.config.json");
    const durable = {
      providers: [{ modelId: "qwen-chat", baseUrl: GATEWAY, apiKey: "gateway-token" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    };
    writeFileSync(storagePath, JSON.stringify(durable));
    const deps = depsFor(uiDir, evidenceDir, VAULT_ENV);
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        ...durable,
        reranker: { modelId: "house-reranker", baseUrl: GATEWAY, apiKey: "gateway-token" },
      }),
      true,
    );
    const result = await handleGatewaySetup(
      ctx({ baseUrl: GATEWAY, apiKey: "gateway-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({ modelId: "house-reranker" });
    expect(currentGatewayConfig(deps)?.reranker).not.toHaveProperty("credentialOrigin");
    deps.store.close();
  });

  it.each([
    { state: "on a first setup, before anything is stored", storedFile: undefined },
    {
      // Valid JSON on purpose: corrupt bytes are refused earlier by the egress-preservation guard.
      state: "over a stored file the gateway parser refuses",
      storedFile: JSON.stringify({ providers: [{ modelId: "half-a-provider" }] }),
    },
  ])("never marks a reranker $state", async ({ storedFile }) => {
    // Independent audit of the round above: with no stored file, or one the parser refuses, the
    // durable view fell back to the running configuration, so a reranker only that configuration
    // named was judged on itself.
    const uiDir = await tempDir("keiko-rerank-first-ui-");
    const evidenceDir = await tempDir("keiko-rerank-first-ev-");
    const deps = depsFor(uiDir, evidenceDir, VAULT_ENV);
    const storagePath = deps.gatewayConfig?.storagePath ?? "";
    if (storedFile !== undefined) writeFileSync(storagePath, storedFile, "utf8");
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [{ modelId: "qwen-chat", baseUrl: GATEWAY, apiKey: "gateway-token" }],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        reranker: { modelId: "house-reranker", baseUrl: GATEWAY, apiKey: "gateway-token" },
      }),
      true,
    );
    expect(existsSync(storagePath)).toBe(storedFile !== undefined);
    const result = await handleGatewaySetup(
      ctx({ baseUrl: GATEWAY, apiKey: "gateway-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.reranker).toMatchObject({ modelId: "house-reranker" });
    expect(currentGatewayConfig(deps)?.reranker).not.toHaveProperty("credentialOrigin");
    deps.store.close();
  });
});
