import {
  closeGatewaySpendBudget,
  gatewaySpendBudgetForEnv,
  QUALIFICATION_SPEND_BUDGET_USD_ENV,
  QUALIFICATION_SPEND_LEDGER_PATH_ENV,
} from "./gateway-spend-budget.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  holdPodForIndexing,
  noteRunningDocument,
  readActiveCentralEmbeddingEpoch,
  updateCapsuleState,
  addSourceToCapsule,
  capsuleCanAnswer,
  createCapsule,
  createCapsuleSet,
  deleteCapsule,
  getCapsule,
  listCapsules,
  openKnowledgeStore,
  resolveKnowledgeStorePath,
  updateCapsuleDetails,
  updateSourceScopeInCapsule,
  upsertExtractionCheckpoint,
  type KnowledgeStore,
  type OcrAdapter,
} from "@oscharko-dev/keiko-local-knowledge";
import { seedCapsuleWithVectors } from "@oscharko-dev/keiko-local-knowledge/testing";
import type {
  CapsuleHealth,
  CapsuleLargeDocumentHealth,
  CoverageQuality,
  DocumentId,
  CapsuleSetId,
  KnowledgeCapsuleId,
  KnowledgePodSummary,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { UNSUPPORTED_DOCUMENT_GUIDANCE_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import {
  sealedLocalPodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  selectConfiguredModel,
  type GatewayConfig,
  type GatewayRequest,
  type NormalizedResponse,
  type OpenAIEmbeddingOutcome,
  type OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import type { UiHandlerDeps } from "./deps.js";
import { matchRoute, STREAMING, type RouteContext, type RouteResult } from "./routes.js";
import {
  centralEmbeddingModel,
  configuredEmbeddingModelIds,
  configuredEmbeddingProviders,
  handleDeleteLocalKnowledgeCapsule,
  handleCancelLocalKnowledgeCapsuleIndexing,
  handleConnectLocalKnowledgeCapsule,
  typedFileAsFilesScope,
  handleCreateLocalKnowledgeCapsule,
  handleCreateLocalKnowledgeCapsuleSet,
  handleDeleteLocalKnowledgeCapsuleSet,
  handleUpdateLocalKnowledgeCapsule,
  handleDisconnectLocalKnowledgeCapsule,
  handleGetLocalKnowledgeCapsule,
  handleListLocalKnowledgeCapsuleSets,
  handleListLocalKnowledgeCapsules,
  handleReindexLocalKnowledgeCapsule,
  handleRebindLocalKnowledgeCapsuleSource,
  handleStartLocalKnowledgeCapsuleIndexing,
  localKnowledgeEmbeddingAdapterForProvider,
  openStoreForDeps,
  resolveNewCapsuleEmbeddingIdentity,
  selectEmbeddingModelId,
  stripTrailingSlashes,
  awaitDetachedCapsuleIndexing,
} from "./local-knowledge-handlers.js";
import { announceKeikoDataFolders } from "./keiko-data-folders.js";
import { scopeStateFailure } from "./local-knowledge-grounded-qa.js";
import { buildRedactor, createRunRegistry } from "./index.js";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import {
  createServerLogger,
  setServerLogger,
  type ServerLogEvent,
  type ServerLogSink,
} from "./observability/index.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const storeOpenFault = vi.hoisted(() => ({
  callCount: 0,
  failOnCall: undefined as number | undefined,
  message: "",
}));

vi.mock("./local-knowledge-store-open.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./local-knowledge-store-open.js")>();
  return {
    ...actual,
    openKnowledgeStoreForDeps(
      ...args: Parameters<typeof actual.openKnowledgeStoreForDeps>
    ): ReturnType<typeof actual.openKnowledgeStoreForDeps> {
      storeOpenFault.callCount += 1;
      if (storeOpenFault.callCount === storeOpenFault.failOnCall) {
        throw new Error(storeOpenFault.message, { cause: new TypeError(storeOpenFault.message) });
      }
      return actual.openKnowledgeStoreForDeps(...args);
    },
  };
});

function jsonRequest(body: Record<string, unknown> | undefined, method: string): IncomingMessage {
  const bytes = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  const req = Readable.from(bytes) as IncomingMessage;
  req.method = method;
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  return req;
}

function gatewayConfig(modelId: string): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "redacted",
        timeoutMs: 30_000,
        maxRetries: 1,
        retryBaseDelayMs: 100,
      },
    ],
    circuitBreaker: {
      failureThreshold: 3,
      cooldownMs: 1_000,
      halfOpenProbes: 1,
    },
  };
}

function embeddingProviderIdentityForTest(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  const fingerprint = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `openai-compatible:${fingerprint}`;
}

function embeddingDimensionsForTestModel(modelId: string): number {
  if (modelId.toLowerCase().includes("text-embedding-3-large")) return 3072;
  if (modelId === "my-custom-embedding-v1") return 768;
  return 1536;
}

function chatCapability(modelId: string): NonNullable<GatewayConfig["capabilities"]>[number] {
  return {
    id: modelId,
    kind: "chat",
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "runtime-configured",
    preferredUseCases: ["Tests"],
    knownLimitations: ["None"],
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

function gatewayConfigWithChatModels(chatModelIds: readonly string[]): GatewayConfig {
  const embeddingProvider = gatewayConfig("text-embedding-3-small").providers[0];
  if (embeddingProvider === undefined) throw new Error("missing embedding provider");
  return {
    providers: [
      embeddingProvider,
      ...chatModelIds.map((modelId) => ({
        modelId,
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "redacted",
        timeoutMs: 30_000,
        maxRetries: 1,
        retryBaseDelayMs: 100,
      })),
    ],
    capabilities: [
      embeddingCapability("text-embedding-3-small"),
      ...chatModelIds.map((modelId) => chatCapability(modelId)),
    ],
    circuitBreaker: gatewayConfig("text-embedding-3-small").circuitBreaker,
  };
}

function depsFor(tmp: string, override?: string | GatewayConfig): UiHandlerDeps {
  const config =
    typeof override === "string" || override === undefined
      ? gatewayConfig(override ?? "text-embedding-3-small")
      : override;
  const localKnowledgeEmbeddingRequest = vi.fn<
    (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>
  >((request) =>
    Promise.resolve({
      ok: true as const,
      value: {
        vector: Float32Array.from(
          { length: embeddingDimensionsForTestModel(request.modelId) },
          (_, index) => index / 1000,
        ),
        modelId: request.modelId,
      },
    }),
  );
  return {
    config,
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    uiDbPath: join(tmp, "keiko-ui.db"),
    localKnowledgeEmbeddingRequest,
  };
}

function capsuleId(value: string): KnowledgeCapsuleId {
  return value as KnowledgeCapsuleId;
}

function baseCtx(_tmp: string, method: string, body?: Record<string, unknown>): RouteContext {
  return {
    correlationId: undefined,
    req: jsonRequest(body, method),
    res: {} as never,
    params: {},
    url: new URL("http://127.0.0.1/api/local-knowledge/capsules"),
  };
}

function knowledgePodsCtx(tmp: string, method: string): RouteContext {
  const ctx = baseCtx(tmp, method);
  ctx.url.searchParams.set("includeKnowledgePods", "1");
  return ctx;
}

function seedStore(tmp: string): {
  readonly store: ReturnType<typeof openKnowledgeStore>;
  readonly capId: KnowledgeCapsuleId;
  readonly dbPath: string;
} {
  const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: tmp });
  const store = openKnowledgeStore({ dbPath });
  const capId = capsuleId("cap-1");
  createCapsule(store, {
    id: capId,
    displayName: "Audit Capsule",
    tags: ["docs"],
    retrievalEffort: "default",
    outputMode: "snippets",
    answerGroundingPolicy: "require-citations",
    modelUsePolicy: standardPodModelUsePolicy(),
    embeddingModelIdentity: {
      provider: "openai",
      modelId: "text-embedding-3-small",
      vectorDimensions: 1536,
      vectorMetric: "cosine",
    },
    lifecycleState: "ready",
    storageReference: "capsules/cap-1",
  });
  return { store, capId, dbPath };
}

function seedIndexedChunk(
  store: ReturnType<typeof openKnowledgeStore>,
  capId: KnowledgeCapsuleId,
  rootPath: string,
): void {
  addSourceToCapsule(store, capId, {
    id: "src-context" as KnowledgeSourceId,
    displayName: "Context Source",
    tags: [],
    scope: { kind: "folder", rootPath, recursive: true },
  });
  store._internal.db
    .prepare(
      "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-context', :c, 'src-context', 'context.txt', 12, 'text/plain', 'ctx-hash', 'text', '1', 10, 'extracted', 'context.txt')",
    )
    .run({ c: capId });
  store._internal.db
    .prepare(
      "INSERT INTO parsed_units (id, capsule_id, document_id, kind, character_start, character_end) VALUES ('unit-context', :c, 'doc-context', 'text', 0, 12)",
    )
    .run({ c: capId });
  store._internal.db
    .prepare(
      "INSERT INTO chunks (id, capsule_id, source_id, document_id, parsed_unit_id, order_index, token_count, safe_excerpt_hash, chunking_strategy_version, character_start, character_end, contextual_retrieval_key, context_status) VALUES ('chunk-context', :c, 'src-context', 'doc-context', 'unit-context', 0, 3, 'safe-hash', 'chunk-v1', 0, 12, 'indexed-text=contextual-v1|prompt=old|model=old|chunk=safe-hash', 'generated')",
    )
    .run({ c: capId });
}

const tempDirs: string[] = [];

interface IndexingJobSummaryRow {
  readonly status: string;
  readonly processed_documents: number;
  readonly skipped_documents: number;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error("waitUntil timed out");
}

afterEach(() => {
  resetServerLogger();
  storeOpenFault.callCount = 0;
  storeOpenFault.failOnCall = undefined;
  storeOpenFault.message = "";
  localKnowledgeIndexingRegistry.reset();
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop();
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
});

// The start route answers 202 the moment the job is admitted (detached indexing, 2026-08
// field review); journeys that need the terminal state await the detached run explicitly.
async function startIndexingToTerminal(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const accepted = await handleStartLocalKnowledgeCapsuleIndexing(ctx, deps);
  if (accepted.status === 202) {
    const body = accepted.body as { readonly capsuleId: string };
    await awaitDetachedCapsuleIndexing(body.capsuleId);
  }
  return accepted;
}

describe("stripTrailingSlashes", () => {
  it("strips one or more trailing slashes, matching the prior regex behaviour", () => {
    expect(stripTrailingSlashes("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    expect(stripTrailingSlashes("https://api.example.com/v1////")).toBe(
      "https://api.example.com/v1",
    );
    expect(stripTrailingSlashes("https://api.example.com/v1")).toBe("https://api.example.com/v1");
    expect(stripTrailingSlashes("")).toBe("");
    expect(stripTrailingSlashes("///")).toBe("");
  });

  // SonarCloud S8786: retain the adversarial behavior pin here. Its wall-clock ceiling is
  // consolidated in grounded-orchestrator.workspace-pattern.test.ts under ADR-0139 D1.
  it("preserves a long non-terminating slash run", () => {
    const adversarial = "/".repeat(320_000) + "x";
    const result = stripTrailingSlashes(adversarial);
    expect(result).toBe(adversarial);
  });
});

// ─── M2.12 — repository-pod route helpers ───────────────────────────────────
// Factored out of the "threads a repository capsule's contextualRetrieval setting through the
// reindex route" test to keep the it block under the 50-line per-function limit and hoist the
// SQLite typing off the double-cast. Every helper is scoped to the caller's temp dir; the temp dir
// itself is still cleaned up by the file-wide afterEach + tempDirs stack, matching every other
// test in this describe block. Issue #2633.
interface ContextualRetrievalKeyRow {
  readonly contextual_retrieval_key: string;
}

const REPOSITORY_CAPSULE_ID = "cap-1";
const REPOSITORY_SOURCE_ID = "src-repo" as KnowledgeSourceId;

function seedRepositoryFixture(tmp: string): string {
  const repoRoot = join(tmp, "repo");
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(
    join(repoRoot, "src", "billing.ts"),
    [
      "export interface Retry {}",
      "",
      "export function retryRelease(): string {",
      '  return "billing rollout TS-999";',
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  return repoRoot;
}

function seedRepositoryCapsule(tmp: string, repoRoot: string): void {
  const { store, capId } = seedStore(tmp);
  updateCapsuleDetails(store, capId, {
    contextualRetrieval: { enabled: true, modelId: "capsule-chat", maxContextChars: 320 },
  });
  addSourceToCapsule(store, capId, {
    id: REPOSITORY_SOURCE_ID,
    displayName: "Repository",
    tags: [],
    scope: { kind: "repository", repositoryRoot: repoRoot },
  });
  store.close();
}

function repositoryContextualDeps(tmp: string, contextCalls: GatewayRequest[]): UiHandlerDeps {
  const base = depsFor(tmp, gatewayConfigWithChatModels(["capsule-chat"]));
  return {
    ...base,
    localKnowledgeContextualRetrievalChatGateway: {
      chat: (request: GatewayRequest): Promise<NormalizedResponse> => {
        contextCalls.push(request);
        return Promise.resolve({
          modelId: request.modelId,
          content: "Context: TS-999 billing rollout.",
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "ctx-repo",
            promptTokens: 1,
            completionTokens: 1,
            latencyMs: 1,
            costClass: "low",
          },
        });
      },
    },
  };
}

function repositoryContextualRetrievalKeys(tmp: string): readonly string[] {
  const inspect = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  try {
    const rows = inspect._internal.db
      .prepare(
        "SELECT contextual_retrieval_key FROM chunks WHERE capsule_id = :c AND contextual_retrieval_key IS NOT NULL",
      )
      .all({ c: REPOSITORY_CAPSULE_ID }) as unknown as readonly ContextualRetrievalKeyRow[];
    return rows.map((row) => row.contextual_retrieval_key);
  } finally {
    inspect.close();
  }
}

function isContextualStrategyKey(key: string): boolean {
  return key.startsWith("indexed-text=contextual-v1|");
}

describe("local-knowledge handlers", () => {
  it("refuses both model move ports before an unpriced embedding can leave", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const deps = depsFor(tmp, gatewayConfigWithChatModels([]));
    const provider = deps.config?.providers[0];
    if (provider === undefined) throw new Error("Missing provider fixture");
    const env = {
      [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "1",
      [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(tmp, "budget.db"),
    };
    const batch = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }));
    const adapter = localKnowledgeEmbeddingAdapterForProvider(
      { ...deps, env, localKnowledgeEmbeddingBatchRequest: batch },
      provider,
    );
    const request = { ...adapter, modelId: provider.modelId };
    try {
      await expect(adapter.request({ ...request, input: "one" })).rejects.toThrow(
        "spend-pricing-unavailable",
      );
      if (adapter.requestBatch === undefined) throw new Error("Missing batch port");
      await expect(adapter.requestBatch({ ...request, inputs: ["one", "two"] })).rejects.toThrow(
        "spend-pricing-unavailable",
      );
      expect(deps.localKnowledgeEmbeddingRequest).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
    } finally {
      closeGatewaySpendBudget(gatewaySpendBudgetForEnv(env));
    }
  });

  it("connects a folder source to a capsule so it can be indexed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "manuals");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "guide.md"), "# Guide\n", "utf8");

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
          displayName: "Manuals",
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    // The freshly attached source is surfaced in the capsule detail body.
    expect(JSON.stringify(result.body)).toContain("Manuals");
    expect(result.body).toMatchObject({
      sources: [{ scope: { kind: "folder", recursive: true } }],
    });
    expect(JSON.stringify(result.body)).toContain("manuals");
  });

  it.each([
    {
      caseName: "normalizes an ordinary dotted folder label",
      folderName: "Engineering.Manuals",
      expectedDisplayName: "Engineering Manuals",
    },
    {
      caseName: "keeps a lower-case hostname fail-closed",
      folderName: "gateway.example.test",
      expectedDisplayName: "Knowledge Source",
    },
    {
      caseName: "keeps a mixed-case multi-label hostname fail-closed",
      folderName: "Gateway.Example.Test",
      expectedDisplayName: "Knowledge Source",
    },
    {
      caseName: "keeps unsafe format characters fail-closed",
      folderName: "Man\u200Buals",
      expectedDisplayName: "Knowledge Source",
    },
  ])("$caseName", async ({ expectedDisplayName, folderName }): Promise<void> => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, folderName);
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "guide.md"), "# Guide\n", "utf8");

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({
      sources: [{ displayName: expectedDisplayName }],
    });
  });

  it("uses a bounded fallback instead of leaking an unsafe derived folder basename", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const unsafeDerivedName = "ｐａｓｓｗｏｒｄ＝hunter2";
    const docsRoot = join(tmp, unsafeDerivedName);
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "guide.md"), "# Guide\n", "utf8");

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({
      sources: [{ displayName: "Knowledge Source" }],
    });
    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const auditRows = verify._internal.db
      .prepare(
        "SELECT details_json FROM capsule_audit_events WHERE capsule_id = :c AND kind = 'source-added'",
      )
      .all({ c: "cap-1" }) as unknown as readonly { readonly details_json: string | null }[];
    verify.close();
    const auditEvidence = JSON.stringify(auditRows);
    expect(auditEvidence).not.toContain(unsafeDerivedName);
    expect(auditEvidence).not.toContain("hunter2");
  });

  it("bounds a safe derived folder basename by Unicode code point before persisting it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const expectedDisplayName = `${"a".repeat(99)}😀`;
    const docsRoot = join(tmp, `${expectedDisplayName}${"b".repeat(40)}.Manuals`);
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "guide.md"), "# Guide\n", "utf8");

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({
      sources: [{ displayName: expectedDisplayName }],
    });
  });

  it("rejects an explicit unsafe source display name without echoing it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "manuals");
    mkdirSync(docsRoot, { recursive: true });
    const unsafeDisplayName = "https://gateway.example.test/v1?client_secret=value";

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
          displayName: unsafeDisplayName,
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );
    const body = JSON.stringify(result.body);

    expect(result.status).toBe(400);
    expect(body).toContain('Field \\"displayName\\" must be evidence-safe when provided.');
    expect(body).not.toContain("gateway.example.test");
    expect(body).not.toContain("client_secret");
  });

  it("treats an explicit whitespace-only source display name as omitted", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "manuals");
    mkdirSync(docsRoot, { recursive: true });

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
          displayName: " \t ",
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({
      sources: [{ displayName: "manuals" }],
    });
  });

  it.each([null, 42, { label: "Manuals" }])(
    "rejects malformed non-string source display name %#",
    async (displayName): Promise<void> => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      seedStore(tmp).store.close();
      const docsRoot = join(tmp, "manuals");
      mkdirSync(docsRoot, { recursive: true });

      const result = await handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "folder", rootPath: docsRoot, recursive: true },
            displayName,
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );

      expect(result.status).toBe(400);
      expect(JSON.stringify(result.body)).toContain(
        'Field \\"displayName\\" must be a string when provided.',
      );
    },
  );

  it("connect is idempotent: the same folder connected twice yields exactly one source", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "manuals");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "guide.md"), "# Guide\n", "utf8");
    const connect = (rootPath: string): Promise<RouteResult> =>
      handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "folder", rootPath, recursive: true },
            displayName: "Manuals",
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );

    const first = await connect(docsRoot);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    // Double-click: identical path again. A trailing-slash spelling of the same folder must
    // fold into the same canonical identity as well.
    const second = await connect(docsRoot);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const third = await connect(`${docsRoot}/`);
    expect(third.status, JSON.stringify(third.body)).toBe(200);

    const body = third.body as { readonly sources: readonly unknown[] };
    expect(body.sources).toHaveLength(1);
  });

  it("connect keeps genuinely different folders as separate sources", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const rootA = join(tmp, "manuals");
    const rootB = join(tmp, "controlling");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const connect = (rootPath: string, displayName: string): Promise<RouteResult> =>
      handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "folder", rootPath, recursive: true },
            displayName,
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );

    const first = await connect(rootA, "Manuals");
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await connect(rootB, "Controlling");
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    const body = second.body as { readonly sources: readonly unknown[] };
    expect(body.sources).toHaveLength(2);
  });

  it("files-scope connect is idempotent when the files array is permuted", async () => {
    // Regression for #964 follow-up: [a,b] and [b,a] must fold to the same scopeIdentity so
    // the second connect is a no-op and no duplicate source row is created.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "alpha.md"), "# Alpha\n", "utf8");
    writeFileSync(join(docsRoot, "beta.md"), "# Beta\n", "utf8");

    const connectFiles = (files: string[]): Promise<RouteResult> =>
      handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "files", rootPath: docsRoot, files },
            displayName: "Docs",
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );

    const first = await connectFiles(["alpha.md", "beta.md"]);
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    // Same set, reversed order — must be a no-op.
    const second = await connectFiles(["beta.md", "alpha.md"]);
    expect(second.status, JSON.stringify(second.body)).toBe(200);

    const body = second.body as { readonly sources: readonly unknown[] };
    expect(body.sources).toHaveLength(1);
  });

  it("files-scope connect creates a distinct source when the file set genuinely differs", async () => {
    // Negative test: a logically different files set must still produce a second source.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "alpha.md"), "# Alpha\n", "utf8");
    writeFileSync(join(docsRoot, "beta.md"), "# Beta\n", "utf8");
    writeFileSync(join(docsRoot, "gamma.md"), "# Gamma\n", "utf8");

    const connectFiles = (files: string[]): Promise<RouteResult> =>
      handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "files", rootPath: docsRoot, files },
            displayName: "Docs",
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );

    const first = await connectFiles(["alpha.md", "beta.md"]);
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    // Different set (gamma replaces beta) — must produce a second source.
    const second = await connectFiles(["alpha.md", "gamma.md"]);
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    const body = second.body as { readonly sources: readonly unknown[] };
    expect(body.sources).toHaveLength(2);
  });

  it("connects a files-scope source when every file is comfortably under the size ceiling", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "alpha.md"), "# Alpha\n", "utf8");
    writeFileSync(join(docsRoot, "beta.md"), "# Beta\n", "utf8");

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "files", rootPath: docsRoot, files: ["alpha.md", "beta.md"] },
          displayName: "Docs",
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
  });

  // The path entry says "Folder or file": a typed single file used to be refused with "Source path
  // must be an existing directory." (Knowledge Pods 1.7.0 real-app check). It now connects as
  // the same single-file scope the native Files… dialog sends.
  describe("a typed path that names one file", () => {
    const connectTyped = async (tmp: string, rootPath: string): Promise<RouteResult> =>
      handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "folder", rootPath, recursive: true },
            displayName: "Docs",
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );

    const seeded = (): { tmp: string; docsRoot: string } => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      seedStore(tmp).store.close();
      const docsRoot = join(tmp, "docs");
      mkdirSync(docsRoot, { recursive: true });
      writeFileSync(join(docsRoot, "alpha.md"), "# Alpha\n", "utf8");
      return { tmp, docsRoot };
    };

    it("connects as a single-file source in the file's folder", async () => {
      const { tmp, docsRoot } = seeded();
      const result = await connectTyped(tmp, join(docsRoot, "alpha.md"));
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      const body = result.body as {
        readonly sources: readonly { readonly scope: { kind: string; files?: string[] } }[];
      };
      expect(body.sources).toHaveLength(1);
      expect(body.sources[0]?.scope.kind).toBe("files");
      expect(body.sources[0]?.scope.files).toEqual(["alpha.md"]);
    });

    it("stores the name a picked file gets, not the file name with its dot turned into a space", async () => {
      const { tmp, docsRoot } = seeded();
      const result = await handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "folder", rootPath: join(docsRoot, "alpha.md"), recursive: true },
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      const body = result.body as { readonly sources: readonly { readonly displayName: string }[] };
      expect(body.sources[0]?.displayName).toBe("docs");
    });

    it("keeps a name the request gave, even when it reads like the derived one", async () => {
      const { tmp, docsRoot } = seeded();
      const typedPath = join(docsRoot, "alpha.md");
      // What the server would derive from this path, sent explicitly by the person.
      const explicitName = "alpha md";
      const result = await handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "folder", rootPath: typedPath, recursive: true },
            displayName: explicitName,
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );
      expect(result.status, JSON.stringify(result.body)).toBe(201);
      const body = result.body as { readonly sources: readonly { readonly displayName: string }[] };
      expect(body.sources[0]?.displayName).toBe(explicitName);
    });

    // FU-1219-44.2: the refusal named the location, so an allowed folder looked denied.
    it("says that a selected file is refused, typed, picked or reconnected, and names no path", async () => {
      const { tmp, docsRoot } = seeded();
      const elsewhere = join(tmp, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(join(docsRoot, ".env"), "TOKEN=x\n", "utf8");
      const env = openStoreForDeps(depsFor(tmp));
      addSourceToCapsule(env.store, "cap-1" as KnowledgeCapsuleId, {
        id: "src-files" as KnowledgeSourceId,
        displayName: "Settings",
        tags: [],
        scope: { kind: "files", rootPath: elsewhere, files: [".env"] },
      });
      env.close();
      const events: ServerLogEvent[] = [];
      setServerLogger(
        createServerLogger({ sink: { write: (event) => events.push(event) }, level: "info" }),
      );
      const picked = {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "files", rootPath: docsRoot, files: ["alpha.md", ".env"] },
          displayName: "Docs",
        }),
        params: { capsuleId: "cap-1" },
        correlationId: "refused-file-0001",
      };
      const reconnected = {
        ...baseCtx(tmp, "PATCH", { rootPath: docsRoot }),
        params: { capsuleId: "cap-1", sourceId: "src-files" },
        correlationId: "refused-file-0002",
      };

      const refusals = [
        await connectTyped(tmp, join(docsRoot, ".env")),
        await handleConnectLocalKnowledgeCapsule(picked, depsFor(tmp)),
        await handleRebindLocalKnowledgeCapsuleSource(reconnected, depsFor(tmp)),
      ];

      for (const refusal of refusals) {
        expect(refusal).toEqual({
          status: 400,
          body: {
            error: {
              code: "INVALID_REQUEST",
              message: "At least one selected file is not allowed and cannot be indexed.",
            },
          },
        });
      }
      // Each refusal is one body-free denial line of its own request.
      const denials = events.filter((event) => event.op === "workspace.root.denied");
      expect(denials).toHaveLength(3);
      expect(denials.slice(1).map((event) => event.correlationId)).toEqual([
        "refused-file-0001",
        "refused-file-0002",
      ]);
      for (const denial of denials) {
        const line = formatActivityLogProofLine(denial);
        expect(expectActivityLogProof("workspace.root.denied.line", line)).toMatchObject({
          reason: "denied-locus",
          errorKind: "authority-denied",
        });
        expect(line).not.toContain(".env");
        expect(line).not.toContain(tmp);
      }
    });

    // FU-1219-44.3: the link passed under its own name and was refused only while indexing.
    it.skipIf(process.platform === "win32")(
      "refuses a selected link by the file it leads to, not by its own name",
      async () => {
        const { tmp, docsRoot } = seeded();
        mkdirSync(join(tmp, ".ssh"));
        writeFileSync(join(tmp, ".ssh", "id_rsa"), "x\n", "utf8");
        symlinkSync(join(tmp, ".ssh", "id_rsa"), join(docsRoot, "notes.md"));
        symlinkSync(join(docsRoot, "alpha.md"), join(docsRoot, "beta.md"));
        const connectPicked = (file: string): ReturnType<typeof connectTyped> =>
          handleConnectLocalKnowledgeCapsule(
            {
              ...baseCtx(tmp, "POST", {
                scope: { kind: "files", rootPath: docsRoot, files: [file] },
                displayName: "Docs",
              }),
              params: { capsuleId: "cap-1" },
            },
            depsFor(tmp),
          );

        const refused = await connectPicked("notes.md");
        expect(refused.status).toBe(400);
        expect(JSON.stringify(refused.body)).toContain("At least one selected file is not allowed");
        expect((await connectPicked("beta.md")).status).toBe(201);
      },
    );

    it("still names the location when the folder of a selected file is the denied part", async () => {
      const { tmp } = seeded();
      const deniedRoot = join(tmp, ".ssh");
      mkdirSync(deniedRoot);
      writeFileSync(join(deniedRoot, "notes.md"), "# Notes\n", "utf8");
      const refused = await connectTyped(tmp, join(deniedRoot, "notes.md"));
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain("denied location");
    });

    it("leaves a missing path and a folder with globs to the folder rules", async () => {
      const { tmp, docsRoot } = seeded();
      expect((await connectTyped(tmp, join(docsRoot, "missing.md"))).status).toBe(400);
      expect(
        typedFileAsFilesScope({
          kind: "folder",
          rootPath: join(docsRoot, "alpha.md"),
          recursive: true,
          includeGlobs: ["*.md"],
        }).kind,
      ).toBe("folder");
    });

    it("answers a path the lookup cannot read as invalid input, never as a server error", async () => {
      const { tmp, docsRoot } = seeded();
      // lstat throws for this path although `throwIfNoEntry` is off, as it does for EACCES.
      const unreadable = `${join(docsRoot, "alpha.md")}\u0000`;
      expect(
        typedFileAsFilesScope({ kind: "folder", rootPath: unreadable, recursive: true }).kind,
      ).toBe("folder");
      expect((await connectTyped(tmp, unreadable)).status).toBe(400);
    });

    it("is the same source as the native single-file pick, so it is not added twice", async () => {
      const { tmp, docsRoot } = seeded();
      expect((await connectTyped(tmp, join(docsRoot, "alpha.md"))).status).toBe(201);
      const picked = await handleConnectLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "POST", {
            scope: { kind: "files", rootPath: docsRoot, files: ["alpha.md"] },
            displayName: "Docs",
          }),
          params: { capsuleId: "cap-1" },
        },
        depsFor(tmp),
      );
      const body = picked.body as { readonly sources: readonly unknown[] };
      expect(body.sources).toHaveLength(1);
    });

    it("still refuses a link to a file and an oversized file", async () => {
      const { tmp, docsRoot } = seeded();
      const outside = join(tmp, "outside.md");
      writeFileSync(outside, "# Outside\n", "utf8");
      symlinkSync(outside, join(docsRoot, "link.md"));
      const linked = await connectTyped(tmp, join(docsRoot, "link.md"));
      expect(linked.status).toBe(400);

      const oversized = join(docsRoot, "oversized.bin");
      writeFileSync(oversized, "");
      truncateSync(oversized, DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRawFileBytes + 1);
      const big = await connectTyped(tmp, oversized);
      expect(big.status).toBe(400);
      expect(JSON.stringify(big.body)).toContain("maximum indexable file size");
    });
  });

  it("refuses a files-scope connect when one selected file exceeds the size ceiling", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "alpha.md"), "# Alpha\n", "utf8");
    const oversizedPath = join(docsRoot, "oversized.bin");
    // Sparse file: truncateSync extends via a hole, so statSync(...).size reports the full
    // logical size without allocating real disk space.
    writeFileSync(oversizedPath, "");
    truncateSync(oversizedPath, DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRawFileBytes + 1);

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "files", rootPath: docsRoot, files: ["alpha.md", "oversized.bin"] },
          displayName: "Docs",
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    const bodyText = JSON.stringify(result.body);
    expect(bodyText).toContain("maximum indexable file size");
    expect(bodyText).not.toContain("oversized.bin");
    expect(bodyText).not.toContain(docsRoot);
  });

  it("writes source-added audit history when a source is connected", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "manuals");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "guide.md"), "# Guide\n", "utf8");

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
          displayName: "Manuals",
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const auditKinds = verify._internal.db
      .prepare(
        "SELECT kind FROM capsule_audit_events WHERE capsule_id = :c ORDER BY occurred_at ASC, kind ASC",
      )
      .all({ c: "cap-1" }) as unknown as readonly { readonly kind: string }[];
    const membershipKinds = verify._internal.db
      .prepare(
        "SELECT change_kind FROM capsule_membership_changes WHERE capsule_id = :c ORDER BY occurred_at ASC, id ASC",
      )
      .all({ c: "cap-1" }) as unknown as readonly { readonly change_kind: string }[];
    verify.close();

    expect(auditKinds.map((row) => row.kind)).toContain("source-added");
    expect(membershipKinds.map((row) => row.change_kind)).toEqual(["add-source"]);
  });

  it("rebinds a source root without changing the source id and marks the capsule stale", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    const oldRoot = join(tmp, "old-manuals");
    const newRoot = join(tmp, "new-manuals");
    mkdirSync(oldRoot, { recursive: true });
    mkdirSync(newRoot, { recursive: true });
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-rebind" as KnowledgeSourceId,
      displayName: "Manuals",
      tags: [],
      scope: { kind: "folder", rootPath: oldRoot, recursive: true },
    });
    seeded.store.close();

    const result = await handleRebindLocalKnowledgeCapsuleSource(
      {
        ...baseCtx(tmp, "PATCH", { rootPath: newRoot }),
        params: { capsuleId: "cap-1", sourceId: "src-rebind" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({
      capsule: { lifecycleState: "stale" },
      sources: [
        {
          sourceId: "src-rebind",
          scope: { kind: "folder", rootPath: realpathSync(newRoot), recursive: true },
        },
      ],
    });
    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const auditRows = verify._internal.db
      .prepare(
        "SELECT kind, source_id, details_json FROM capsule_audit_events WHERE capsule_id = :c ORDER BY occurred_at ASC",
      )
      .all({ c: "cap-1" }) as unknown as readonly {
      readonly kind: string;
      readonly source_id: string | null;
      readonly details_json: string | null;
    }[];
    verify.close();
    expect(auditRows).toEqual([
      {
        kind: "source-rebound",
        source_id: "src-rebind",
        details_json: JSON.stringify({
          previousScopeKind: "folder",
          currentScopeKind: "folder",
        }),
      },
    ]);
  });

  it("keeps an indexed source answering after the user approves a new root", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-rebind-indexed-"));
    tempDirs.push(tmp);
    const oldRoot = join(tmp, "old-manual");
    const newRoot = join(tmp, "new-manual");
    mkdirSync(oldRoot);
    mkdirSync(newRoot);
    const pod = capsuleId("cap-1");
    const source = "src-rebind" as KnowledgeSourceId;
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    try {
      await seedCapsuleWithVectors(store, {
        capsuleId: pod,
        sourceId: source,
        text: "The old guide.",
      });
      updateCapsuleState(store, pod, "ready");
      updateSourceScopeInCapsule(store, pod, source, {
        kind: "folder",
        rootPath: oldRoot,
        recursive: true,
      });
      const vectors = store._internal.db.prepare("SELECT id FROM vectors WHERE capsule_id = ?");
      const previous = vectors.all(pod);
      expect(previous.length).toBeGreaterThan(0);
      const response = await handleRebindLocalKnowledgeCapsuleSource(
        {
          ...baseCtx(tmp, "PATCH", { rootPath: newRoot }),
          params: { capsuleId: pod, sourceId: source },
        },
        depsFor(tmp),
      );
      expect(response).toMatchObject({
        status: 200,
        body: { capsule: { lifecycleState: "ready" } },
      });
      const rebound = getCapsule(store, pod);
      expect(rebound !== undefined && capsuleCanAnswer(store, rebound)).toBe(true);
      expect(vectors.all(pod)).toEqual(previous);
    } finally {
      store.close();
    }
  });

  it("rejects rebind when another source already uses the target root and scope", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    const rootA = join(tmp, "manuals-a");
    const rootB = join(tmp, "manuals-b");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-a" as KnowledgeSourceId,
      displayName: "A",
      tags: [],
      scope: { kind: "folder", rootPath: rootA, recursive: true },
    });
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-b" as KnowledgeSourceId,
      displayName: "B",
      tags: [],
      scope: { kind: "folder", rootPath: realpathSync(rootB), recursive: true },
    });
    seeded.store.close();

    const result = await handleRebindLocalKnowledgeCapsuleSource(
      {
        ...baseCtx(tmp, "PATCH", { rootPath: rootB }),
        params: { capsuleId: "cap-1", sourceId: "src-a" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).toContain("already uses");
  });

  it("refuses to rebind a source root into a denied location", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    const safeRoot = join(tmp, "manuals");
    const deniedRoot = join(tmp, ".ssh");
    mkdirSync(safeRoot, { recursive: true });
    mkdirSync(deniedRoot, { recursive: true });
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-safe" as KnowledgeSourceId,
      displayName: "Manuals",
      tags: [],
      scope: { kind: "folder", rootPath: safeRoot, recursive: true },
    });
    seeded.store.close();

    const result = await handleRebindLocalKnowledgeCapsuleSource(
      {
        ...baseCtx(tmp, "PATCH", { rootPath: deniedRoot }),
        params: { capsuleId: "cap-1", sourceId: "src-safe" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("denied");
  });

  it("rejects source rebind while indexing is already running", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    const oldRoot = join(tmp, "manuals");
    const newRoot = join(tmp, "manuals-new");
    mkdirSync(oldRoot, { recursive: true });
    mkdirSync(newRoot, { recursive: true });
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-running" as KnowledgeSourceId,
      displayName: "Manuals",
      tags: [],
      scope: { kind: "folder", rootPath: oldRoot, recursive: true },
    });
    seeded.store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-rebind-running', :c, '[\"src-running\"]', 12, NULL, 'running', 1, 0, 0, 0, NULL, NULL, NULL, 0)",
      )
      .run({ c: seeded.capId });
    localKnowledgeIndexingRegistry.start("cap-1");
    localKnowledgeIndexingRegistry.attachJobId("cap-1", "job-rebind-running");
    seeded.store.close();

    const result = await handleRebindLocalKnowledgeCapsuleSource(
      {
        ...baseCtx(tmp, "PATCH", { rootPath: newRoot }),
        params: { capsuleId: "cap-1", sourceId: "src-running" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).toContain("already running");
  });

  it("refuses to connect one of Keiko's own folders (#4847)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const own = join(tmp, "keiko-state");
    mkdirSync(own, { recursive: true });
    announceKeikoDataFolders([own]);

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", { scope: { kind: "folder", rootPath: own, recursive: true } }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );
    announceKeikoDataFolders([]);

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("denied");
  });

  it("judges each source once for both list views and again on the next read", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    const root = join(tmp, "manuals");
    mkdirSync(root);
    addSourceToCapsule(store, capId, {
      id: "src-manuals" as KnowledgeSourceId,
      displayName: "Manuals",
      tags: [],
      scope: { kind: "files", rootPath: root, files: ["manual.md"] },
    });
    updateCapsuleState(store, capId, "ready");
    store.close();
    const read = vi.spyOn(nodeWorkspaceFs, "realPath");
    try {
      await handleListLocalKnowledgeCapsules(knowledgePodsCtx(tmp, "GET"), depsFor(tmp));
      expect(read.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
      announceKeikoDataFolders([root]);
      const next = await handleListLocalKnowledgeCapsules(
        knowledgePodsCtx(tmp, "GET"),
        depsFor(tmp),
      );
      expect(next.body).toMatchObject({
        capsules: [{ lifecycleState: "stale" }],
        knowledgePods: [{ readiness: "stale" }],
      });
      expect(read.mock.calls.filter(([path]) => path === root)).toHaveLength(2);
    } finally {
      read.mockRestore();
      announceKeikoDataFolders([]);
    }
  });

  it("stops offering and searching a pod once one of its sources is refused", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    const root = join(tmp, "manuals");
    mkdirSync(root, { recursive: true });
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-later-refused" as KnowledgeSourceId,
      displayName: "Manuals",
      tags: [],
      scope: { kind: "folder", rootPath: root, recursive: true },
    });
    updateCapsuleState(seeded.store, seeded.capId, "ready");
    const capsule = getCapsule(seeded.store, seeded.capId);
    if (capsule === undefined) throw new Error("seeded capsule missing");
    const selected = { capsules: [capsule] } as unknown as Parameters<typeof scopeStateFailure>[1];
    expect(scopeStateFailure(seeded.store, selected)).toBeUndefined();

    const events: ServerLogEvent[] = [];
    setServerLogger(
      createServerLogger({ sink: { write: (event) => events.push(event) }, level: "info" }),
    );
    announceKeikoDataFolders([root]);
    const failure = scopeStateFailure(seeded.store, selected);
    seeded.store.close();
    events.length = 0;
    await handleGetLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "GET"),
        params: { capsuleId: seeded.capId },
        correlationId: "pod-detail-143",
      },
      depsFor(tmp),
    );
    const listed = await handleListLocalKnowledgeCapsules(
      { ...knowledgePodsCtx(tmp, "GET"), correlationId: "pod-list-143" },
      depsFor(tmp),
    );
    announceKeikoDataFolders([]);
    const again = await handleListLocalKnowledgeCapsules(baseCtx(tmp, "GET"), depsFor(tmp));

    expect(failure?.reason).toBe("stale-capsule");
    expect(
      events
        .filter((event) => event.op === "workspace.root.denied")
        .map((event) => event.correlationId),
    ).toEqual(["pod-detail-143", "pod-list-143"]);
    expect(listed.body).toMatchObject({
      capsules: [{ lifecycleState: "stale" }],
      knowledgePods: [{ readiness: "stale" }],
    });
    // Nothing is stored: once the folder is allowed again the pod answers as before.
    expect(again.body).toMatchObject({ capsules: [{ lifecycleState: "ready" }] });
  });

  it("refuses a source path in a denied location (deny list)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const deniedRoot = join(tmp, ".ssh");
    mkdirSync(deniedRoot, { recursive: true });

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: deniedRoot, recursive: true },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("denied");
  });

  it("re-validates the deny list at index time, not only at connect time (#189 audit)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    // A source whose canonical root resolves into a denied location is attached directly to the
    // store, bypassing the connect-time guard (the TOCTOU case: a folder moved/symlink-swapped
    // into a denied path after it was connected). Starting indexing must refuse it.
    const seeded = seedStore(tmp);
    const deniedRoot = join(tmp, ".aws");
    mkdirSync(deniedRoot, { recursive: true });
    writeFileSync(join(deniedRoot, "credentials"), "[default]\n", "utf8");
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-denied" as KnowledgeSourceId,
      displayName: "denied",
      tags: [],
      scope: { kind: "folder", rootPath: deniedRoot, recursive: true },
    });
    seeded.store.close();

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("denied");
  });

  it("refuses a non-existent source path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: join(tmp, "no-such-dir"), recursive: true },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
  });

  it("returns 404 when connecting a source to a missing capsule", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const docsRoot = join(tmp, "manuals");
    mkdirSync(docsRoot, { recursive: true });

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "folder", rootPath: docsRoot, recursive: true },
        }),
        params: { capsuleId: "cap-missing" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(404);
  });

  it("composes a non-destructive capsule set from existing capsules", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", { displayName: "Quarterly Review", capsuleIds: ["cap-1"] }),
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(result.body).toMatchObject({
      capsuleSet: { displayName: "Quarterly Review", capsuleCount: 1, capsuleIds: ["cap-1"] },
    });
    // Non-destructive: the member capsule is unchanged (still resolvable on its own).
    const detail = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(detail.status).toBe(200);
  });

  // Audit regression (0.3.0): capsule-set-compose.tsx documents that "incompatible embedding
  // identities across members are rejected server-side and surfaced here as a 400 — the UI cannot
  // pre-validate identity". No such validation existed, so the documented 400 could never happen and
  // a set mixing embedding spaces was created and offered as a grounding source.
  it("rejects a capsule set whose members live in different embedding spaces with a 400", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    createCapsule(seeded.store, {
      id: capsuleId("cap-other-space"),
      displayName: "Other Space Capsule",
      tags: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: {
        provider: "openai",
        modelId: "text-embedding-3-large",
        vectorDimensions: 3072,
        vectorMetric: "cosine",
      },
      lifecycleState: "ready",
      storageReference: "capsules/cap-other-space",
    });
    seeded.store.close();

    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", {
        displayName: "Mixed Spaces",
        capsuleIds: ["cap-1", "cap-other-space"],
      }),
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toMatch(/must share one embedding identity/u);

    // The set was never created: the listing still has none.
    const listed = await handleListLocalKnowledgeCapsuleSets(baseCtx(tmp, "GET"), depsFor(tmp));
    expect(listed.status).toBe(200);
    expect((listed.body as { capsuleSets: readonly unknown[] }).capsuleSets).toHaveLength(0);
  });

  it("deletes a capsule set (#1929 audit fix), leaving member capsules unchanged", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const created = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", { displayName: "Quarterly Review", capsuleIds: ["cap-1"] }),
      depsFor(tmp),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const capsuleSetId = (created.body as { capsuleSet: { id: string } }).capsuleSet.id;

    const deleted = await handleDeleteLocalKnowledgeCapsuleSet(
      { ...baseCtx(tmp, "DELETE"), params: { capsuleSetId } },
      depsFor(tmp),
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body).toMatchObject({ ok: true, capsuleSetId });

    const list = await handleListLocalKnowledgeCapsuleSets(baseCtx(tmp, "GET"), depsFor(tmp));
    expect(list.body).toMatchObject({ capsuleSets: [] });

    // Non-destructive: the member capsule is unaffected by the set's deletion.
    const detail = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(detail.status).toBe(200);
  });

  it("returns 404 when deleting a capsule set that does not exist", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const result = await handleDeleteLocalKnowledgeCapsuleSet(
      { ...baseCtx(tmp, "DELETE"), params: { capsuleSetId: "set-missing" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(404);
  });

  it("rejects a capsule set with an empty displayName", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", { displayName: "   ", capsuleIds: ["cap-1"] }),
      depsFor(tmp),
    );
    expect(result.status).toBe(400);
  });

  it("rejects capsule-set display metadata that is not evidence-safe", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", {
        displayName: "https://gateway.example.test/v1?client_secret=value",
        description: "/Users/alice/private/customer.pdf",
        capsuleIds: ["cap-1"],
      }),
      depsFor(tmp),
    );
    const body = JSON.stringify(result.body);

    expect(result.status).toBe(400);
    expect(body).toContain("evidence-safe");
    expect(body).not.toContain("gateway.example.test");
    expect(body).not.toContain("client_secret");
    expect(body).not.toContain("/Users/alice");
  });

  it("rejects capsule-set descriptions that are not evidence-safe", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", {
        displayName: "Quarterly Review",
        description: "/Users/alice/private/customer.pdf?client_secret=value",
        capsuleIds: ["cap-1"],
      }),
      depsFor(tmp),
    );
    const body = JSON.stringify(result.body);

    expect(result.status).toBe(400);
    expect(body).toContain("evidence-safe");
    expect(body).not.toContain("client_secret");
    expect(body).not.toContain("/Users/alice");
  });

  it("rejects a capsule set with an empty capsuleIds array", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", { displayName: "Set", capsuleIds: [] }),
      depsFor(tmp),
    );
    expect(result.status).toBe(400);
  });

  it("rejects a capsule set with duplicate capsule ids", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", { displayName: "Set", capsuleIds: ["cap-1", "cap-1"] }),
      depsFor(tmp),
    );
    expect(result.status).toBe(400);
  });

  it("rejects a capsule set exceeding the member cap", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const tooMany = Array.from({ length: 17 }, (_, i) => `cap-${String(i)}`);
    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", { displayName: "Set", capsuleIds: tooMany }),
      depsFor(tmp),
    );
    expect(result.status).toBe(400);
  });

  it("returns 404 when a capsule set references an unknown capsule", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleCreateLocalKnowledgeCapsuleSet(
      baseCtx(tmp, "POST", { displayName: "Set", capsuleIds: ["cap-does-not-exist"] }),
      depsFor(tmp),
    );
    expect(result.status).toBe(404);
  });

  it("renames a capsule via PATCH (displayName + description)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", { displayName: "Renamed Capsule", description: "Updated desc" }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({
      capsule: { displayName: "Renamed Capsule", description: "Updated desc" },
    });
  });

  it("rejects an empty capsule PATCH (no displayName or description)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleUpdateLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "PATCH", {}), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(result.status).toBe(400);
  });

  it("rejects a metadata-only capsule PATCH (metadata persistence not yet supported)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", { metadata: { team: "platform" } }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );
    expect(result.status).toBe(400);
  });

  it("updates contextual retrieval settings via PATCH and reports re-index-required health", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    seedIndexedChunk(store, capId, docsRoot);
    store.close();

    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", {
          contextualRetrieval: {
            enabled: true,
            modelId: "context-chat",
            strict: false,
            maxContextChars: 320,
            documentContextMaxChars: 8000,
          },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp, gatewayConfigWithChatModels(["context-chat"])),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({
      capsule: {
        lifecycleState: "stale",
        contextualRetrieval: {
          enabled: true,
          modelId: "context-chat",
          strict: false,
          maxContextChars: 320,
          documentContextMaxChars: 8000,
        },
      },
    });
    const body = result.body as { readonly health: CapsuleHealth };
    expect(body.health.staleReasons).toContain(
      "Contextual retrieval settings changed. Run full rebuild / rechunk to rebuild retrieval text.",
    );
    expect(body.health.contextualRetrieval).toMatchObject({
      enabled: true,
      source: "capsule",
      status: "rebuild-required",
      rebuildRequired: true,
      staleChunkCount: 1,
      modelId: "context-chat",
    });
  });

  it("does not mark legacy raw chunks stale when no contextual retrieval policy is active", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    seedIndexedChunk(store, capId, docsRoot);
    store._internal.db
      .prepare(
        "UPDATE chunks SET contextual_retrieval_key = NULL, context_status = NULL WHERE capsule_id = :c",
      )
      .run({ c: capId });
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const body = result.body as { readonly health: CapsuleHealth };
    expect(body.health.staleReasons).not.toContain(
      "Contextual retrieval settings changed. Run full rebuild / rechunk to rebuild retrieval text.",
    );
  });

  it("rejects invalid contextual retrieval PATCH payloads", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", {
          contextualRetrieval: { enabled: true, modelId: "bad\u0001model" },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("contextualRetrieval.modelId");
  });

  it("applies a valid modelUsePolicy PATCH and reflects it in the capsule response", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", { modelUsePolicy: sealedLocalPodModelUsePolicy() }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(
      (result.body as { readonly capsule: { readonly modelUsePolicy?: unknown } }).capsule
        .modelUsePolicy,
    ).toEqual(sealedLocalPodModelUsePolicy());
  });

  it("rejects policy PATCH payloads that would echo unsafe capsule labels", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", {
          displayName: "/Users/alice/private/customer.pdf?client_secret=value",
          modelUsePolicy: sealedLocalPodModelUsePolicy(),
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("displayName");
    expect(JSON.stringify(result.body)).toContain("evidence-safe");
  });

  it("rejects a malformed modelUsePolicy PATCH with 400 instead of coercing it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();

    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", {
          modelUsePolicy: {
            schemaVersion: "1",
            mode: "sealed-local",
            operations: { externalEmbeddings: "maybe" },
          },
        }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
  });

  it("returns 404 when PATCHing a missing capsule", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleUpdateLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "PATCH", { displayName: "X" }),
        params: { capsuleId: "cap-missing" },
      },
      depsFor(tmp),
    );
    expect(result.status).toBe(404);
  });

  it("creates a draft capsule with the default Local Knowledge policy", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);

    const result = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "New Capsule", description: "Created from UI" }),
      depsFor(tmp),
    );

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      capsule: {
        displayName: "New Capsule",
        description: "Created from UI",
        lifecycleState: "draft",
        retrievalEffort: "default",
        outputMode: "snippets",
        answerGroundingPolicy: "require-citations",
      },
    });
    const created = result.body as {
      readonly capsule: { readonly storageReference: string };
    };
    expect(created.capsule.storageReference).toMatch(/^capsules\//);

    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const capsules = listCapsules(verify);
    verify.close();
    expect(capsules).toHaveLength(1);
    expect(capsules[0]).toMatchObject({
      displayName: "New Capsule",
      lifecycleState: "draft",
      sourceIds: [],
    });
  });

  it("creates a draft without waiting for the embedding provider", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const embeddingRequest = vi.fn((): Promise<OpenAIEmbeddingOutcome> =>
      Promise.resolve({ ok: false as const, kind: "timeout" as const }),
    );
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      localKnowledgeEmbeddingRequest: embeddingRequest,
    };

    const result = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Provider Independent Draft" }),
      deps,
    );

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      capsule: {
        displayName: "Provider Independent Draft",
        lifecycleState: "draft",
      },
    });
    expect(embeddingRequest).not.toHaveBeenCalled();
  });

  it("persists the indexing job before awaiting embedding preflight", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot);
    writeFileSync(join(docsRoot, "small.md"), "# Small\n\nOne document.\n", "utf8");
    const embeddingStarted = deferred<undefined>();
    const embeddingResult = deferred<OpenAIEmbeddingOutcome>();
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      localKnowledgeEmbeddingRequest: vi.fn(() => {
        embeddingStarted.resolve(undefined);
        return embeddingResult.promise;
      }),
    };
    const created = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Visible Index Start" }),
      deps,
    );
    const body = created.body as { readonly capsule: { readonly id: KnowledgeCapsuleId } };
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, body.capsule.id, {
      id: "src-visible-index-start" as KnowledgeSourceId,
      displayName: "Small",
      tags: [],
      scope: { kind: "files", rootPath: docsRoot, files: ["small.md"] },
    });
    store.close();

    const indexing = handleStartLocalKnowledgeCapsuleIndexing(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: body.capsule.id } },
      deps,
    );
    await embeddingStarted.promise;
    const duringPreflight = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const jobs = duringPreflight._internal.db
      .prepare("SELECT COUNT(*) AS n FROM indexing_jobs WHERE capsule_id = :c")
      .get({ c: body.capsule.id }) as { readonly n: number };
    duringPreflight.close();
    embeddingResult.resolve({
      ok: true,
      value: {
        vector: new Float32Array(1536).fill(0.5),
        modelId: "text-embedding-3-small",
      },
    });
    await indexing;

    expect(jobs.n).toBe(1);
  });

  it("keeps body-free failure frames on a detached run that fails before orchestration", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot);
    writeFileSync(join(docsRoot, "secret.md"), "customer body must not appear", "utf8");
    const seeded = seedStore(tmp);
    addSourceToCapsule(seeded.store, seeded.capId, {
      id: "src-pre-orchestrator-failure" as KnowledgeSourceId,
      displayName: "Docs",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    seeded.store.close();
    const events: ServerLogEvent[] = [];
    const sink: ServerLogSink = {
      write: (event): void => {
        events.push(event);
      },
    };
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const rejectedValue = `private migration failure at ${docsRoot}`;
    storeOpenFault.message = rejectedValue;
    storeOpenFault.failOnCall = storeOpenFault.callCount + 2;

    const accepted = await handleStartLocalKnowledgeCapsuleIndexing(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: seeded.capId } },
      depsFor(tmp),
    );
    expect(accepted.status).toBe(202);
    await awaitDetachedCapsuleIndexing(String(seeded.capId));

    const failed = events.find((event) => event.op === "indexing.detached-run.failed");
    expect(failed).toMatchObject({
      errorKind: "internal",
      extra: { stage: "pre-orchestrator", failureKind: "Error", causeChain: ["TypeError"] },
    });
    expect(failed?.extra?.frames).toEqual(
      expect.arrayContaining([expect.stringMatching(/^packages\/keiko-server\/src\//u)]),
    );
    expect(JSON.stringify(failed)).not.toContain(rejectedValue);
    expect(JSON.stringify(failed)).not.toContain(docsRoot);
    expect(JSON.stringify(failed)).not.toContain("customer body must not appear");

    // Activity Log proof (#3532): the captured event, formatted exactly as the production file
    // sink persists it, resolves indexing.detached-run.failed for the op-catalog.
    const failedProof = expectActivityLogProof(
      "indexing.detached-run.failed.line",
      formatActivityLogProofLine(failed ?? {}),
    );
    expect(failedProof).toMatchObject({
      stage: "pre-orchestrator",
      failureKind: "Error",
      causeChain: ["TypeError"],
    });

    // The failed launch must release its capsule slot, or every later start answers 409.
    const retried = await handleStartLocalKnowledgeCapsuleIndexing(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: seeded.capId } },
      depsFor(tmp),
    );
    expect(retried.status).toBe(202);
    await awaitDetachedCapsuleIndexing(String(seeded.capId));
  });

  it("answers 202 with the job id while the run is still in flight — the request never carries the job", async () => {
    // 2026-08 field review: the start route awaited the WHOLE indexing job inside one HTTP
    // POST — a multi-hour pending response, decoupled from the UI by any transport blip. The
    // admission must return the moment the job is admitted, naming the job it launched; the
    // persisted job row carries the run.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot);
    writeFileSync(join(docsRoot, "doc.md"), "# Doc\n\nOne document.\n", "utf8");
    const embeddingResult = deferred<OpenAIEmbeddingOutcome>();
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      localKnowledgeEmbeddingRequest: vi.fn(() => embeddingResult.promise),
    };
    const created = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Detached Start" }),
      deps,
    );
    const body = created.body as { readonly capsule: { readonly id: KnowledgeCapsuleId } };
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, body.capsule.id, {
      id: "src-detached" as KnowledgeSourceId,
      displayName: "Docs",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    // The admission resolves although the embedding — and therefore the job — is still
    // pending. Under the old synchronous contract this await would deadlock: the response
    // could not exist before the embedding we only resolve BELOW.
    const accepted = await handleStartLocalKnowledgeCapsuleIndexing(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: body.capsule.id } },
      deps,
    );
    expect(accepted.status).toBe(202);
    const acceptedBody = accepted.body as { readonly ok: boolean; readonly jobId?: string };
    expect(acceptedBody.ok).toBe(true);
    expect(acceptedBody.jobId).toBeDefined();
    // The detached run persists its job row as RUNNING while the embedding — which only the
    // code below resolves — is still pending: the response existed before the run could have
    // finished. (A flag flipped after this line could never fail; the row status can.)
    const inFlight = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const runningStatus = (): string | undefined =>
      (
        inFlight._internal.db
          .prepare("SELECT status FROM indexing_jobs WHERE capsule_id = :c")
          .get({ c: body.capsule.id }) as { readonly status: string } | undefined
      )?.status;
    await waitUntil(() => runningStatus() !== undefined);
    expect(runningStatus()).toBe("running");
    inFlight.close();

    // A duplicate POST inside the launch/run window must refuse, not race the in-flight run.
    const duplicate = await handleStartLocalKnowledgeCapsuleIndexing(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: body.capsule.id } },
      deps,
    );
    expect(duplicate.status).toBe(409);

    embeddingResult.resolve({
      ok: true,
      value: { vector: new Float32Array(1536).fill(0.5), modelId: "text-embedding-3-small" },
    });
    await awaitDetachedCapsuleIndexing(String(body.capsule.id));

    // The 202 named exactly the job the run persisted.
    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const row = verify._internal.db
      .prepare("SELECT id, status FROM indexing_jobs WHERE capsule_id = :c")
      .get({ c: body.capsule.id }) as { readonly id: string; readonly status: string };
    verify.close();
    expect(row.id).toBe(acceptedBody.jobId);
    expect(row.status).toBe("succeeded");
  });

  it("threads operator discovery bounds from env and surfaces the truncation warning in capsule health", async () => {
    // 2026-08 field review: buildIndexingOptions passed no discoveryOptions, so the built-in
    // 5,000-file default was an unraisable hard ceiling and a truncated walk left only a
    // buried job-history diagnostic while the pod reported ready. The env bound must reach
    // the walk, and the truncation must surface as a capsule-health quality warning.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot);
    for (const name of ["a", "b", "c"]) {
      writeFileSync(join(docsRoot, `${name}.md`), `# ${name}\n\nDocument ${name}.\n`, "utf8");
    }
    const base = depsFor(tmp);
    const deps: UiHandlerDeps = {
      ...base,
      env: { KEIKO_LOCAL_KNOWLEDGE_MAX_DISCOVERY_FILES: "2" },
    };
    const created = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Truncated Corpus" }),
      deps,
    );
    const body = created.body as { readonly capsule: { readonly id: KnowledgeCapsuleId } };
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, body.capsule.id, {
      id: "src-truncated" as KnowledgeSourceId,
      displayName: "Docs",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const indexed = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: body.capsule.id } },
      deps,
    );
    expect(indexed.status).toBe(202);
    const detail = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: body.capsule.id } },
      deps,
    );
    const health = (detail.body as { health: { qualityWarnings: readonly string[] } }).health;
    expect(
      health.qualityWarnings.some((warning) =>
        warning.includes("KEIKO_LOCAL_KNOWLEDGE_MAX_DISCOVERY_FILES"),
      ),
    ).toBe(true);
  });

  it("threads the operator-configured provider timeoutMs into every indexing embed call", async () => {
    // 0.3.12 adversarial-review finding: the embedding adapter factory dropped
    // provider.timeoutMs, so chunk embeds silently ran at the adapter's built-in 30s while the
    // readiness probes honoured the configured value — raising the timeout visibly fixed the
    // probe and did nothing for indexing, sending the operator's diagnosis in circles.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot);
    writeFileSync(join(docsRoot, "small.md"), "# Small\n\nOne document.\n", "utf8");
    const config = gatewayConfig("text-embedding-3-small");
    const raised: GatewayConfig = {
      ...config,
      providers: config.providers.map((provider) => ({ ...provider, timeoutMs: 123_456 })),
    };
    const deps = depsFor(tmp, raised);
    const created = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Timeout Threading" }),
      deps,
    );
    const body = created.body as { readonly capsule: { readonly id: KnowledgeCapsuleId } };
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, body.capsule.id, {
      id: "src-timeout-threading" as KnowledgeSourceId,
      displayName: "Small",
      tags: [],
      scope: { kind: "files", rootPath: docsRoot, files: ["small.md"] },
    });
    store.close();

    const indexed = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: body.capsule.id } },
      deps,
    );
    expect(indexed.status).toBe(202);
    const seam = deps.localKnowledgeEmbeddingRequest as ReturnType<typeof vi.fn>;
    const timeouts = seam.mock.calls.map((call) => (call[0] as OpenAIEmbeddingRequest).timeoutMs);
    expect(timeouts.length).toBeGreaterThan(0);
    expect(timeouts.every((value) => value === 123_456)).toBe(true);
  });

  it("indexes a capsule pinned to the second of two same-id providers instead of dying silently", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot);
    writeFileSync(join(docsRoot, "guide.md"), "# Guide\n\nAliased endpoint document.\n", "utf8");

    // Customer dead end (LiteLLM debugging leftover): TWO gateway entries share one model id.
    // The strict first-match lookup always lands on the STALE first entry, while this capsule
    // is pinned to the second endpoint's fingerprint. The handler's alias resolution finds the
    // right provider — the job runner must USE that resolution instead of re-deriving strictly
    // and dying as a silent job-failed with an empty jobId, no job row, and no diagnostics.
    const sharedModelId = "multilingual-e5-large";
    const staleProvider = {
      modelId: sharedModelId,
      baseUrl: "https://stale.llm.test/v1",
      apiKey: "redacted",
      timeoutMs: 30_000,
      maxRetries: 1,
      retryBaseDelayMs: 100,
    };
    const activeProvider = { ...staleProvider, baseUrl: "https://active.llm.test/v1" };
    const config: GatewayConfig = {
      providers: [staleProvider, activeProvider],
      circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
      capabilities: [embeddingCapability(sharedModelId)],
    };
    const embeddingEndpoints: string[] = [];
    const deps: UiHandlerDeps = {
      ...depsFor(tmp, config),
      localKnowledgeEmbeddingRequest: vi.fn((request: OpenAIEmbeddingRequest) => {
        embeddingEndpoints.push(request.endpoint);
        return Promise.resolve({
          ok: true as const,
          value: {
            vector: Float32Array.from({ length: 1536 }, (_, index) => index / 1000),
            modelId: request.modelId,
          },
        });
      }),
    };

    const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: tmp });
    const store = openKnowledgeStore({ dbPath });
    const capId = capsuleId("cap-alias-pinned");
    createCapsule(store, {
      id: capId,
      displayName: "Customer Pod",
      tags: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: {
        // Frozen fingerprint of https://active.llm.test/v1, generated ONCE outside this test
        // (sha256 of the normalized URL, first 16 hex chars) — deliberately NOT computed with
        // the production formula so the fixture cannot drift in lockstep with it.
        provider: "openai-compatible:edabf9f4b4ce11dd",
        modelId: sharedModelId,
        vectorDimensions: 1536,
        vectorMetric: "cosine",
      },
      lifecycleState: "draft",
      storageReference: "capsules/cap-alias-pinned",
    });
    addSourceToCapsule(store, capId, {
      id: "src-alias" as KnowledgeSourceId,
      displayName: "Docs",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", {}), params: { capsuleId: capId } },
      deps,
    );

    const after = openKnowledgeStore({ dbPath });
    const jobs = after._internal.db
      .prepare("SELECT COUNT(*) AS n FROM indexing_jobs WHERE capsule_id = :c")
      .get({ c: capId }) as { readonly n: number };
    after.close();
    expect(result.status).toBe(202);
    expect(jobs.n).toBeGreaterThanOrEqual(1);
    // The job must run against the ACTIVE endpoint the handler resolved — a runner that fell
    // back to the stale first-match entry would still satisfy the counts above.
    expect(embeddingEndpoints.length).toBeGreaterThan(0);
    for (const endpoint of embeddingEndpoints) {
      expect(endpoint.startsWith("https://active.llm.test/v1")).toBe(true);
    }
  });

  it("blocks capsule creation when no embedding-capable model is configured", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);

    const result = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Chat Only Capsule" }),
      depsFor(tmp, gatewayConfig("gpt-oss-120b")),
    );

    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).toContain("embedding-capable");
  });

  it("lists persisted capsules without pod projection by default", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store } = seedStore(tmp);
    store.close();

    const result = await handleListLocalKnowledgeCapsules(baseCtx(tmp, "GET"), depsFor(tmp));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsules: [
        {
          id: "cap-1",
          displayName: "Audit Capsule",
          lifecycleState: "ready",
          sourceCount: 0,
        },
      ],
    });
    expect(JSON.stringify(result.body)).not.toContain("knowledgePods");
    expect(JSON.stringify(result.body)).not.toContain(tmp);
  });

  it("lists persisted capsules with opt-in additive pod summaries", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store } = seedStore(tmp);
    store.close();

    const result = await handleListLocalKnowledgeCapsules(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsules: [
        {
          id: "cap-1",
          displayName: "Audit Capsule",
          lifecycleState: "ready",
          sourceCount: 0,
        },
      ],
      knowledgePods: [
        {
          id: "cap-1",
          kind: "pod",
          displayName: "Audit Capsule",
          readiness: "degraded",
          counts: {
            capsuleCount: 1,
            sourceCount: 0,
            documentCount: 0,
            chunkCount: 0,
            vectorCount: 0,
          },
          privacy: {
            localFirst: true,
            rawContentExposed: false,
            privatePathsExposed: false,
          },
          compatibility: {
            backingKind: "knowledge-capsule",
            migrationRequired: false,
            persistedStateRenamed: false,
          },
        },
      ],
    });
    expect(JSON.stringify(result.body)).not.toContain(tmp);
  });

  it("redacts legacy capsule display names in opt-in pod list responses", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    updateCapsuleDetails(store, capId, {
      displayName: "/Users/alice/private/customer.pdf?client_secret=value",
    });
    store.close();

    const result = await handleListLocalKnowledgeCapsules(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );
    const body = JSON.stringify(result.body);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsules: [{ id: "cap-1", displayName: "Knowledge Pod" }],
      knowledgePods: [{ id: "cap-1", displayName: "Knowledge Pod" }],
    });
    expect(body).not.toContain("/Users/alice");
    expect(body).not.toContain("client_secret");
  });

  it("fails closed when capsule pod summary validation rejects corrupt state", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    store._internal.db
      .prepare("UPDATE capsules SET lifecycle_state = 'published' WHERE id = :c")
      .run({ c: capId });
    store.close();

    const result = await handleListLocalKnowledgeCapsules(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );

    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).toContain("Local knowledge storage is unavailable.");
    expect(JSON.stringify(result.body)).not.toContain("published");
  });

  it("does not fail closed on the capsules endpoint when an unrelated capsule set is corrupt", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "Audit Pod Set",
      tags: [],
      capsuleIds: [capId],
    });
    store._internal.db
      .prepare("UPDATE schema_meta SET key = 'capsule_set:/tmp/set-1' WHERE key = :k")
      .run({ k: "capsule_set:set-1" });
    store._internal.db
      .prepare("UPDATE capsule_set_members SET set_id = '/tmp/set-1' WHERE set_id = :s")
      .run({ s: "set-1" });
    store.close();

    const result = await handleListLocalKnowledgeCapsules(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsules: [{ id: capId, displayName: "Audit Capsule" }],
      knowledgePods: [{ id: capId, kind: "pod" }],
    });
    expect(JSON.stringify(result.body)).not.toContain("/tmp/set-1");
  });

  it("does not fail closed on the capsule-sets endpoint when an unrelated standalone capsule is corrupt", async () => {
    // AUDIT-E1815-003: mirrors the capsules-endpoint regression test above in the opposite
    // direction. listKnowledgePodSummaries() sets pods=[] for kind==="pod-set", so a corrupt
    // standalone capsule that belongs to no set must never 503 the capsule-sets listing.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "Audit Pod Set",
      tags: [],
      capsuleIds: [capId],
    });
    const unrelatedCapId = capsuleId("cap-unrelated");
    createCapsule(store, {
      id: unrelatedCapId,
      displayName: "Unrelated Capsule",
      tags: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: {
        provider: "openai",
        modelId: "text-embedding-3-small",
        vectorDimensions: 1536,
        vectorMetric: "cosine",
      },
      lifecycleState: "ready",
      storageReference: "capsules/cap-unrelated",
    });
    store._internal.db
      .prepare("UPDATE capsules SET vector_metric = 'manhattan' WHERE id = :c")
      .run({ c: unrelatedCapId });
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsuleSets: [{ id: "set-1", displayName: "Audit Pod Set" }],
      knowledgePods: [{ id: "set-1", kind: "pod-set" }],
    });
    expect(JSON.stringify(result.body)).not.toContain("manhattan");
  });

  it("lists persisted capsule sets without pod projection by default", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "Audit Pod Set",
      tags: ["audit"],
      capsuleIds: [capId],
    });
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(baseCtx(tmp, "GET"), depsFor(tmp));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsuleSets: [
        {
          id: "set-1",
          displayName: "Audit Pod Set",
          capsuleCount: 1,
        },
      ],
    });
    expect(JSON.stringify(result.body)).not.toContain("knowledgePods");
  });

  it("redacts legacy capsule-set display names in default list responses", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "/Users/alice/private/customer.pdf?client_secret=value",
      tags: ["audit"],
      capsuleIds: [capId],
    });
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(baseCtx(tmp, "GET"), depsFor(tmp));
    const body = JSON.stringify(result.body);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsuleSets: [{ id: "set-1", displayName: "Knowledge Pod Set" }],
    });
    expect(body).not.toContain("/Users/alice");
    expect(body).not.toContain("client_secret");
    expect(body).not.toContain("customer.pdf");
    expect(body).not.toContain("knowledgePods");
  });

  it("lists persisted capsule sets with opt-in additive pod-set summaries", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "Audit Pod Set",
      tags: ["audit"],
      capsuleIds: [capId],
    });
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsuleSets: [
        {
          id: "set-1",
          displayName: "Audit Pod Set",
          capsuleCount: 1,
        },
      ],
      knowledgePods: [
        {
          id: "set-1",
          kind: "pod-set",
          displayName: "Audit Pod Set",
          readiness: "degraded",
          counts: { capsuleCount: 1, sourceCount: 0 },
          compatibility: {
            backingKind: "capsule-set",
            capsuleIds: [capId],
            migrationRequired: false,
            persistedStateRenamed: false,
          },
        },
      ],
    });
    expect(JSON.stringify(result.body)).not.toContain("doc-1#u0#c3");
  });

  // One pod left behind by a change of the search model: the set still answers from the other. Both
  // left behind: it answers nothing. A broken pod outside the set has no say in either.
  it("tells a set with a pod left behind from one that no longer answers", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    const { embeddingModelIdentity, modelUsePolicy } = getCapsule(store, capId) ?? {};
    if (embeddingModelIdentity === undefined || modelUsePolicy === undefined) {
      throw new TypeError("expected the seeded pod");
    }
    const another = (id: string, modelId: string): KnowledgeCapsuleId => {
      createCapsule(store, {
        id: capsuleId(id),
        displayName: id,
        tags: [],
        retrievalEffort: "default",
        outputMode: "snippets",
        answerGroundingPolicy: "require-citations",
        modelUsePolicy,
        embeddingModelIdentity: { ...embeddingModelIdentity, modelId },
        lifecycleState: "ready",
        storageReference: `capsules/${id}`,
      });
      return capsuleId(id);
    };
    const left = another("cap-left", "earlier-model");
    const leftToo = another("cap-left-too", "earlier-model");
    another("cap-broken", embeddingModelIdentity.modelId);
    const set = (id: string, capsuleIds: readonly KnowledgeCapsuleId[]): void => {
      createCapsuleSet(store, { id: id as CapsuleSetId, displayName: id, tags: [], capsuleIds });
    };
    set("set-one", [capId, left]);
    set("set-all", [left, leftToo]);
    const failed = another("cap-failed", "earlier-model");
    updateCapsuleState(store, failed, "error");
    set("set-failed", [left, failed]);
    store._internal.db
      .prepare("UPDATE capsules SET model_use_policy_json = '{' WHERE id = 'cap-broken'")
      .run();
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const { knowledgePods } = result.body as {
      readonly knowledgePods: readonly KnowledgePodSummary[];
    };
    const state = Object.fromEntries(
      knowledgePods.map((pod) => [
        pod.id,
        [pod.readiness === "stale", pod.retrieval.embeddingCompatibilityStatus],
      ]),
    );
    expect(state).toEqual({
      "set-one": [false, "incompatible"],
      "set-all": [true, "incompatible"],
      // It keeps the state it has: a failed run is not "needs processing".
      "set-failed": [false, "incompatible"],
    });
  });

  it("redacts legacy capsule-set display names in opt-in pod-set list responses", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "https://gateway.example.test/v1?client_secret=value",
      tags: ["audit"],
      capsuleIds: [capId],
    });
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );
    const body = JSON.stringify(result.body);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsuleSets: [{ id: "set-1", displayName: "Knowledge Pod Set" }],
      knowledgePods: [{ id: "set-1", displayName: "Knowledge Pod Set" }],
    });
    expect(body).not.toContain("https://gateway.example.test");
    expect(body).not.toContain("client_secret");
  });

  it("fails closed when pod-set summary validation rejects corrupt set state", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "Audit Pod Set",
      tags: [],
      capsuleIds: [capId],
    });
    store._internal.db
      .prepare("UPDATE schema_meta SET key = 'capsule_set:/tmp/set-1' WHERE key = :k")
      .run({ k: "capsule_set:set-1" });
    store._internal.db
      .prepare("UPDATE capsule_set_members SET set_id = '/tmp/set-1' WHERE set_id = :s")
      .run({ s: "set-1" });
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );

    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).toContain("Local knowledge storage is unavailable.");
    expect(JSON.stringify(result.body)).not.toContain("/tmp/set-1");
  });

  it("fails closed when pod-set member summary validation rejects corrupt state", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "Audit Pod Set",
      tags: [],
      capsuleIds: [capId],
    });
    store._internal.db
      .prepare("UPDATE capsules SET vector_metric = 'manhattan' WHERE id = :c")
      .run({ c: capId });
    store.close();

    const result = await handleListLocalKnowledgeCapsuleSets(
      knowledgePodsCtx(tmp, "GET"),
      depsFor(tmp),
    );

    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).toContain("Local knowledge storage is unavailable.");
    expect(JSON.stringify(result.body)).not.toContain("manhattan");
  });

  it("reads configured Pod health while another connection has the write lock", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    try {
      const ocrPage = vi.fn<OcrAdapter["ocrPage"]>(() => {
        store._internal.db.exec("BEGIN IMMEDIATE");
        return Promise.resolve({ ok: false, reason: "ocr-not-configured" });
      });
      const result = await handleGetLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "GET"), params: { capsuleId: capId } },
        { ...depsFor(tmp), localKnowledgeOcrAdapter: { kind: "ocr", ocrPage } },
      );
      expect(ocrPage).toHaveBeenCalledOnce();
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ capsule: { id: capId }, health: { chunkCount: 0 } });
    } finally {
      store.close();
    }
  });

  it("returns 404 if the Pod disappears during capability discovery", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    try {
      const ocrPage = vi.fn<OcrAdapter["ocrPage"]>(() => {
        deleteCapsule(store, capId);
        return Promise.resolve({ ok: false, reason: "ocr-not-configured" });
      });
      const result = await handleGetLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "GET"), params: { capsuleId: capId } },
        { ...depsFor(tmp), localKnowledgeOcrAdapter: { kind: "ocr", ocrPage } },
      );
      expect(ocrPage).toHaveBeenCalledOnce();
      expect(result.status).toBe(404);
      expect(JSON.stringify(result.body)).not.toContain("Audit Capsule");
    } finally {
      store.close();
    }
  });

  it("reads one Pod version when an indexing job finishes during capability discovery", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    updateCapsuleState(store, capId, "indexing");
    try {
      const ocrPage = vi.fn<OcrAdapter["ocrPage"]>(() => {
        seedIndexedChunk(store, capId, tmp);
        store._internal.db
          .prepare(
            `INSERT INTO indexing_jobs (
              id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents,
              processed_documents, failed_documents, skipped_documents, cancellation_requested
            ) VALUES ('job-finished', :c, '["src-context"]', 12, 13, 'succeeded', 1, 1, 0, 0, 0)`,
          )
          .run({ c: capId });
        updateCapsuleState(store, capId, "ready");
        return Promise.resolve({ ok: false, reason: "ocr-not-configured" });
      });

      const result = await handleGetLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "GET"), params: { capsuleId: capId } },
        { ...depsFor(tmp), localKnowledgeOcrAdapter: { kind: "ocr", ocrPage } },
      );

      expect(ocrPage).toHaveBeenCalledOnce();
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        capsule: { sourceIds: ["src-context"], lifecycleState: "ready" },
        health: { sourceIds: ["src-context"], chunkCount: 1 },
        sources: [{ sourceId: "src-context", indexedCount: 1 }],
        indexingJobs: [{ id: "job-finished", status: "succeeded", processedDocuments: 1 }],
        indexingJobsTotal: 1,
      });
    } finally {
      store.close();
    }
  });

  it("returns capsule detail with health, source stats, diagnostics, and jobs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs"), recursive: true },
    });
    store._internal.db
      .prepare(
        "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-1', :c, 'src-1', 'policy.txt', 10, 'text/plain', 'aa', 'text', '1', 10, 'failed', 'policy.txt')",
      )
      .run({ c: capId });
    store._internal.db
      .prepare(
        "INSERT INTO parser_diagnostics (id, capsule_id, document_id, severity, code, message, page_number, created_at) VALUES ('diag-1', :c, 'doc-1', 'error', 'PARSE_ERR', 'Parser failed', 1, 11)",
      )
      .run({ c: capId });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-1', :c, '[\"src-1\"]', 12, 13, 'failed', 1, 0, 1, 0, 'PARSE_ERR', 'Parser failed', NULL, 0)",
      )
      .run({ c: capId });
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      capsule: { id: "cap-1", displayName: "Audit Capsule" },
      health: {
        capsuleId: "cap-1",
        failedDocuments: 1,
        unsupportedDocuments: 0,
        unsupportedGuidanceCodes: [],
        vectorCompatible: true,
      },
      sources: [{ sourceId: "src-1", displayName: "Policies", failedCount: 1 }],
      parserDiagnostics: [
        {
          code: "PARSE_ERR",
          safeDisplayName: "policy.txt",
          message: "Parser failed",
          pageNumber: 1,
        },
      ],
      indexingJobs: [{ id: "job-1", status: "failed", failedDocuments: 1 }],
    });
  });

  it.each([
    ["unreadable JSON", "{broken"],
    ["a list that is no list of ids", "[1,2]"],
  ])("opens the pod beside a job entry with %s", async (_name, sourceIdsJson) => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-damaged', :c, :sources, 12, 13, 'who-knows', 1, 1, 0, 0, NULL, NULL, NULL, 0)",
      )
      .run({ c: capId, sources: sourceIdsJson });
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      indexingJobs: [{ id: "job-damaged", sourceIds: [], status: "failed" }],
    });
  });

  it("answers one Pod detail from one state while another process writes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId, dbPath } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs"), recursive: true },
    });
    // A damaged entry makes the route report between reading the history and reading the health.
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-damaged', :c, '[]', 12, 13, 'who-knows', 1, 1, 0, 0, NULL, NULL, NULL, 0)",
      )
      .run({ c: capId });
    store.close();
    let written = 0;
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      diagnostics: {
        record: () => {
          const other = openKnowledgeStore({ dbPath });
          written += Number(
            other._internal.db
              .prepare(
                "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-new', :c, 'src-1', 'new.txt', 10, 'text/plain', 'bb', 'text', '1', 10, 'extracted', 'new.txt')",
              )
              .run({ c: capId }).changes,
          );
          other.close();
        },
      },
    };

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(written).toBe(1);
    expect(result.body).toMatchObject({ health: { documentCount: 0 } });
  });

  it("counts unsupported documents in skipped health totals", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs"), recursive: true },
    });
    store._internal.db
      .prepare(
        "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-1', :c, 'src-1', 'policy.bin', 10, 'application/octet-stream', 'aa', 'unsupported', '1', 10, 'unsupported', 'policy.bin')",
      )
      .run({ c: capId });
    store._internal.db
      .prepare(
        "INSERT INTO parsed_units (id, capsule_id, document_id, kind, unsupported_reason, character_start, character_end) VALUES ('unit-1', :c, 'doc-1', 'unsupported-media', 'image-not-supported', NULL, NULL)",
      )
      .run({ c: capId });
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    // 0.3.0 release audit — relocated from an English prose assertion. The remediation the operator
    // reads is UI copy in the operator's locale; the wire carries the stable reason code only, so
    // the server never ships locale-bound text.
    expect(result.body).toMatchObject({
      health: {
        skippedDocuments: 1,
        unsupportedDocuments: 1,
        unsupportedGuidanceCodes: ["image-needs-ocr"],
      },
      sources: [{ sourceId: "src-1", skippedCount: 1 }],
    });
  });

  // 0.3.0 release audit — the capsule health wire must carry reason CODES only. Operator-facing
  // remediation is UI copy in the operator's locale, so an English sentence appearing here is the
  // defect this pin exists to catch. Every extraction reason the store can hold is exercised,
  // including one the mapper does not know and one with no reason recorded at all.
  it("emits stable unsupported-document reason codes, never operator prose", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs"), recursive: true },
    });
    const reasons = [
      "pdf-no-text-layer",
      "pdf-not-implemented",
      "image-not-supported",
      "ocr-failed:tesseract",
      "some-future-reason",
    ];
    reasons.forEach((reason, index) => {
      const documentId = `doc-${String(index)}`;
      store._internal.db
        .prepare(
          "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES (:d, :c, 'src-1', :p, 10, 'application/octet-stream', :h, 'unsupported', '1', 10, 'unsupported', :p)",
        )
        .run({
          c: capId,
          d: documentId,
          p: `policy-${String(index)}.bin`,
          h: `hash-${documentId}`,
        });
      store._internal.db
        .prepare(
          "INSERT INTO parsed_units (id, capsule_id, document_id, kind, unsupported_reason, character_start, character_end) VALUES (:u, :c, :d, 'unsupported-media', :r, NULL, NULL)",
        )
        .run({ c: capId, d: documentId, r: reason, u: `unit-${documentId}` });
    });
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    const health = (result.body as { readonly health: CapsuleHealth }).health;
    const known = new Set<string>(UNSUPPORTED_DOCUMENT_GUIDANCE_CODES);
    expect(health.unsupportedGuidanceCodes.length).toBeGreaterThan(0);
    for (const code of health.unsupportedGuidanceCodes) {
      expect(known.has(code)).toBe(true);
      // Prose has spaces and sentence punctuation; a code has neither.
      expect(code).toMatch(/^[a-z0-9-]+$/u);
    }
    expect([...health.unsupportedGuidanceCodes].sort((a, b) => a.localeCompare(b))).toEqual([
      "image-needs-ocr",
      "ocr-failed",
      "pdf-needs-ocr",
      "unsupported-format",
    ]);
  });

  it("runs incremental refresh and treats repair-failed with no failed sources as a no-op", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "policy.md"),
      "# Policy\n\n" + "Policy alpha beta gamma delta epsilon.\n".repeat(20),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const deps = depsFor(tmp);
    const first = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "changed-files" }), params: { capsuleId: "cap-1" } },
      deps,
    );
    const second = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "repair-failed" }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(200);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const jobs = inspect._internal.db
      .prepare(
        "SELECT status, processed_documents, skipped_documents FROM indexing_jobs WHERE capsule_id = :c ORDER BY started_at ASC, id ASC",
      )
      .all({ c: "cap-1" }) as unknown as readonly IndexingJobSummaryRow[];
    const auditKinds = inspect._internal.db
      .prepare(
        "SELECT kind FROM capsule_audit_events WHERE capsule_id = :c ORDER BY occurred_at ASC, kind ASC",
      )
      .all({ c: "cap-1" }) as unknown as readonly { readonly kind: string }[];
    inspect.close();

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "succeeded", processed_documents: 1 });
    expect(auditKinds.map((row) => row.kind).sort()).toEqual([
      "indexing-job-completed",
      "indexing-job-started",
    ]);
  });

  // The full chain a user actually triggers: the UI posts a repository scope to the connection
  // route, then the refresh route indexes it. Everything in between — wire validation, scope
  // canonicalization, pod dispatch — is the shipped code path, not a handler called in isolation.
  // Without this, "the UI can create a repository pod" was only ever proven one layer at a time.
  it("connects a repository scope over the route and indexes it through the pod", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const repoRoot = join(tmp, "repo");
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(
      join(repoRoot, "src", "app.ts"),
      ["export function execute(): string {", '  return "ok";', "}", ""].join("\n"),
      "utf8",
    );

    const deps = depsFor(tmp);
    const connected = await handleConnectLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", {
          scope: { kind: "repository", repositoryRoot: repoRoot },
          displayName: "Repository",
        }),
        params: { capsuleId: "cap-1" },
      },
      deps,
    );
    expect(connected.status, JSON.stringify(connected.body)).toBe(201);

    const indexed = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "changed-files" }), params: { capsuleId: "cap-1" } },
      deps,
    );
    expect(indexed.status, JSON.stringify(indexed.body)).toBe(200);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const runs = inspect._internal.db
      .prepare("SELECT applied, added_files FROM repository_pod_runs WHERE capsule_id = :c")
      .all({ c: "cap-1" }) as unknown as readonly {
      readonly applied: number;
      readonly added_files: number;
    }[];
    const scopeKind = inspect._internal.db
      .prepare("SELECT scope_kind FROM knowledge_sources LIMIT 1")
      .get() as unknown as { readonly scope_kind: string } | undefined;
    inspect.close();

    expect(scopeKind?.scope_kind).toBe("repository");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.applied).toBe(1);
    expect(runs[0]?.added_files).toBeGreaterThan(0);
  });

  // Epic #2556 Target Outcomes 1 and 2. Before this wiring `refreshRepositoryPod` had no production
  // caller at all — only the evaluation harness — so the whole M2 repository-pod substrate was
  // unreachable from the product. Routing the one indexing dispatch point through the pod for a
  // repository-scoped capsule is what makes chunk-precise, warm, incrementally refreshed repository
  // retrieval real rather than substrate-only. The observable difference from the generic path is
  // the pod's own run record and fingerprint baseline: the generic path writes neither.
  it("drives a repository-scoped capsule through the repository pod, not the generic path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const repoRoot = join(tmp, "repo");
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(
      join(repoRoot, "src", "app.ts"),
      [
        "export interface Request {}",
        "",
        "export function execute(): string {",
        '  return "ok";',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Repository",
      tags: [],
      scope: { kind: "repository", repositoryRoot: repoRoot },
    });
    store.close();

    const deps = depsFor(tmp);
    const first = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "changed-files" }), params: { capsuleId: "cap-1" } },
      deps,
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const runs = inspect._internal.db
      .prepare(
        "SELECT outcome, applied, added_files FROM repository_pod_runs WHERE capsule_id = :c",
      )
      .all({ c: "cap-1" }) as unknown as readonly {
      readonly outcome: string;
      readonly applied: number;
      readonly added_files: number;
    }[];
    const fingerprints = inspect._internal.db
      .prepare("SELECT COUNT(*) AS n FROM repository_file_fingerprints WHERE capsule_id = :c")
      .get({ c: "cap-1" }) as unknown as { readonly n: number };
    inspect.close();

    // A pod run record and a persisted fingerprint baseline exist only if the pod wrapper ran.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ applied: 1 });
    expect(runs[0]?.added_files).toBeGreaterThan(0);
    expect(fingerprints.n).toBeGreaterThan(0);
  });

  it("re-embeds nothing when a repository pod is refreshed with no file changes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const repoRoot = join(tmp, "repo");
    mkdirSync(join(repoRoot, "src"), { recursive: true });
    writeFileSync(
      join(repoRoot, "src", "app.ts"),
      ["export function execute(): string {", '  return "ok";', "}", ""].join("\n"),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Repository",
      tags: [],
      scope: { kind: "repository", repositoryRoot: repoRoot },
    });
    store.close();

    const deps = depsFor(tmp);
    const ctx = (): Parameters<typeof handleReindexLocalKnowledgeCapsule>[0] => ({
      ...baseCtx(tmp, "POST", { mode: "changed-files" }),
      params: { capsuleId: "cap-1" },
    });
    expect((await handleReindexLocalKnowledgeCapsule(ctx(), deps)).status).toBe(200);
    expect((await handleReindexLocalKnowledgeCapsule(ctx(), deps)).status).toBe(200);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const runs = inspect._internal.db
      .prepare(
        "SELECT added_files, changed_files, unchanged_files FROM repository_pod_runs WHERE capsule_id = :c ORDER BY completed_at ASC, run_id ASC",
      )
      .all({ c: "cap-1" }) as unknown as readonly {
      readonly added_files: number;
      readonly changed_files: number;
      readonly unchanged_files: number;
    }[];
    inspect.close();

    // This is Outcome 1 stated as an assertion: an unchanged repository re-embeds nothing.
    expect(runs).toHaveLength(2);
    expect(runs[1]?.added_files).toBe(0);
    expect(runs[1]?.changed_files).toBe(0);
    expect(runs[1]?.unchanged_files).toBeGreaterThan(0);
  });

  // Issue #2633 (Knowledge M2.12) — the capsule-level contextualRetrieval setting must reach a
  // repository pod through the SAME server route a folder pod uses. Before this fix the route
  // accepted and persisted the setting, `contextualRetrievalHealth` reported it, but the actual
  // refresh silently dropped it — so the diagnostics surface and the indexing surface disagreed on
  // whether contextual retrieval was actually running for a repository pod. The observable proof
  // is on the `chunks` row: with the option flowing through, at least one chunk's
  // `contextual_retrieval_key` starts with `indexed-text=contextual-v1|…`.
  it("threads a repository capsule's contextualRetrieval setting through the reindex route", async (): Promise<void> => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const repoRoot = seedRepositoryFixture(tmp);
    seedRepositoryCapsule(tmp, repoRoot);

    const contextCalls: GatewayRequest[] = [];
    const deps = repositoryContextualDeps(tmp, contextCalls);

    const result = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "changed-files" }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(contextCalls.length).toBeGreaterThan(0);
    expect(contextCalls[0]?.modelId).toBe("capsule-chat");
    expect(repositoryContextualRetrievalKeys(tmp).every(isContextualStrategyKey)).toBe(true);
  });

  it("maps full-reembed and full-rebuild modes to a force reindex even when files are unchanged", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "policy.md"),
      "# Policy\n\n" + "Policy alpha beta gamma delta epsilon.\n".repeat(20),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const deps = depsFor(tmp);
    const first = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "changed-files" }), params: { capsuleId: "cap-1" } },
      deps,
    );
    const second = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "full-reembed" }), params: { capsuleId: "cap-1" } },
      deps,
    );
    const third = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "full-rebuild" }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(third.status, JSON.stringify(third.body)).toBe(200);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const jobs = inspect._internal.db
      .prepare(
        "SELECT status, processed_documents FROM indexing_jobs WHERE capsule_id = :c ORDER BY started_at ASC, id ASC",
      )
      .all({ c: "cap-1" }) as unknown as readonly {
      readonly status: string;
      readonly processed_documents: number;
    }[];
    inspect.close();

    expect(jobs).toHaveLength(3);
    expect(jobs[1]).toMatchObject({ status: "succeeded", processed_documents: 1 });
    expect(jobs[2]).toMatchObject({ status: "succeeded", processed_documents: 1 });
  });

  // Both modes process every document, but only a rebuild reads the files again (FU-1219-27.6).
  it.each([
    ["full-reembed", "folder", false],
    ["full-rebuild", "folder", true],
    ["full-reembed", "repository", false],
    ["full-rebuild", "repository", true],
  ] as const)("%s of an unchanged %s pod reads its files again: %s", async (mode, kind, reads) => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const root = join(tmp, "docs");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "policy.md"), "# Policy\n\nAlpha beta gamma delta.\n", "utf8");
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope:
        kind === "folder"
          ? { kind, rootPath: root, recursive: true }
          : { kind, repositoryRoot: root },
    });
    store.close();
    const deps = depsFor(tmp);
    const reindex = (requested: string): ReturnType<typeof handleReindexLocalKnowledgeCapsule> =>
      handleReindexLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "POST", { mode: requested }), params: { capsuleId: "cap-1" } },
        deps,
      );
    const inStore = <T>(read: (db: KnowledgeStore["_internal"]["db"]) => T): T => {
      const opened = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      try {
        return read(opened._internal.db);
      } finally {
        opened.close();
      }
    };

    expect((await reindex("changed-files")).status).toBe(200);
    inStore((db) => {
      db.exec("UPDATE documents SET last_extracted_at = 1");
    });
    const result = await reindex(mode);

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const extractedAt = inStore(
      (db) => db.prepare("SELECT last_extracted_at AS at FROM documents").get()?.at,
    );
    expect(extractedAt !== 1).toBe(reads);
  });

  // "Retry failed files" on a pod an earlier model left behind, with no failed file: the pod still
  // has to be moved, or the button does nothing and the pod keeps refusing questions.
  it.each(["full-reembed", "repair-failed"])(
    "moves the pod to the configured model with %s when that model changed",
    async (mode) => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const docsRoot = join(tmp, "docs");
      mkdirSync(docsRoot, { recursive: true });
      writeFileSync(
        join(docsRoot, "policy.md"),
        "# Policy\n\n" + "Policy alpha beta gamma delta epsilon.\n".repeat(20),
        "utf8",
      );

      const { store, capId } = seedStore(tmp);
      addSourceToCapsule(store, capId, {
        id: "src-1" as never,
        displayName: "Policies",
        tags: [],
        scope: { kind: "folder", rootPath: docsRoot, recursive: true },
      });
      store.close();

      const result = await handleReindexLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "POST", { mode }), params: { capsuleId: "cap-1" } },
        depsFor(tmp, "text-embedding-3-large"),
      );

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const inspect = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      const capsule = getCapsule(inspect, capId);
      inspect.close();

      expect(capsule?.embeddingModelIdentity.modelId).toBe("text-embedding-3-large");
      expect(capsule?.embeddingModelIdentity.vectorDimensions).toBe(3072);
      expect(capsule?.embeddingModelIdentity.embeddingSpaceFingerprint).toMatch(
        /^keiko-embedding-space-fingerprint-v1:[a-f0-9]{24}$/u,
      );
    },
  );

  // The model is chosen and checked before the run starts. A change of the search model of all pods
  // that completes during that check must win: the pod keeps the index and the model it has.
  it("refuses a full re-embed whose model was replaced while it was being checked", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nAlpha beta gamma.\n", "utf8");
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();
    const deps = depsFor(tmp, "text-embedding-3-large");
    const answer = deps.localKnowledgeEmbeddingRequest;
    if (answer === undefined) throw new Error("expected the embedding seam");
    let cutOver = false;
    const result = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "full-reembed" }), params: { capsuleId: "cap-1" } },
      {
        ...deps,
        localKnowledgeEmbeddingRequest: (request) => {
          if (!cutOver) {
            cutOver = true;
            const other = openKnowledgeStore({
              dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
            });
            const epoch = readActiveCentralEmbeddingEpoch(other) + 1;
            const active = centralEmbeddingModel(gatewayConfig("text-embedding-3-large"));
            other._internal.db
              .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (:k, :v)")
              .run({ k: "central_embedding:active", v: JSON.stringify({ ...active, epoch }) });
            other.close();
          }
          return answer(request);
        },
      },
    );

    expect(cutOver).toBe(true);
    // The run's own closed code: the pod page tells a changed search model from a failed run by it.
    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "SEARCH_MODEL_CHANGED" }, capsuleId: String(capId) },
    });
    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const job = inspect._internal.db
      .prepare("SELECT status, last_error_code AS code FROM indexing_jobs WHERE capsule_id = :c")
      .get({ c: String(capId) });
    expect(job).toEqual({ status: "failed", code: "SEARCH_MODEL_CHANGED" });
    expect(getCapsule(inspect, capId)?.embeddingModelIdentity.modelId).toBe(
      "text-embedding-3-small",
    );
    inspect.close();
  });

  it("shows the single pod move only while its run owns the staged vectors", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const { capsuleId: capId, chunkIds } = await seedCapsuleWithVectors(store, {
      text: "One passage",
    });
    const db = store._internal.db;
    const columns = db
      .prepare("PRAGMA table_info(vectors_shadow)")
      .all()
      .map((row) => String(row.name))
      .join(", ");
    db.exec(`INSERT INTO vectors_shadow (${columns}) SELECT ${columns} FROM vectors LIMIT 1`);
    store.close();
    const read = async (): Promise<unknown> =>
      (
        await handleGetLocalKnowledgeCapsule(
          { ...baseCtx(tmp, "GET"), params: { capsuleId: String(capId) } },
          depsFor(tmp),
        )
      ).body;
    let replacing = false;
    const release = holdPodForIndexing(
      capId,
      () => true,
      undefined,
      () => replacing,
    );
    try {
      expect(await read()).not.toHaveProperty("replacementProgress");
      replacing = true;
      expect(await read()).toMatchObject({
        replacementProgress: { embedded: 1, total: chunkIds.length },
        health: { vectorCount: chunkIds.length },
      });
    } finally {
      release();
    }
    expect(await read()).not.toHaveProperty("replacementProgress");
  });

  it("names the file a run is on in the pod page's answer, and only during the run", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    store.close();
    const read = async (): Promise<unknown> =>
      (
        await handleGetLocalKnowledgeCapsule(
          { ...baseCtx(tmp, "GET"), params: { capsuleId: String(capId) } },
          depsFor(tmp),
        )
      ).body;

    expect(await read()).not.toHaveProperty("currentDocumentName");
    const release = holdPodForIndexing(capId);
    try {
      noteRunningDocument(capId, "doc-1" as DocumentId, "letters/Offer letter.docx");
      expect(await read()).toMatchObject({ currentDocumentName: "Offer letter.docx" });
    } finally {
      release();
    }
    expect(await read()).not.toHaveProperty("currentDocumentName");
  });

  it("tells the pod page whether a pod that is being processed still answers", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    await seedCapsuleWithVectors(store, {
      displayName: "Again",
      capsuleId: "cap-again",
      sourceId: "src-again",
    });
    updateCapsuleState(store, "cap-again" as KnowledgeCapsuleId, "indexing");
    updateCapsuleState(store, capId, "indexing");
    store.close();
    const healthOf = async (id: string): Promise<CapsuleHealth> => {
      const answered = await handleGetLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "GET"), params: { capsuleId: id } },
        depsFor(tmp),
      );
      return (answered.body as { readonly health: CapsuleHealth }).health;
    };

    expect(await healthOf("cap-again")).not.toHaveProperty("answersWhileIndexing");
    const release = holdPodForIndexing("cap-again" as KnowledgeCapsuleId, () => true);
    try {
      expect((await healthOf("cap-again")).answersWhileIndexing).toBe(true);
      expect(await healthOf(String(capId))).not.toHaveProperty("answersWhileIndexing");
    } finally {
      release();
    }
  });

  // #4821: one central embedding model. A pod still pinned to another configured embedding model is
  // moved onto the central one by a full re-embed and reported incompatible until then.
  function centralLargeConfig(): GatewayConfig {
    const base = gatewayConfig("text-embedding-3-small");
    const [template] = base.providers;
    if (template === undefined) throw new Error("missing provider template");
    return {
      ...base,
      providers: [template, { ...template, modelId: "text-embedding-3-large" }],
      capabilities: [
        { ...embeddingCapability("text-embedding-3-small"), costClass: "high" },
        { ...embeddingCapability("text-embedding-3-large"), costClass: "low" },
      ],
    };
  }

  // Every way to process the pod ends on the model questions are asked with; keeping the older one
  // would leave the pod at "needs processing" after the person processed it.
  it.each([
    ["the full re-embed", "full-reembed"],
    ["a refresh", "changed-files"],
    ["Process now", undefined],
  ] as const)(
    "moves a pod left on an older model onto the active central model with %s even when its own is still configured",
    async (_name, mode) => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const docsRoot = join(tmp, "docs");
      mkdirSync(docsRoot, { recursive: true });
      writeFileSync(
        join(docsRoot, "policy.md"),
        "# Policy\n\n" + "Policy alpha beta gamma delta epsilon.\n".repeat(20),
        "utf8",
      );
      const { store, capId } = seedStore(tmp);
      addSourceToCapsule(store, capId, {
        id: "src-1" as never,
        displayName: "Policies",
        tags: [],
        scope: { kind: "folder", rootPath: docsRoot, recursive: true },
      });
      // The large model is the active central model, as a completed change records it (#4821); the
      // pod was left on its older model. A store without such a record adopts its pods' model instead.
      store._internal.db
        .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (:k, :v)")
        .run({
          k: "central_embedding:active",
          v: JSON.stringify(centralEmbeddingModel(centralLargeConfig())),
        });
      store.close();
      const deps = depsFor(tmp, centralLargeConfig());

      const before = await handleGetLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
        deps,
      );
      expect(
        (before.body as { readonly health: CapsuleHealth }).health.embeddingCompatibility,
      ).toMatchObject({
        status: "incompatible",
        reason: "pinned-model-not-central",
        pinnedModelId: "text-embedding-3-small",
        currentModelId: "text-embedding-3-large",
      });

      const ctx = {
        ...baseCtx(tmp, "POST", mode === undefined ? { confirm: true } : { mode }),
        params: { capsuleId: "cap-1" },
      };
      const result = await (mode === undefined
        ? startIndexingToTerminal(ctx, deps)
        : handleReindexLocalKnowledgeCapsule(ctx, deps));

      expect(result.status, JSON.stringify(result.body)).toBe(mode === undefined ? 202 : 200);
      const inspect = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      const capsule = getCapsule(inspect, capId);
      inspect.close();
      expect(capsule?.embeddingModelIdentity.modelId).toBe("text-embedding-3-large");
      expect(centralEmbeddingModel(centralLargeConfig())).toEqual({
        modelId: "text-embedding-3-large",
        provider: embeddingProviderIdentityForTest("https://gateway.example.test/v1"),
      });
    },
  );

  it.each(["changed-files", "resume"] as const)(
    "ends the %s request of a run its model answered with other vectors with that cause",
    async (mode) => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const docsRoot = join(tmp, "docs");
      mkdirSync(docsRoot, { recursive: true });
      writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nAlpha beta gamma.\n", "utf8");
      const { store, capId } = seedStore(tmp);
      addSourceToCapsule(store, capId, {
        id: "src-1" as never,
        displayName: "Policies",
        tags: [],
        scope: { kind: "folder", rootPath: docsRoot, recursive: true },
      });
      store.close();
      const refresh = (deps: UiHandlerDeps): Promise<RouteResult> =>
        handleReindexLocalKnowledgeCapsule(
          { ...baseCtx(tmp, "POST", { mode }), params: { capsuleId: "cap-1" } },
          deps,
        );
      expect((await refresh(depsFor(tmp))).status).toBe(200);
      writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nAlpha beta delta.\n", "utf8");

      const ended = await refresh({
        ...depsFor(tmp),
        localKnowledgeEmbeddingRequest: (request): Promise<OpenAIEmbeddingOutcome> =>
          Promise.resolve({
            ok: true as const,
            value: {
              vector: Float32Array.from({ length: 768 }, (_, index) => (index + 1) / 1000),
              modelId: request.modelId,
            },
          }),
      });

      expect(ended).toMatchObject({
        status: 409,
        body: { error: { code: "INCOMPATIBLE_EMBEDDING_IDENTITY" }, capsuleId: String(capId) },
      });
    },
  );

  // The model keeps its name and its endpoint but answers with other vectors. Keeping the pod's own
  // identity would end every further run on the same mismatch.
  it("moves a pod to the vectors its model answers with now when Process now is pressed again", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nAlpha beta gamma.\n", "utf8");
    const { store, capId, dbPath } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();
    let deps = depsFor(tmp);
    const process = (): Promise<RouteResult> =>
      startIndexingToTerminal(
        { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
        deps,
      );
    const pod = (): {
      readonly state: string | undefined;
      readonly dimensions: number | undefined;
    } => {
      const inspect = openKnowledgeStore({ dbPath });
      const capsule = getCapsule(inspect, capId);
      inspect.close();
      return {
        state: capsule?.lifecycleState,
        dimensions: capsule?.embeddingModelIdentity.vectorDimensions,
      };
    };
    await process();
    expect(pod()).toEqual({ state: "ready", dimensions: 1536 });

    deps = depsFor(tmp);
    deps = {
      ...deps,
      localKnowledgeEmbeddingRequest: (request): Promise<OpenAIEmbeddingOutcome> =>
        Promise.resolve({
          ok: true as const,
          value: {
            vector: Float32Array.from({ length: 768 }, (_, index) => (index + 1) / 1000),
            modelId: request.modelId,
          },
        }),
    };
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nAlpha beta delta.\n", "utf8");
    await process();
    expect(pod().state).toBe("error");
    // A move that was stopped changed nothing and leaves the pod answering from its old index. The
    // next run must still move it, not repeat the mismatch.
    const stopped = openKnowledgeStore({ dbPath });
    stopped._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-stopped', :c, :sources, :now, :now, 'cancelled', 0, 0, 0, 0, NULL, NULL, NULL, 1)",
      )
      .run({ c: String(capId), sources: JSON.stringify(["src-1"]), now: Date.now() });
    updateCapsuleState(stopped, capId, "ready");
    stopped.close();
    await process();
    expect(pod()).toEqual({ state: "ready", dimensions: 768 });
  });

  it("wires opt-in contextual retrieval through the normal indexing handler", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "policy.md"),
      "# Policy\n\n" + "Release TS-999 changes retry handling and billing rollout.\n".repeat(24),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const embeddingInputs: string[] = [];
    const contextCalls: GatewayRequest[] = [];
    const embeddingProvider = gatewayConfig("text-embedding-3-small").providers[0];
    if (embeddingProvider === undefined) throw new Error("missing embedding provider");
    const base = depsFor(tmp, {
      providers: [
        embeddingProvider,
        {
          modelId: "context-chat",
          baseUrl: "https://gateway.example.test/v1",
          apiKey: "redacted",
          timeoutMs: 30_000,
          maxRetries: 1,
          retryBaseDelayMs: 100,
        },
      ],
      capabilities: [embeddingCapability("text-embedding-3-small"), chatCapability("context-chat")],
      circuitBreaker: gatewayConfig("text-embedding-3-small").circuitBreaker,
    });
    const deps: UiHandlerDeps = {
      ...base,
      env: {
        KEIKO_LOCAL_KNOWLEDGE_CONTEXTUAL_RETRIEVAL: "true",
        KEIKO_LOCAL_KNOWLEDGE_CONTEXT_MODEL_ID: "context-chat",
      },
      localKnowledgeContextualRetrievalChatGateway: {
        chat: (request) => {
          contextCalls.push(request);
          return Promise.resolve({
            modelId: request.modelId,
            content: "Context: TS-999 retry handling and billing rollout.",
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "ctx-1",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "low",
            },
          });
        },
      },
      localKnowledgeEmbeddingRequest: vi.fn(
        (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
          embeddingInputs.push(request.input);
          return Promise.resolve({
            ok: true,
            value: {
              vector: Float32Array.from(
                { length: embeddingDimensionsForTestModel(request.modelId) },
                (_, index) => index / 1000,
              ),
              modelId: request.modelId,
            },
          });
        },
      ),
    };

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(contextCalls).not.toHaveLength(0);
    expect(contextCalls[0]?.modelId).toBe("context-chat");
    expect(contextCalls[0]?.messages[1]?.content).toContain("<document>");
    expect(
      embeddingInputs.some((input) =>
        input.startsWith("Context: TS-999 retry handling and billing rollout."),
      ),
    ).toBe(true);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const row = inspect._internal.db
      .prepare(
        "SELECT context_status FROM chunks WHERE capsule_id = :c ORDER BY order_index ASC LIMIT 1",
      )
      .get({ c: capId }) as { readonly context_status: string | null } | undefined;
    inspect.close();

    expect(row?.context_status).toBe("generated");
  });

  it.each([true, false])(
    "keeps contextual default election transient-aware (%s) without starting a model (#4415)",
    async (transient) => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-election-"));
      tempDirs.push(tmp);
      const { store, capId } = seedStore(tmp);
      updateCapsuleDetails(store, capId, { contextualRetrieval: { enabled: true } });
      store.close();
      const base = depsFor(tmp, gatewayConfigWithChatModels(["chat-first", "chat-other"]));
      const deps: UiHandlerDeps = {
        ...base,
        gatewayConfig: {
          current: () => base.config,
          present: () => true,
          generation: () => 7,
          verifiedCapability: (modelId: string) =>
            modelId === "chat-first"
              ? {
                  modelId,
                  generation: 7,
                  checkedAt: new Date().toISOString(),
                  fields: { conversationReady: false },
                  ...(transient ? { conversationReadinessFailure: "transient" as const } : {}),
                }
              : undefined,
        } as unknown as UiHandlerDeps["gatewayConfig"],
      };
      const result = await handleGetLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "GET"), params: { capsuleId: capId } },
        deps,
      );
      expect(result).toMatchObject({
        status: 200,
        body: {
          health: { contextualRetrieval: { modelId: transient ? "chat-first" : "chat-other" } },
        },
      });
      expect(base.localKnowledgeEmbeddingRequest).not.toHaveBeenCalled();
    },
  );

  it("elects the mode-declared chat model as fallback context model, never the first-listed OCR id", async () => {
    // 2026-08 field review: with no explicit context model the old pure-costClass fallback let
    // a mode-less OCR id FIRST in the configured list become the context model by position —
    // warm, it "succeeds" and prefixes every chunk with OCR garbage that pollutes the
    // embedding space until a full re-index. The shared conversation-default rank must prefer
    // the declared chat model even though both tie on costClass.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "policy.md"),
      "# Policy\n\n" + "Fallback context-model election for TS-999.\n".repeat(24),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const contextCalls: GatewayRequest[] = [];
    const embeddingProvider = gatewayConfig("text-embedding-3-small").providers[0];
    if (embeddingProvider === undefined) throw new Error("missing embedding provider");
    const chatProvider = (modelId: string): GatewayConfig["providers"][number] => ({
      modelId,
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "redacted",
      timeoutMs: 30_000,
      maxRetries: 1,
      retryBaseDelayMs: 100,
    });
    const base = depsFor(tmp, {
      providers: [embeddingProvider, chatProvider("dotsocr"), chatProvider("qwen-chat")],
      capabilities: [
        embeddingCapability("text-embedding-3-small"),
        // The customer shape: the OCR model declares no mode and sits FIRST; both chat
        // entries tie on costClass, so the old selection picked dotsocr by position.
        chatCapability("dotsocr"),
        { ...chatCapability("qwen-chat"), chatModeDeclared: true },
      ],
      circuitBreaker: gatewayConfig("text-embedding-3-small").circuitBreaker,
    });
    const deps: UiHandlerDeps = {
      ...base,
      env: { KEIKO_LOCAL_KNOWLEDGE_CONTEXTUAL_RETRIEVAL: "true" },
      localKnowledgeContextualRetrievalChatGateway: {
        chat: (request) => {
          contextCalls.push(request);
          return Promise.resolve({
            modelId: request.modelId,
            content: "Context: fallback election journey.",
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "ctx-rank-1",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "low",
            },
          });
        },
      },
    };

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(contextCalls).not.toHaveLength(0);
    expect(contextCalls.every((call) => call.modelId === "qwen-chat")).toBe(true);
  });

  it("keeps the declared chat model as fallback even when only the OCR id is probe-verified", async () => {
    // Review finding on #3221: the readiness preference must stay WITHIN a rank tier. A warm
    // special-purpose engine that happened to answer one conversation probe must not outrank
    // the unprobed declared chat model — the exact field capture the tier walk prevents.
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "policy.md"),
      "# Policy\n\n" + "Tier-scoped readiness for the fallback election.\n".repeat(24),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const contextCalls: GatewayRequest[] = [];
    const embeddingProvider = gatewayConfig("text-embedding-3-small").providers[0];
    if (embeddingProvider === undefined) throw new Error("missing embedding provider");
    const chatProvider = (modelId: string): GatewayConfig["providers"][number] => ({
      modelId,
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "redacted",
      timeoutMs: 30_000,
      maxRetries: 1,
      retryBaseDelayMs: 100,
    });
    const base = depsFor(tmp, {
      providers: [embeddingProvider, chatProvider("dotsocr"), chatProvider("qwen-chat")],
      capabilities: [
        embeddingCapability("text-embedding-3-small"),
        chatCapability("dotsocr"),
        { ...chatCapability("qwen-chat"), chatModeDeclared: true },
      ],
      circuitBreaker: gatewayConfig("text-embedding-3-small").circuitBreaker,
    });
    const deps: UiHandlerDeps = {
      ...base,
      env: { KEIKO_LOCAL_KNOWLEDGE_CONTEXTUAL_RETRIEVAL: "true" },
      // Holder stub: dotsocr carries a CURRENT conversation-ready observation, qwen-chat was
      // never probed. The old cross-tier `ranked.find(ready)` elected dotsocr here.
      gatewayConfig: {
        current: () => base.config,
        present: () => true,
        generation: () => 7,
        verifiedCapability: (modelId: string) =>
          modelId === "dotsocr"
            ? {
                modelId,
                generation: 7,
                checkedAt: "2026-01-01T00:00:00.000Z",
                fields: { conversationReady: true },
              }
            : undefined,
      } as unknown as UiHandlerDeps["gatewayConfig"],
      localKnowledgeContextualRetrievalChatGateway: {
        chat: (request) => {
          contextCalls.push(request);
          return Promise.resolve({
            modelId: request.modelId,
            content: "Context: tier-scoped readiness journey.",
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "ctx-rank-2",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "low",
            },
          });
        },
      },
    };

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(contextCalls).not.toHaveLength(0);
    expect(contextCalls.every((call) => call.modelId === "qwen-chat")).toBe(true);
  });

  it("uses per-capsule contextual retrieval settings and model id without the env flag", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "policy.md"),
      "# Policy\n\n" + "Capsule-level context model selection for TS-999.\n".repeat(24),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    updateCapsuleDetails(store, capId, {
      contextualRetrieval: { enabled: true, modelId: "capsule-chat", maxContextChars: 320 },
    });
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const embeddingInputs: string[] = [];
    const contextCalls: GatewayRequest[] = [];
    const base = depsFor(tmp, gatewayConfigWithChatModels(["env-chat", "capsule-chat"]));
    const deps: UiHandlerDeps = {
      ...base,
      env: {},
      localKnowledgeContextualRetrievalChatGateway: {
        chat: (request) => {
          contextCalls.push(request);
          return Promise.resolve({
            modelId: request.modelId,
            content: "Context: capsule selected TS-999 context.",
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "ctx-1",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "low",
            },
          });
        },
      },
      localKnowledgeEmbeddingRequest: vi.fn(
        (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
          embeddingInputs.push(request.input);
          return Promise.resolve({
            ok: true,
            value: {
              vector: Float32Array.from(
                { length: embeddingDimensionsForTestModel(request.modelId) },
                (_, index) => index / 1000,
              ),
              modelId: request.modelId,
            },
          });
        },
      ),
    };

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(contextCalls.length).toBeGreaterThan(0);
    expect(contextCalls[0]?.modelId).toBe("capsule-chat");
    expect(
      embeddingInputs.some((input) => input.startsWith("Context: capsule selected TS-999")),
    ).toBe(true);
  });

  it("lets an explicit disabled capsule setting override an enabled env default", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "policy.md"),
      "# Policy\n\n" + "Disabled contextual retrieval should embed raw chunks.\n".repeat(24),
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    updateCapsuleDetails(store, capId, { contextualRetrieval: { enabled: false } });
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const embeddingInputs: string[] = [];
    const contextCalls: GatewayRequest[] = [];
    const base = depsFor(tmp, gatewayConfigWithChatModels(["context-chat"]));
    const deps: UiHandlerDeps = {
      ...base,
      env: {
        KEIKO_LOCAL_KNOWLEDGE_CONTEXTUAL_RETRIEVAL: "true",
        KEIKO_LOCAL_KNOWLEDGE_CONTEXT_MODEL_ID: "context-chat",
      },
      localKnowledgeContextualRetrievalChatGateway: {
        chat: (request) => {
          contextCalls.push(request);
          return Promise.resolve({
            modelId: request.modelId,
            content: "Context: env default should not be used.",
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "ctx-1",
              promptTokens: 1,
              completionTokens: 1,
              latencyMs: 1,
              costClass: "low",
            },
          });
        },
      },
      localKnowledgeEmbeddingRequest: vi.fn(
        (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
          embeddingInputs.push(request.input);
          return Promise.resolve({
            ok: true,
            value: {
              vector: Float32Array.from(
                { length: embeddingDimensionsForTestModel(request.modelId) },
                (_, index) => index / 1000,
              ),
              modelId: request.modelId,
            },
          });
        },
      ),
    };

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(contextCalls).toHaveLength(0);
    expect(embeddingInputs.some((input) => input.startsWith("Context:"))).toBe(false);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const row = inspect._internal.db
      .prepare(
        "SELECT context_status FROM chunks WHERE capsule_id = :c ORDER BY order_index ASC LIMIT 1",
      )
      .get({ c: capId }) as { readonly context_status: string | null } | undefined;
    inspect.close();

    expect(row?.context_status).toBe("disabled");
  });

  it("starts capsule indexing from the graph surface", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nConnected source.\n", "utf8");

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ ok: true, capsuleId: "cap-1" });

    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const jobs = verify._internal.db
      .prepare(
        "SELECT COUNT(*) AS n FROM indexing_jobs WHERE capsule_id = :c AND status = 'succeeded'",
      )
      .get({ c: capId }) as { readonly n: number };
    verify.close();
    expect(jobs.n).toBe(1);
  });

  it("refreshes compatible embedding fingerprint drift before normal indexing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nConnected source.\n", "utf8");

    const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: tmp });
    const store = openKnowledgeStore({ dbPath });
    const baseUrl = "https://gateway.example.test/v1";
    const capId = "cap-fingerprint-drift" as KnowledgeCapsuleId;
    createCapsule(store, {
      id: capId,
      displayName: "Fingerprint Drift",
      tags: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: {
        provider: embeddingProviderIdentityForTest(baseUrl),
        modelId: "text-embedding-3-large",
        vectorDimensions: 3072,
        vectorMetric: "cosine",
        normalization: "l2",
        instructionVersion: "keiko-embedding-input-v1",
        embeddingSpaceFingerprint: "keiko-embedding-space-fingerprint-v1:aaaaaaaaaaaaaaaaaaaaaaaa",
      },
      lifecycleState: "ready",
      storageReference: "capsules/cap-fingerprint-drift",
    });
    addSourceToCapsule(store, capId, {
      id: "src-fingerprint-drift" as KnowledgeSourceId,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: String(capId) } },
      depsFor(tmp, "text-embedding-3-large"),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    const verify = openKnowledgeStore({ dbPath });
    const capsule = getCapsule(verify, capId);
    const vectorRows = verify._internal.db
      .prepare(
        "SELECT embedding_space_fingerprint FROM vectors WHERE capsule_id = :c ORDER BY id ASC",
      )
      .all({ c: capId }) as unknown as readonly {
      readonly embedding_space_fingerprint: string | null;
    }[];
    verify.close();

    expect(capsule?.embeddingModelIdentity.embeddingSpaceFingerprint).toMatch(
      /^keiko-embedding-space-fingerprint-v1:[a-f0-9]{24}$/u,
    );
    expect(capsule?.embeddingModelIdentity.embeddingSpaceFingerprint).not.toBe(
      "keiko-embedding-space-fingerprint-v1:aaaaaaaaaaaaaaaaaaaaaaaa",
    );
    expect(vectorRows.length).toBeGreaterThan(0);
    expect(
      vectorRows.every(
        (row) =>
          row.embedding_space_fingerprint ===
          capsule?.embeddingModelIdentity.embeddingSpaceFingerprint,
      ),
    ).toBe(true);
  });

  it("reuses a verified preflight without caching credential-bearing adapters", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nConnected source.\n", "utf8");
    let embeddingRequests = 0;
    const localKnowledgeEmbeddingRequest = vi.fn<
      (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>
    >((request) => {
      embeddingRequests += 1;
      return Promise.resolve({
        ok: true as const,
        value: {
          vector: Float32Array.from(
            { length: embeddingDimensionsForTestModel(request.modelId) },
            (_, index) => index / 1000,
          ),
          modelId: request.modelId,
        },
      });
    });
    const config = gatewayConfig("text-embedding-3-small");
    const deps: UiHandlerDeps = {
      ...depsFor(tmp, config),
      localKnowledgeEmbeddingRequest,
    };
    const provider = config.providers[0];
    expect(provider).toBeDefined();
    if (provider === undefined) throw new Error("embedding provider fixture is missing");
    expect(localKnowledgeEmbeddingAdapterForProvider(deps, provider)).not.toBe(
      localKnowledgeEmbeddingAdapterForProvider(deps, provider),
    );
    const created = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Cached Preflight" }),
      deps,
    );
    const body = created.body as { readonly capsule: { readonly id: KnowledgeCapsuleId } };
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, body.capsule.id, {
      id: "src-cached-preflight" as KnowledgeSourceId,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();
    const context = (): RouteContext => ({
      ...baseCtx(tmp, "POST", { confirm: true }),
      params: { capsuleId: String(body.capsule.id) },
    });

    const first = await startIndexingToTerminal(context(), deps);
    const requestsAfterFirstRun = embeddingRequests;
    const second = await startIndexingToTerminal(context(), deps);

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(requestsAfterFirstRun).toBeGreaterThan(0);
    expect(embeddingRequests).toBe(requestsAfterFirstRun);
  });

  it("rejects capsule indexing before any source is attached", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);

    const created = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Empty Capsule" }),
      depsFor(tmp),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const createdBody = created.body as { readonly capsule: { readonly id: KnowledgeCapsuleId } };
    const emptyCapsuleId = createdBody.capsule.id;

    const result = await startIndexingToTerminal(
      {
        ...baseCtx(tmp, "POST", { confirm: true }),
        params: { capsuleId: String(emptyCapsuleId) },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(409);
    const body = result.body as {
      readonly error: { readonly code: string; readonly message: string };
    };
    expect(body.error.code).toBe("LOCAL_KNOWLEDGE_CONFLICT");
    expect(body.error.message).toContain("Attach at least one source");

    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const jobs = verify._internal.db
      .prepare("SELECT COUNT(*) AS n FROM indexing_jobs WHERE capsule_id = :c")
      .get({ c: emptyCapsuleId }) as { readonly n: number };
    const capsule = getCapsule(verify, emptyCapsuleId);
    verify.close();

    expect(jobs.n).toBe(0);
    expect(capsule?.lifecycleState).toBe("draft");
  });

  it("projects embedding-failed runs into capsule health instead of indexed source counts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "alpha.md"), "# Alpha\n\nA.\n", "utf8");
    writeFileSync(join(docsRoot, "beta.md"), "# Beta\n\nB.\n", "utf8");

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: {
        kind: "files",
        rootPath: docsRoot,
        files: ["alpha.md", "beta.md"],
      },
    });
    store.close();

    // Preflight probes succeed; every DOCUMENT chunk embedding fails. Discriminating on the
    // chunk content (not a call counter) keeps this fixture pinned to its intent — an
    // unverified identity now runs the full fingerprint preflight (several probe calls)
    // before discovery, and a count-based fixture would trip in the preflight instead.
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      localKnowledgeEmbeddingRequest: vi.fn(
        (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
          if (request.input.includes("Alpha") || request.input.includes("Beta")) {
            return Promise.resolve({ ok: false, kind: "invalid-response" });
          }
          return Promise.resolve({
            ok: true,
            value: {
              vector: Float32Array.from({ length: 1536 }, (_, index) => index / 1000),
              modelId: request.modelId,
            },
          });
        },
      ),
    };

    const start = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );
    // Detached start: the run's terminal failure lives in the job row and capsule health,
    // asserted below — the admission itself is a 202.
    expect(start.status).toBe(202);

    const detail = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      deps,
    );
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      health: {
        lifecycleState: "error",
        failedDocuments: 2,
      },
      sources: [
        {
          sourceId: "src-1",
          indexedCount: 0,
          failedCount: 2,
          skippedCount: 0,
        },
      ],
      indexingJobs: [
        {
          status: "failed",
          processedDocuments: 0,
          failedDocuments: 2,
        },
      ],
    });
  });

  it("records unsupported documents as skipped rather than processed in job history", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(
      join(docsRoot, "keiko-logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      "utf8",
    );

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Unsupported",
      tags: [],
      scope: {
        kind: "files",
        rootPath: docsRoot,
        files: ["keiko-logo.svg"],
      },
    });
    store.close();

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(result.status).toBe(202);

    const detail = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      health: {
        skippedDocuments: 1,
        unsupportedDocuments: 1,
      },
      sources: [{ sourceId: "src-1", indexedCount: 0, skippedCount: 1 }],
      indexingJobs: [
        {
          status: "succeeded",
          processedDocuments: 0,
          skippedDocuments: 1,
        },
      ],
    });
  });

  it("indexes configured OCR text from image files through extraction, chunking, and embeddings", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "scan.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-ocr" as never,
      displayName: "Scans",
      tags: [],
      scope: {
        kind: "files",
        rootPath: docsRoot,
        files: ["scan.png"],
      },
    });
    store.close();

    const ocrPage = vi.fn<OcrAdapter["ocrPage"]>((input) =>
      Promise.resolve(
        input.bytes.byteLength === 0
          ? { ok: false, reason: "unsupported-input" }
          : { ok: true, text: "Scanned invoice total 42", confidence: 0.91 },
      ),
    );
    const base = depsFor(tmp);
    const embeddingRequest = base.localKnowledgeEmbeddingRequest;
    if (embeddingRequest === undefined) throw new Error("missing embedding request");
    const embeddingInputs: string[] = [];
    const deps: UiHandlerDeps = {
      ...base,
      localKnowledgeOcrAdapter: { kind: "ocr", ocrPage },
      localKnowledgeEmbeddingRequest: vi.fn((request: OpenAIEmbeddingRequest) => {
        embeddingInputs.push(request.input);
        return embeddingRequest(request);
      }),
    };

    const result = await startIndexingToTerminal(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(embeddingInputs.some((input) => input.includes("Scanned invoice total 42"))).toBe(true);

    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const doc = verify._internal.db
      .prepare("SELECT id, status, parser_id FROM documents WHERE capsule_id = :c")
      .get({ c: capId }) as {
      readonly id: string;
      readonly status: string;
      readonly parser_id: string;
    };
    const text = verify._internal.db
      .prepare(
        "SELECT normalized_text FROM document_texts WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capId, d: doc.id }) as { readonly normalized_text: string };
    verify.close();

    expect(doc).toMatchObject({ status: "extracted", parser_id: "ocr-pipeline" });
    expect(text.normalized_text).toBe("Scanned invoice total 42");

    const detail = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      deps,
    );
    const body = detail.body as { readonly largeDocumentHealth: CapsuleLargeDocumentHealth };
    expect(body.largeDocumentHealth.capabilities.ocr).toBe("available");
  });

  it("surfaces configured OCR engine failures in capsule large-document health", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      localKnowledgeOcrAdapter: {
        kind: "ocr",
        ocrPage: () => Promise.resolve({ ok: false, reason: "engine-error" }),
      },
    };

    const detail = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      deps,
    );

    const body = detail.body as { readonly largeDocumentHealth: CapsuleLargeDocumentHealth };
    expect(body.largeDocumentHealth.capabilities.ocr).toBe("failing");
  });

  // A move onto another search model dropped the index and was stopped: the documents wait for it.
  it("reads the sources whose documents lost their index when failed files are retried", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    for (const [name, status] of [
      ["dropped", "pending"],
      ["healthy", "extracted"],
    ] as const) {
      const rootPath = join(tmp, "docs", name);
      mkdirSync(rootPath, { recursive: true });
      writeFileSync(join(rootPath, "policy.md"), `# Policy ${name}\n\nText.\n`, "utf8");
      addSourceToCapsule(store, capId, {
        id: `src-${name}` as KnowledgeSourceId,
        displayName: name,
        tags: [],
        scope: { kind: "folder", rootPath, recursive: true },
      });
      store._internal.db
        .prepare(
          "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES (:id, :c, :s, 'policy.md', 10, 'text/markdown', 'aa', 'text', '1', 10, :status, 'policy.md')",
        )
        .run({ id: `doc-${name}`, c: capId, s: `src-${name}`, status });
    }
    store.close();

    const result = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "repair-failed" }), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const jobs = inspect._internal.db
      .prepare("SELECT source_ids_json AS ids FROM indexing_jobs")
      .all();
    inspect.close();
    expect(jobs).toEqual([{ ids: '["src-dropped"]' }]);
  });

  it("limits repair-failed reindex jobs to sources with failed documents", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(join(docsRoot, "failed"), { recursive: true });
    mkdirSync(join(docsRoot, "healthy"), { recursive: true });
    writeFileSync(join(docsRoot, "failed", "policy.md"), "# Failed\n\nNeeds retry.\n", "utf8");
    writeFileSync(join(docsRoot, "healthy", "guide.md"), "# Healthy\n\nAlready indexed.\n", "utf8");

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Failed docs",
      tags: [],
      scope: { kind: "folder", rootPath: join(docsRoot, "failed"), recursive: true },
    });
    addSourceToCapsule(store, capId, {
      id: "src-2" as never,
      displayName: "Healthy docs",
      tags: [],
      scope: { kind: "folder", rootPath: join(docsRoot, "healthy"), recursive: true },
    });
    store._internal.db
      .prepare(
        "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-1', :c, 'src-1', 'policy.md', 10, 'text/markdown', 'aa', 'text', '1', 10, 'failed', 'policy.md')",
      )
      .run({ c: capId });
    store.close();

    const result = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "repair-failed" }), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(result.status).toBe(200);

    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const latestJob = inspect._internal.db
      .prepare(
        "SELECT source_ids_json FROM indexing_jobs WHERE capsule_id = :c ORDER BY started_at DESC, id DESC LIMIT 1",
      )
      .get({ c: capId }) as { readonly source_ids_json: string };
    inspect.close();

    expect(JSON.parse(latestJob.source_ids_json)).toEqual(["src-1"]);
  });

  it("returns a structured error when persisted source metadata is corrupt", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs"), recursive: true },
    });
    store._internal.db
      .prepare("UPDATE knowledge_sources SET scope_json = '{' WHERE id = 'src-1'")
      .run();
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({
      error: {
        code: "LOCAL_KNOWLEDGE_UNAVAILABLE",
        message:
          "Local knowledge storage is unavailable. Check the local runtime state and try again.",
      },
    });
    expect(JSON.stringify(result.body)).not.toContain(tmp);
    expect(JSON.stringify(result.body)).not.toContain("scope_json");
  });

  it("projects an abandoned resumable job without finalizing its durable cursor", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    store._internal.db
      .prepare("UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = :c")
      .run({ c: capId });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-running', :c, '[\"src-1\"]', 10, NULL, 'running', 3, 1, 0, 1, NULL, NULL, 'doc-1#u0#c3', 0)",
      )
      .run({ c: capId });
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      health: {
        indexingRecovery: {
          jobId: "job-running",
          state: "resumable",
          sourceCount: 1,
          processedDocuments: 1,
        },
      },
      indexingJobs: [
        {
          id: "job-running",
          status: "running",
          totalDocuments: 3,
          processedDocuments: 1,
          skippedDocuments: 1,
        },
      ],
    });
  });

  it("distinguishes an active in-process job from an abandoned resumable job", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-active', :c, '[\"src-1\"]', 10, NULL, 'running', 3, 1, 0, 1, NULL, NULL, 'doc-1#u0#c3', 0)",
      )
      .run({ c: capId });
    store.close();
    localKnowledgeIndexingRegistry.start(String(capId));
    localKnowledgeIndexingRegistry.attachJobId(String(capId), "job-active");

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.body).toMatchObject({
      health: { indexingRecovery: { jobId: "job-active", state: "active" } },
    });
  });

  describe("pod list run summary (knowledge-pods.html#long)", () => {
    const INSERT_JOB =
      "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES (:id, :c, '[\"src-1\"]', :started, :finished, :status, 5, 4, 1, 0, :code, :message, :token, 0)";

    async function listFor(tmp: string): Promise<Record<string, unknown> | undefined> {
      const result = await handleListLocalKnowledgeCapsules(baseCtx(tmp, "GET"), depsFor(tmp));
      expect(result.status).toBe(200);
      const body = result.body as { readonly capsules: readonly Record<string, unknown>[] };
      return body.capsules[0];
    }

    it("leaves the run out for a pod that was never processed", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      seedStore(tmp).store.close();

      expect(await listFor(tmp)).not.toHaveProperty("latestRun");
    });

    it("projects the newest finished run body-free, without its message", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const { store, capId } = seedStore(tmp);
      const insert = store._internal.db.prepare(INSERT_JOB);
      insert.run({
        id: "job-old",
        c: capId,
        started: 5,
        finished: 6,
        status: "succeeded",
        code: null,
        message: null,
        token: null,
      });
      insert.run({
        id: "job-new",
        c: capId,
        started: 10,
        finished: 40,
        status: "failed",
        code: "EMBEDDING_GATEWAY_UNAVAILABLE",
        message: "secret /srv/path",
        token: null,
      });
      store.close();

      const entry = await listFor(tmp);
      expect(entry?.latestRun).toEqual({
        status: "failed",
        startedAt: 10,
        finishedAt: 40,
        totalDocuments: 5,
        processedDocuments: 4,
        failedDocuments: 1,
        skippedDocuments: 0,
        lastErrorCode: "EMBEDDING_GATEWAY_UNAVAILABLE",
        resumableDocuments: 0,
      });
      expect(JSON.stringify(entry)).not.toContain("/srv/path");
    });

    it("names the resume id of a run an abandoned-job recovery kept resumable (Interrupted)", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const { store, capId } = seedStore(tmp);
      store._internal.db
        .prepare("UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = :c")
        .run({ c: capId });
      store._internal.db.prepare(INSERT_JOB).run({
        id: "job-running",
        c: capId,
        started: 10,
        finished: null,
        status: "running",
        code: null,
        message: null,
        token: "doc-1#u0#c3",
      });
      store.close();

      const entry = await listFor(tmp);
      expect(entry?.latestRun).toMatchObject({ status: "running", resumeJobId: "job-running" });
    });

    it("keeps the resume id off a run that is alive in this process", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const { store, capId } = seedStore(tmp);
      store._internal.db.prepare(INSERT_JOB).run({
        id: "job-active",
        c: capId,
        started: 10,
        finished: null,
        status: "running",
        code: null,
        message: null,
        token: "doc-1#u0#c3",
      });
      store.close();
      localKnowledgeIndexingRegistry.start(String(capId));
      localKnowledgeIndexingRegistry.attachJobId(String(capId), "job-active");

      const entry = await listFor(tmp);
      expect(entry?.latestRun).toMatchObject({ status: "running" });
      expect(entry?.latestRun).not.toHaveProperty("resumeJobId");
    });

    it("carries the step and counts of the large document a running run reads, never its name", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const { store, capId } = seedStore(tmp);
      store._internal.db.prepare(INSERT_JOB).run({
        id: "job-active",
        c: capId,
        started: 10,
        finished: null,
        status: "running",
        code: null,
        message: null,
        token: "doc-1#u0#c3",
      });
      upsertExtractionCheckpoint(store._internal.db, {
        capsuleId: capId,
        documentId: "doc-big" as DocumentId,
        jobId: "job-active",
        strategy: "progressive-pdf",
        phase: "embedding",
        pageCursor: 1240,
        sectionCursor: 0,
        objectCursor: 0,
        extractedTextBytes: 10,
        chunkCursor: 18_400,
        embeddedChunkCursor: 11_420,
        retryCount: 0,
        coverage: "complete",
        fingerprint: {
          sourceContentHash: "h",
          parserVersion: "p",
          policyFingerprint: "f",
          chunkingStrategyVersion: "c",
          embeddingIdentity: {
            provider: "p",
            modelId: "m",
            vectorDimensions: 3,
            vectorMetric: "cosine",
          },
        },
        terminalDiagnostics: [],
        totalPages: 1240,
        createdAt: 1,
        updatedAt: 2,
      });
      store.close();
      localKnowledgeIndexingRegistry.start(String(capId));
      localKnowledgeIndexingRegistry.attachJobId(String(capId), "job-active");

      const entry = await listFor(tmp);
      expect((entry?.latestRun as Record<string, unknown>).largeDocument).toEqual({
        documentId: "doc-big",
        phase: "embedding",
        processedPages: 1240,
        totalPages: 1240,
        chunkCount: 18_400,
        embeddedChunkCount: 11_420,
      });
    });

    it("drops an error code that is not a closed machine code", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const { store, capId } = seedStore(tmp);
      store._internal.db.prepare(INSERT_JOB).run({
        id: "job-1",
        c: capId,
        started: 10,
        finished: 20,
        status: "failed",
        code: "not a code: /tmp/x",
        message: "m",
        token: null,
      });
      store.close();

      expect((await listFor(tmp))?.latestRun).not.toHaveProperty("lastErrorCode");
    });
  });

  it.each([
    { label: "missing", token: null },
    { label: "malformed", token: "bad\ntoken" },
  ])("fails closed for a $label resume token", ({ token }) => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-stranded', :c, '[\"src-1\"]', 10, NULL, 'running', 3, 1, 0, 1, NULL, NULL, :token, 0)",
      )
      .run({ c: capId, token });
    store.close();

    const recoverEnv = openKnowledgeStoreForDeps(depsFor(tmp), { recover: true });
    try {
      const job = recoverEnv.store._internal.db
        .prepare("SELECT status, resume_token FROM indexing_jobs WHERE id = 'job-stranded'")
        .get() as { readonly status: string; readonly resume_token: string | null };
      expect(job).toEqual({ status: "failed", resume_token: token });
    } finally {
      recoverEnv.close();
    }
  });

  it("keeps resumable metadata stable across repeated restart recovery", () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-stable', :c, '[\"src-1\"]', 10, NULL, 'running', 3, 1, 0, 1, NULL, NULL, 'doc-1#u0#c3', 0)",
      )
      .run({ c: capId });
    store.close();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      openKnowledgeStoreForDeps(depsFor(tmp), { recover: true }).close();
    }
    const inspect = openKnowledgeStoreForDeps(depsFor(tmp), { recover: false });
    try {
      const row = inspect.store._internal.db
        .prepare(
          "SELECT status, source_ids_json, resume_token FROM indexing_jobs WHERE id = 'job-stable'",
        )
        .get();
      expect(row).toEqual({
        status: "running",
        source_ids_json: '["src-1"]',
        resume_token: "doc-1#u0#c3",
      });
    } finally {
      inspect.close();
    }
  });

  it("refuses a requested job resume when its durable token is missing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "resume-source");
    mkdirSync(docsRoot, { recursive: true });
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as KnowledgeSourceId,
      displayName: "Resume Source",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-no-token', :c, '[\"src-1\"]', 10, NULL, 'running', 3, 1, 0, 1, NULL, NULL, NULL, 0)",
      )
      .run({ c: capId });
    store.close();

    const result = await handleReindexLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", { mode: "resume", resumeJobId: "job-no-token" }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).toContain("resumable indexing job is no longer available");
  });

  it("resumes the exact abandoned job through the existing resume mode and source scope", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "resume-source");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "resume.md"), "# Resume\n\nContinue safely.\n", "utf8");
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as KnowledgeSourceId,
      displayName: "Resume Source",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-resumable', :c, '[\"src-1\"]', 10, NULL, 'running', 3, 1, 0, 1, NULL, NULL, 'doc-1#u0#c3', 0)",
      )
      .run({ c: capId });
    store.close();

    const result = await handleReindexLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", { mode: "resume", resumeJobId: "job-resumable" }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const inspect = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    try {
      const prior = inspect._internal.db
        .prepare("SELECT status, last_error_code FROM indexing_jobs WHERE id = 'job-resumable'")
        .get();
      const replacement = inspect._internal.db
        .prepare(
          "SELECT status, source_ids_json FROM indexing_jobs WHERE id <> 'job-resumable' ORDER BY started_at DESC LIMIT 1",
        )
        .get();
      expect(prior).toEqual({ status: "failed", last_error_code: "INDEXING_RESUMED" });
      expect(replacement).toEqual({ status: "succeeded", source_ids_json: '["src-1"]' });
    } finally {
      inspect.close();
    }
  });

  it("cancels an active indexing job instead of leaving it running", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nCancelable run.\n", "utf8");

    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: docsRoot, recursive: true },
    });
    store.close();

    const started = deferred<undefined>();
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      localKnowledgeEmbeddingRequest: vi.fn(
        async (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
          started.resolve(undefined);
          await new Promise<void>((resolve) => {
            if (request.signal?.aborted === true) {
              resolve();
              return;
            }
            request.signal?.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
          throw new DOMException("aborted", "AbortError");
        },
      ),
    };

    const startPromise = handleStartLocalKnowledgeCapsuleIndexing(
      { ...baseCtx(tmp, "POST", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );
    await started.promise;
    await waitUntil(() => {
      const inspect = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      try {
        const row = inspect._internal.db
          .prepare(
            "SELECT COUNT(*) AS n FROM indexing_jobs WHERE capsule_id = :c AND status = 'running'",
          )
          .get({ c: capId }) as { readonly n: number };
        return row.n === 1;
      } finally {
        inspect.close();
      }
    });

    const cancelResult = await handleCancelLocalKnowledgeCapsuleIndexing(
      { ...baseCtx(tmp, "DELETE", { confirm: true }), params: { capsuleId: "cap-1" } },
      deps,
    );
    const startResult = await startPromise;
    await awaitDetachedCapsuleIndexing("cap-1");

    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const row = verify._internal.db
      .prepare(
        "SELECT status, finished_at, cancellation_requested FROM indexing_jobs WHERE capsule_id = :c ORDER BY started_at DESC, id DESC LIMIT 1",
      )
      .get({ c: capId }) as {
      readonly status: string;
      readonly finished_at: number | null;
      readonly cancellation_requested: number;
    };
    verify.close();
    expect(cancelResult.status).toBe(200);
    expect(cancelResult.body).toMatchObject({ ok: true, capsuleId: "cap-1" });
    // Detached start: the admission answered 202 long before the cancel; the CANCELLED
    // terminal state lives in the job row asserted below.
    expect(startResult.status).toBe(202);
    expect(row.status).toBe("cancelled");
    expect(row.finished_at).not.toBeNull();
    expect(row.cancellation_requested).toBe(1);
  });

  it.each([
    ["src-1", "src-2", "stale", false],
    ["src-2", "src-1", "ready", true],
  ] as const)(
    "removes only %s and keeps the remaining Pod state truthful",
    async (removed, kept, state, searchable) => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-remove-source-"));
      tempDirs.push(tmp);
      const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: tmp });
      const store = openKnowledgeStore({ dbPath });
      try {
        await seedCapsuleWithVectors(store, { capsuleId: "cap-1", sourceId: "src-1" });
        addSourceToCapsule(store, capsuleId("cap-1"), {
          id: "src-2" as KnowledgeSourceId,
          displayName: "Notes",
          tags: [],
          scope: { kind: "folder", rootPath: join(tmp, "docs-b"), recursive: true },
        });
        updateCapsuleState(store, capsuleId("cap-1"), "ready");
        const events: ServerLogEvent[] = [];
        setServerLogger(
          createServerLogger({ sink: { write: (event) => events.push(event) }, level: "info" }),
        );
        const route = matchRoute(
          "DELETE",
          `/api/local-knowledge/capsules/cap-1/sources/${removed}`,
        );
        if (route === undefined || route === "method-not-allowed")
          throw new Error("Source removal route is missing");
        const result = await route.definition.handler(
          { ...baseCtx(tmp, "DELETE", { confirm: true }), params: route.params },
          depsFor(tmp),
        );
        expect(result).toMatchObject({ status: 200 });
        expect(events).toContainEqual(
          expect.objectContaining({
            op: "local-knowledge.source.connect",
            extra: expect.objectContaining({ route: "remove", outcome: "removed" }) as unknown,
          }),
        );
        expect(getCapsule(store, capsuleId("cap-1"))).toMatchObject({
          lifecycleState: state,
          sourceIds: [kept],
        });
        const removedVectors = store._internal.db
          .prepare("SELECT id FROM vectors WHERE source_id = ?")
          .all(removed);
        expect(removedVectors).toEqual([]);
        expect(
          store._internal.db.prepare("SELECT id FROM vectors WHERE source_id = ?").all(kept)
            .length > 0,
        ).toBe(searchable);
      } finally {
        store.close();
      }
    },
  );

  function sourceRemovalRequest(
    tmp: string,
    endpoint: string,
  ): (confirm: boolean) => Promise<RouteResult> {
    const route = matchRoute("DELETE", `/api/local-knowledge/capsules/cap-1/${endpoint}`);
    if (route === undefined || route === "method-not-allowed") throw new Error("Missing route");
    return async (confirm): Promise<RouteResult> => {
      const outcome = await route.definition.handler(
        { ...baseCtx(tmp, "DELETE", { confirm }), params: route.params },
        depsFor(tmp),
      );
      if (outcome === STREAMING) throw new Error("Source removal returned a stream");
      return outcome;
    };
  }

  it.each([
    ["sources/src-1", true],
    ["connection", true],
    ["connection", false],
  ] as const)(
    "requires confirmation and removes an interrupted source through %s, second source: %s",
    async (endpoint, secondSource) => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-interrupted-remove-"));
      tempDirs.push(tmp);
      const store = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      const pod = capsuleId("cap-1");
      try {
        await seedCapsuleWithVectors(store, { capsuleId: pod, sourceId: "src-1" });
        const linked = secondSource ? ["src-1", "src-2"] : ["src-1"];
        if (secondSource) {
          addSourceToCapsule(store, pod, {
            id: "src-2" as KnowledgeSourceId,
            displayName: "Unrelated source",
            tags: [],
            scope: { kind: "folder", rootPath: join(tmp, "other"), recursive: true },
          });
        }
        const remove = sourceRemovalRequest(tmp, endpoint);
        expect((await remove(false)).status).toBe(400);
        const release = holdPodForIndexing(pod);
        try {
          expect((await remove(true)).status).toBe(409);
          expect(getCapsule(store, pod)).toMatchObject({ sourceIds: linked });
        } finally {
          release();
        }
        const events: ServerLogEvent[] = [];
        setServerLogger(
          createServerLogger({ sink: { write: (event) => events.push(event) }, level: "info" }),
        );
        const settledJobLines = (): readonly ServerLogEvent[] =>
          events.filter(
            (line) =>
              line.op === "indexing.pod.state-settled" &&
              line.correlationId === "interrupted-remove",
          );
        store._internal.db
          .prepare(
            "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, status, total_documents, processed_documents, failed_documents, skipped_documents, resume_token, cancellation_requested) " +
              "VALUES ('interrupted-remove', ?, '[\"src-1\"]', 10, 'running', 2, 1, 0, 0, 'doc-1#u0#c3', 0)",
          )
          .run(pod);
        store._internal.db
          .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)")
          .run(
            `interrupted_index:${pod}`,
            JSON.stringify({
              complete: true,
              inspections: [{ sourceId: "src-1", jobId: "interrupted-remove" }],
            }),
          );
        store._internal.db.exec(
          "CREATE TRIGGER fixture_refuse_source_removal BEFORE DELETE ON main.capsule_sources " +
            "WHEN OLD.id = 'src-1' BEGIN SELECT RAISE(ABORT, 'fixture removal refused'); END",
        );
        await expect(remove(true)).rejects.toThrow("fixture removal refused");
        expect(settledJobLines()).toEqual([]);
        expect(getCapsule(store, pod)).toMatchObject({ sourceIds: linked });
        expect(
          store._internal.db
            .prepare("SELECT status FROM indexing_jobs WHERE id = 'interrupted-remove'")
            .get(),
        ).toEqual({ status: "running" });
        store._internal.db.exec("DROP TRIGGER fixture_refuse_source_removal");
        expect((await remove(true)).status).toBe(200);
        expect(settledJobLines()).toHaveLength(1);
        expect(settledJobLines()[0]).toMatchObject({
          extra: {
            capsuleIdDigest: expect.stringMatching(/^[0-9a-f]+$/u) as unknown,
            podState: secondSource ? "error" : "draft",
          },
        });
        expect(settledJobLines()[0]).not.toHaveProperty("extra.sourceInspectionPending");
        expect(getCapsule(store, pod)).toMatchObject({
          sourceIds: endpoint === "connection" ? [] : linked.slice(1),
        });
        expect(
          store._internal.db
            .prepare("SELECT status FROM indexing_jobs WHERE id = 'interrupted-remove'")
            .get(),
        ).toEqual({ status: "failed" });
        expect(
          store._internal.db.prepare("SELECT id FROM vectors WHERE capsule_id = ?").all(pod),
        ).toEqual([]);
      } finally {
        store.close();
      }
    },
  );

  it("disconnects a capsule by removing its linked sources and resetting it to draft", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs-a"), recursive: true },
    });
    addSourceToCapsule(store, capId, {
      id: "src-2" as never,
      displayName: "Notes",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs-b"), recursive: true },
    });
    store.close();

    const result = await handleDisconnectLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "DELETE", { confirm: true }), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, capsuleId: "cap-1" });

    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const capsule = verify._internal.db
      .prepare("SELECT lifecycle_state FROM capsules WHERE id = :c")
      .get({ c: capId }) as { readonly lifecycle_state: string };
    const sources = verify._internal.db
      .prepare("SELECT COUNT(*) AS n FROM capsule_sources WHERE capsule_id = :c")
      .get({ c: capId }) as { readonly n: number };
    verify.close();
    expect(capsule.lifecycle_state).toBe("draft");
    expect(sources.n).toBe(0);
  });

  it("deletes a capsule index explicitly", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store } = seedStore(tmp);
    store.close();

    const result = await handleDeleteLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "DELETE"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      capsuleId: "cap-1",
      affectedCapsuleSetIds: [],
      cleanupVerified: true,
    });

    const verify = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const row = verify._internal.db
      .prepare("SELECT COUNT(*) AS n FROM capsules WHERE id = 'cap-1'")
      .get() as { readonly n: number };
    const auditRow = verify._internal.db
      .prepare(
        "SELECT kind FROM capsule_audit_events WHERE capsule_id = 'cap-1' ORDER BY occurred_at DESC LIMIT 1",
      )
      .get() as { readonly kind: string } | undefined;
    verify.close();
    expect(row.n).toBe(0);
    expect(auditRow).toEqual({ kind: "capsule-deleted" });
  });

  it("reports vectorCompatible=false when the gateway embedding model rotates away from the capsule's pinned model (#189 O2)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store } = seedStore(tmp);
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp, "text-embedding-3-large"),
    );

    expect(result.status).toBe(200);
    const body = result.body as {
      readonly health: {
        readonly vectorCompatible: boolean;
        readonly embeddingCompatibility?: CapsuleHealth["embeddingCompatibility"];
        readonly staleReasons: readonly string[];
      };
    };
    expect(body.health.vectorCompatible).toBe(false);
    expect(body.health.embeddingCompatibility).toMatchObject({
      status: "incompatible",
      reason: "pinned-model-not-configured",
      pinnedModelId: "text-embedding-3-small",
      currentModelId: "text-embedding-3-large",
    });
    expect(body.health.staleReasons.some((reason) => /embedding model/i.test(reason))).toBe(true);
  });

  it("reports vectorCompatible=false when gateway config is missing", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store } = seedStore(tmp);
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      { ...depsFor(tmp), config: undefined, configPresent: false },
    );

    expect(result.status).toBe(200);
    const body = result.body as {
      readonly health: {
        readonly vectorCompatible: boolean;
        readonly embeddingCompatibility?: CapsuleHealth["embeddingCompatibility"];
        readonly staleReasons: readonly string[];
      };
    };
    expect(body.health.vectorCompatible).toBe(false);
    expect(body.health.embeddingCompatibility).toMatchObject({
      status: "unknown",
      reason: "gateway-config-missing",
      pinnedModelId: "text-embedding-3-small",
    });
    expect(body.health.staleReasons.some((reason) => /gateway configuration/i.test(reason))).toBe(
      true,
    );
  });

  it("reports vectorCompatible=false when the configured model is present but explicitly chat-only", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store } = seedStore(tmp);
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp, {
        ...gatewayConfig("text-embedding-3-small"),
        capabilities: [chatCapability("text-embedding-3-small")],
      }),
    );

    expect(result.status).toBe(200);
    const body = result.body as {
      readonly health: {
        readonly vectorCompatible: boolean;
        readonly embeddingCompatibility?: CapsuleHealth["embeddingCompatibility"];
        readonly staleReasons: readonly string[];
      };
    };
    expect(body.health.vectorCompatible).toBe(false);
    expect(body.health.embeddingCompatibility).toMatchObject({
      status: "incompatible",
      reason: "configured-model-not-embedding",
      pinnedModelId: "text-embedding-3-small",
    });
    expect(
      body.health.staleReasons.some((reason) =>
        /not available as an embedding model/i.test(reason),
      ),
    ).toBe(true);
  });

  it("rejects a reindex request with a non-boolean force field (#189 O2)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store } = seedStore(tmp);
    store.close();

    const result = await handleReindexLocalKnowledgeCapsule(
      {
        ...baseCtx(tmp, "POST", { mode: "changed-files", force: "yes" }),
        params: { capsuleId: "cap-1" },
      },
      depsFor(tmp),
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  });

  describe("selectEmbeddingModelId (#621)", () => {
    it("returns undefined when providers list is empty", () => {
      expect(selectEmbeddingModelId({ providers: [] })).toBeUndefined();
    });

    it("returns undefined when config is null", () => {
      expect(selectEmbeddingModelId(null)).toBeUndefined();
    });

    it("returns undefined when config is undefined", () => {
      expect(selectEmbeddingModelId(undefined)).toBeUndefined();
    });

    it("picks the first embedding provider from a chat-first list", () => {
      const config = {
        providers: [
          { modelId: "gpt-oss-120b" },
          { modelId: "text-embedding-3-large" },
          { modelId: "text-embedding-3-small" },
        ],
      };
      expect(selectEmbeddingModelId(config)).toBe("text-embedding-3-large");
    });

    it("returns undefined when no configured provider is embedding-capable", () => {
      const config = {
        providers: [{ modelId: "gpt-oss-120b" }, { modelId: "gpt-oss-40b" }],
      };
      expect(selectEmbeddingModelId(config)).toBeUndefined();
    });

    it("matches embed pattern case-insensitively", () => {
      const config = { providers: [{ modelId: "My-EMBED-Model" }] };
      expect(selectEmbeddingModelId(config)).toBe("My-EMBED-Model");
    });

    it("returns the only provider when it is an embedding model", () => {
      const config = { providers: [{ modelId: "text-embedding-ada-002" }] };
      expect(selectEmbeddingModelId(config)).toBe("text-embedding-ada-002");
    });

    it("respects an explicit chat override for an embedding-looking model id", () => {
      const modelId = "text-embedding-3-small";
      const config = {
        ...gatewayConfig(modelId),
        capabilities: [chatCapability(modelId)],
      };
      expect(selectEmbeddingModelId(config)).toBeUndefined();
    });
  });

  // A gateway that lists several embedding engines must bind ONE of them consistently: pod
  // creation, full re-embed, repository semantic search and memory all read the same order, which
  // is the preference `selectConfiguredModel({ kind: "embedding" })` already applies.
  describe("the default embedding model is one deterministic choice", () => {
    function severalEmbeddingConfig(): GatewayConfig {
      const base = gatewayConfig("embed-first-expensive");
      const [template] = base.providers;
      if (template === undefined) throw new Error("missing provider template");
      return {
        ...base,
        providers: ["embed-first-expensive", "embed-second-cheap", "embed-third-cheap"].map(
          (modelId) => ({ ...template, modelId }),
        ),
        capabilities: [
          { ...embeddingCapability("embed-first-expensive"), costClass: "high" },
          { ...embeddingCapability("embed-second-cheap"), costClass: "low" },
          { ...embeddingCapability("embed-third-cheap"), costClass: "low" },
        ],
      };
    }

    it("orders embedding providers cheapest first, configured order breaking ties", () => {
      const config = severalEmbeddingConfig();
      expect(configuredEmbeddingProviders(config).map((provider) => provider.modelId)).toEqual([
        "embed-second-cheap",
        "embed-third-cheap",
        "embed-first-expensive",
      ]);
      expect(selectEmbeddingModelId(config)).toBe("embed-second-cheap");
      expect(selectEmbeddingModelId(config)).toBe(
        selectConfiguredModel(config, { kind: "embedding" }),
      );
    });

    // #4821: the configured central embedding model leads; the rest keep their cost order.
    it("puts the configured central embedding model first and agrees with the selector", () => {
      const config: GatewayConfig = {
        ...severalEmbeddingConfig(),
        retrieval: { embeddingModelId: "embed-first-expensive" },
      };
      expect(configuredEmbeddingModelIds(config)).toEqual([
        "embed-first-expensive",
        "embed-second-cheap",
        "embed-third-cheap",
      ]);
      expect(selectEmbeddingModelId(config)).toBe(
        selectConfiguredModel(config, { kind: "embedding" }),
      );
      expect(centralEmbeddingModel(config)?.modelId).toBe("embed-first-expensive");
    });

    it("never lets a chat provider into the embedding order", () => {
      const config = severalEmbeddingConfig();
      const [template] = config.providers;
      if (template === undefined) throw new Error("missing provider template");
      const withChat: GatewayConfig = {
        ...config,
        providers: [{ ...template, modelId: "chat-first" }, ...config.providers],
        capabilities: [chatCapability("chat-first"), ...(config.capabilities ?? [])],
      };
      expect(configuredEmbeddingModelIds(withChat)).not.toContain("chat-first");
    });

    it("binds a new pod to the elected embedding model, not merely the first listed", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);

      const result = await handleCreateLocalKnowledgeCapsule(
        baseCtx(tmp, "POST", { displayName: "Preferred Embed" }),
        depsFor(tmp, severalEmbeddingConfig()),
      );

      expect(result.status).toBe(201);
      const body = result.body as {
        readonly capsule: { readonly embeddingModelIdentity: { readonly modelId: string } };
      };
      expect(body.capsule.embeddingModelIdentity.modelId).toBe("embed-second-cheap");
    });
  });

  describe("defaultEmbeddingIdentity vectorDimensions derivation (#621)", () => {
    // Exercise via handleCreateLocalKnowledgeCapsule which calls defaultEmbeddingIdentity.
    it("records 3072 dimensions for text-embedding-3-large", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);

      const result = await handleCreateLocalKnowledgeCapsule(
        baseCtx(tmp, "POST", { displayName: "Large Embed" }),
        depsFor(tmp, "text-embedding-3-large"),
      );

      expect(result.status).toBe(201);
      const body = result.body as {
        readonly capsule: {
          readonly embeddingModelIdentity: { readonly vectorDimensions: number };
        };
      };
      expect(body.capsule.embeddingModelIdentity.vectorDimensions).toBe(3072);
    });

    it("records 1536 dimensions for text-embedding-3-small", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);

      const result = await handleCreateLocalKnowledgeCapsule(
        baseCtx(tmp, "POST", { displayName: "Small Embed" }),
        depsFor(tmp, "text-embedding-3-small"),
      );

      expect(result.status).toBe(201);
      const body = result.body as {
        readonly capsule: {
          readonly embeddingModelIdentity: { readonly vectorDimensions: number };
        };
      };
      expect(body.capsule.embeddingModelIdentity.vectorDimensions).toBe(1536);
    });

    it("verifies provisional dimensions before indexing an unknown embedding model", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const docsRoot = join(tmp, "docs");
      mkdirSync(docsRoot);
      writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nVerified before indexing.\n", "utf8");
      const deps = depsFor(tmp, "my-custom-embedding-v1");

      const result = await handleCreateLocalKnowledgeCapsule(
        baseCtx(tmp, "POST", { displayName: "Unknown Embed" }),
        deps,
      );

      expect(result.status).toBe(201);
      const body = result.body as {
        readonly capsule: {
          readonly id: KnowledgeCapsuleId;
          readonly embeddingModelIdentity: {
            readonly vectorDimensions: number;
            readonly embeddingSpaceFingerprint?: string;
          };
        };
      };
      expect(body.capsule.embeddingModelIdentity.vectorDimensions).toBe(1536);
      expect(body.capsule.embeddingModelIdentity.embeddingSpaceFingerprint).toBeUndefined();

      const store = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      addSourceToCapsule(store, body.capsule.id, {
        id: "src-custom-embedding" as KnowledgeSourceId,
        displayName: "Policies",
        tags: [],
        scope: { kind: "files", rootPath: docsRoot, files: ["policy.md"] },
      });
      store.close();

      const indexed = await startIndexingToTerminal(
        {
          ...baseCtx(tmp, "POST", {}),
          params: { capsuleId: body.capsule.id },
        },
        deps,
      );

      expect(indexed.status, JSON.stringify(indexed.body)).toBe(202);
      const verify = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      const verified = getCapsule(verify, body.capsule.id);
      verify.close();
      expect(verified?.embeddingModelIdentity.vectorDimensions).toBe(768);
      expect(verified?.embeddingModelIdentity.embeddingSpaceFingerprint).toMatch(
        /^keiko-embedding-space-fingerprint-v1:/u,
      );
    });

    it("passes shared gateway egress to embedding probes when the provider has no override", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const egress = { httpsProxy: "http://proxy.example:8080", noProxy: ["localhost"] };
      const config: GatewayConfig = { ...gatewayConfig("text-embedding-3-small"), egress };
      const seen: OpenAIEmbeddingRequest[] = [];
      const deps: UiHandlerDeps = {
        ...depsFor(tmp, config),
        localKnowledgeEmbeddingRequest: vi.fn(
          (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
            seen.push(request);
            return Promise.resolve({
              ok: true as const,
              value: {
                vector: Float32Array.from(
                  { length: embeddingDimensionsForTestModel(request.modelId) },
                  (_, index) => index / 1000,
                ),
                modelId: request.modelId,
              },
            });
          },
        ),
      };

      const env = openStoreForDeps(deps);
      const result = await resolveNewCapsuleEmbeddingIdentity(deps, env.store, undefined).finally(
        () => {
          env.close();
        },
      );

      expect(result.ok).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((request) => request.egress === egress)).toBe(true);
      deps.store.close();
    });

    it("marks new capsules incompatible when the configured embedding gateway changes", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const modelId = "text-embedding-3-small";

      const created = await handleCreateLocalKnowledgeCapsule(
        baseCtx(tmp, "POST", { displayName: "Gateway Bound" }),
        depsFor(tmp, modelId),
      );

      expect(created.status).toBe(201);
      const createdBody = created.body as {
        readonly capsule: {
          readonly id: KnowledgeCapsuleId;
          readonly embeddingModelIdentity: { readonly provider: string };
        };
      };
      expect(createdBody.capsule.embeddingModelIdentity.provider).toMatch(
        /^openai-compatible:[0-9a-f]{16}$/,
      );
      expect(createdBody.capsule.embeddingModelIdentity.provider).not.toContain("gateway.example");

      const baseGateway = gatewayConfig(modelId);
      const baseProvider = baseGateway.providers[0];
      if (baseProvider === undefined) throw new Error("test gateway missing provider");
      const changedGateway = {
        ...baseGateway,
        providers: [
          {
            ...baseProvider,
            baseUrl: "https://other-gateway.example.test/v1",
          },
        ],
      };
      const fetched = await handleGetLocalKnowledgeCapsule(
        {
          ...baseCtx(tmp, "GET"),
          params: { capsuleId: createdBody.capsule.id },
        },
        depsFor(tmp, changedGateway),
      );

      expect(fetched.status).toBe(200);
      const fetchedBody = fetched.body as {
        readonly health: {
          readonly vectorCompatible: boolean;
          readonly staleReasons: readonly string[];
        };
      };
      expect(fetchedBody.health.vectorCompatible).toBe(false);
      expect(
        fetchedBody.health.staleReasons.some((reason) => /embedding gateway/i.test(reason)),
      ).toBe(true);
    });
  });

  it("selects the embedding provider over a chat-first provider when creating a capsule (#621)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);

    const deps: UiHandlerDeps = {
      ...depsFor(tmp, "text-embedding-3-small"),
      config: {
        providers: [
          {
            modelId: "gpt-oss-120b",
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "redacted",
            timeoutMs: 30_000,
            maxRetries: 1,
            retryBaseDelayMs: 100,
          },
          {
            modelId: "text-embedding-3-small",
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "redacted",
            timeoutMs: 30_000,
            maxRetries: 1,
            retryBaseDelayMs: 100,
          },
        ],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
      },
    };

    const result = await handleCreateLocalKnowledgeCapsule(
      baseCtx(tmp, "POST", { displayName: "Mixed Config Capsule" }),
      deps,
    );

    expect(result.status).toBe(201);
    const body = result.body as {
      readonly capsule: {
        readonly embeddingModelIdentity: {
          readonly modelId: string;
          readonly vectorDimensions: number;
        };
      };
    };
    expect(body.capsule.embeddingModelIdentity.modelId).toBe("text-embedding-3-small");
    expect(body.capsule.embeddingModelIdentity.vectorDimensions).toBe(1536);
  });

  it("binds only the central embedding model and refuses an unhealthy one instead of falling back (#4821)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seenModelIds: string[] = [];
    const unhealthyModelId = "multilingual-e5-large";
    const healthyModelId = "Qwen3-Embedding-8B";
    const deps: UiHandlerDeps = {
      ...depsFor(tmp, healthyModelId),
      config: {
        providers: [
          {
            modelId: "gpt-oss-120b",
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "redacted",
            timeoutMs: 30_000,
            maxRetries: 1,
            retryBaseDelayMs: 100,
          },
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
        capabilities: [
          chatCapability("gpt-oss-120b"),
          embeddingCapability(unhealthyModelId),
          embeddingCapability(healthyModelId),
        ],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
      },
      localKnowledgeEmbeddingRequest: vi.fn(
        (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
          seenModelIds.push(request.modelId);
          if (request.modelId === unhealthyModelId) {
            return Promise.resolve({ ok: false as const, kind: "unsupported-model" as const });
          }
          return Promise.resolve({
            ok: true as const,
            value: {
              vector: Float32Array.from({ length: 1536 }, (_, index) => index / 1000),
              modelId: request.modelId,
            },
          });
        },
      ),
    };

    const env = openStoreForDeps(deps);
    try {
      // The first embedding model is the central one when no central model is named: an unhealthy
      // central model refuses, and no other configured embedding model is ever bound in its place.
      const refused = await resolveNewCapsuleEmbeddingIdentity(deps, env.store, undefined);
      expect(refused.ok).toBe(false);
      expect(new Set(seenModelIds)).toEqual(new Set([unhealthyModelId]));

      // Naming the healthy model as the central one binds it, proven by its own preflight.
      const base = deps.config;
      if (base === undefined) throw new Error("expected a gateway configuration");
      const central: UiHandlerDeps = {
        ...deps,
        config: { ...base, retrieval: { embeddingModelId: healthyModelId } },
      };
      seenModelIds.length = 0;
      const result = await resolveNewCapsuleEmbeddingIdentity(central, env.store, undefined);
      expect(result.ok).toBe(true);
      expect(new Set(seenModelIds)).toEqual(new Set([healthyModelId]));
      if (!result.ok) throw new Error("expected a verified embedding identity");
      expect(result.identity.modelId).toBe(healthyModelId);
      expect(result.identity.vectorDimensions).toBe(1536);
    } finally {
      env.close();
    }
  });

  it("repairs a LiteLLM upstream embedding alias before indexing an existing capsule", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const docsRoot = join(tmp, "docs");
    mkdirSync(docsRoot, { recursive: true });
    writeFileSync(join(docsRoot, "policy.md"), "# Policy\n\nKeiko indexes this file.\n", "utf8");

    const routeModelId = "Qwen3-Embedding-8B";
    const upstreamModelId = "RedHatAI/Qwen3-Embedding-8B";
    const baseUrl = "https://gateway.example.test/v1";
    const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: tmp });
    const store = openKnowledgeStore({ dbPath });
    createCapsule(store, {
      id: "cap-litellm-alias" as KnowledgeCapsuleId,
      displayName: "LiteLLM Alias Capsule",
      tags: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: {
        provider: embeddingProviderIdentityForTest(baseUrl),
        modelId: upstreamModelId,
        vectorDimensions: 4096,
        vectorMetric: "cosine",
      },
      lifecycleState: "ready",
      storageReference: "capsules/cap-litellm-alias",
    });
    addSourceToCapsule(store, "cap-litellm-alias" as KnowledgeCapsuleId, {
      id: "src-litellm-alias" as KnowledgeSourceId,
      displayName: "Policies",
      tags: [],
      scope: { kind: "files", rootPath: docsRoot, files: ["policy.md"] },
    });
    store.close();

    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      config: {
        providers: [
          {
            modelId: routeModelId,
            baseUrl,
            apiKey: "redacted",
            timeoutMs: 30_000,
            maxRetries: 1,
            retryBaseDelayMs: 100,
          },
        ],
        capabilities: [embeddingCapability(routeModelId)],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
      },
      localKnowledgeEmbeddingRequest: vi.fn(
        (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
          expect(request.modelId).toBe(routeModelId);
          return Promise.resolve({
            ok: true as const,
            value: {
              vector: Float32Array.from({ length: 4096 }, (_, index) => index / 1000),
              modelId: upstreamModelId,
            },
          });
        },
      ),
    };

    const result = await startIndexingToTerminal(
      {
        ...baseCtx(tmp, "POST", { confirm: true }),
        params: { capsuleId: "cap-litellm-alias" },
      },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(202);
    const verify = openKnowledgeStore({ dbPath });
    const capsule = getCapsule(verify, "cap-litellm-alias" as KnowledgeCapsuleId);
    const vectors = verify._internal.db
      .prepare(
        "SELECT embedding_model_id, embedding_model_revision, vector_dimensions FROM vectors WHERE capsule_id = :c",
      )
      .all({ c: "cap-litellm-alias" }) as unknown as readonly {
      readonly embedding_model_id: string;
      readonly embedding_model_revision: string | null;
      readonly vector_dimensions: number;
    }[];
    verify.close();

    expect(capsule?.embeddingModelIdentity).toMatchObject({
      modelId: routeModelId,
      modelRevision: upstreamModelId,
      vectorDimensions: 4096,
    });
    expect(vectors.length).toBeGreaterThan(0);
    expect(
      vectors.every(
        (row) =>
          row.embedding_model_id === routeModelId &&
          row.embedding_model_revision === upstreamModelId &&
          row.vector_dimensions === 4096,
      ),
    ).toBe(true);
  });

  it("surfaces parserDiagnostics and indexingJobs truncation totals on the detail response (#189 F4)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const { store, capId } = seedStore(tmp);
    addSourceToCapsule(store, capId, {
      id: "src-1" as never,
      displayName: "Policies",
      tags: [],
      scope: { kind: "folder", rootPath: join(tmp, "docs"), recursive: true },
    });
    store._internal.db
      .prepare(
        "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) VALUES ('doc-1', :c, 'src-1', 'policy.txt', 10, 'text/plain', 'aa', 'text', '1', 10, 'failed', 'policy.txt')",
      )
      .run({ c: capId });
    store._internal.db
      .prepare(
        "INSERT INTO parser_diagnostics (id, capsule_id, document_id, severity, code, message, page_number, created_at) VALUES ('diag-1', :c, 'doc-1', 'error', 'PARSE_ERR', 'Parser failed', 1, 11)",
      )
      .run({ c: capId });
    // The note of an unfinished read is bookkeeping, neither listed nor counted.
    store._internal.db
      .prepare(
        "INSERT INTO parser_diagnostics (id, capsule_id, document_id, severity, code, message, page_number, created_at) VALUES ('doc-1#read-start', :c, 'doc-1', 'info', 'READ_STARTED', 'aa:3 1', NULL, 12)",
      )
      .run({ c: capId });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-1', :c, '[\"src-1\"]', 12, 13, 'failed', 1, 0, 1, 0, 'PARSE_ERR', 'Parser failed', NULL, 0)",
      )
      .run({ c: capId });
    store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      parserDiagnostics: [{ code: "PARSE_ERR" }],
      parserDiagnosticsTotal: 1,
      parserDiagnosticsTruncated: false,
      indexingJobsTotal: 1,
      indexingJobsTruncated: false,
    });
  });
});

describe("local-knowledge large-document health (Issue #1286)", () => {
  function seedLargeDocumentCheckpoint(
    store: ReturnType<typeof openKnowledgeStore>,
    capId: KnowledgeCapsuleId,
    coverage: CoverageQuality = "partial",
  ): void {
    upsertExtractionCheckpoint(store._internal.db, {
      capsuleId: capId,
      documentId: "doc-1" as DocumentId,
      jobId: "job-1",
      strategy: "progressive-pdf",
      phase: "embedding",
      pageCursor: 12,
      sectionCursor: 0,
      objectCursor: 100,
      extractedTextBytes: 5000,
      chunkCursor: 20,
      embeddedChunkCursor: 8,
      retryCount: 0,
      coverage,
      fingerprint: {
        sourceContentHash: "abcd",
        parserVersion: "progressive-pdf@1",
        policyFingerprint: "ldp1",
        chunkingStrategyVersion: "chunker@2",
        embeddingIdentity: {
          provider: "openai",
          modelId: "text-embedding-3-small",
          vectorDimensions: 1536,
          vectorMetric: "cosine",
        },
      },
      terminalDiagnostics: [],
      createdAt: 1,
      updatedAt: 2,
    });
    store._internal.db
      .prepare(
        "INSERT INTO parser_diagnostics (id, capsule_id, document_id, severity, code, message, page_number, created_at) VALUES (:id, :c, NULL, 'warning', 'PARTIAL_COVERAGE', :m, NULL, 1)",
      )
      .run({
        id: "diag-1",
        c: capId,
        m: "page has no extractable text layer; indexed with partial coverage",
      });
  }

  it.each([
    ["text-only", 0],
    ["partial", 1],
    ["none", 1],
  ] as const)(
    "counts a stored %s document of an existing Pod as partly covered %i times",
    async (coverage, counted) => {
      const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
      tempDirs.push(tmp);
      const seeded = seedStore(tmp);
      seedLargeDocumentCheckpoint(seeded.store, seeded.capId, coverage);
      seeded.store.close();

      const result = await handleGetLocalKnowledgeCapsule(
        { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
        depsFor(tmp),
      );

      // A PDF read without a multimodal model has all of its text; only a real gap is counted.
      expect(result.body).toMatchObject({
        largeDocumentHealth: { partialCoverageDocuments: counted },
        health: { partialCoverageDocuments: counted },
      });
    },
  );

  it("omits standard-buffer checkpoints from progress and resumable documents", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    seedLargeDocumentCheckpoint(seeded.store, seeded.capId);
    const result = seeded.store._internal.db
      .prepare(
        "UPDATE extraction_checkpoints SET strategy = 'standard-buffer', phase = 'extracted' WHERE document_id = 'doc-1'",
      )
      .run();
    expect(result.changes).toBe(1);
    seeded.store.close();

    const response = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      largeDocumentHealth: { progress: [], resumableDocuments: [] },
    });
  });

  it("surfaces resource policy, progress, partial coverage, quality warnings, and resumable docs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    const seeded = seedStore(tmp);
    seedLargeDocumentCheckpoint(seeded.store, seeded.capId);
    seeded.store.close();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "GET"), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    expect(result.status).toBe(200);
    const body = result.body as Record<string, unknown>;
    const largeDoc = body.largeDocumentHealth as CapsuleLargeDocumentHealth;
    expect(largeDoc.resourcePolicy.largeFileThresholdBytes).toBeGreaterThan(0);
    expect(largeDoc.capabilities.ocr).toBe("unavailable");
    expect(largeDoc.progress).toHaveLength(1);
    expect(largeDoc.progress[0]?.phase).toBe("embedding");
    expect(largeDoc.progress[0]?.resumable).toBe(true);
    expect(largeDoc.resumableDocuments).toContain("doc-1");
    expect(largeDoc.partialCoverageDocuments).toBe(1);
    expect(largeDoc.qualityWarnings).toHaveLength(1);

    const health = body.health as CapsuleHealth;
    expect(health.partialCoverageDocuments).toBe(1);
    expect(health.resumableDocuments).toBe(1);
    expect(health.qualityWarnings).toHaveLength(1);
    // Redaction: the surfaced warning carries no absolute path.
    expect(health.qualityWarnings?.[0]).not.toContain("/");
  });

  it("accepts the resume reindex mode without a validation error", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-"));
    tempDirs.push(tmp);
    seedStore(tmp).store.close();
    const result = await handleReindexLocalKnowledgeCapsule(
      { ...baseCtx(tmp, "POST", { mode: "resume" }), params: { capsuleId: "cap-1" } },
      depsFor(tmp),
    );
    // The capsule has no sources, so the handler returns a conflict rather than indexing — but the
    // `resume` mode passes validation (a rejected mode would be a 400 invalid-request).
    expect(result.status).not.toBe(400);
  });
});
