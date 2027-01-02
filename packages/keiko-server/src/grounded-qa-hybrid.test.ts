import {
  buildGroundedAnswerContextPackSummary,
  DEFAULT_GROUNDING_LIMITS,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { reliableCitationRuntime } from "../../../tests/support/reliable-citation-runtime.js";
import { citationBehaviourFor } from "./grounded-citation-capability.js";
import { failInvalidOmissionAssembly } from "../../../tests/support/invalid-context-assembly.js";
// Tests for the hybrid grounded path (Epic #189 Slice 2). Drives `handleGroundedAsk` with
// injected seams (no real embeddings, no real workspace) while keeping a REAL KnowledgeStore so
// `selectedCapsulesForScope` resolves actual capsule rows and `scopeStateFailure` detects not-ready
// states. Every test is mutation-robust: a single-line change in the source — a swapped count, a
// missing `.source` tag, a dropped skip-uncertainty — must make at least one assertion fail.

import { setImmediate } from "node:timers/promises";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  DEFAULT_EXPLORATION_BUDGET,
  validateConnectedContextPack,
  type ConnectedContextPack,
  type ExplorationBudget,
} from "@oscharko-dev/keiko-contracts/connected-context";
import type {
  ChatConnectedScope,
  ChatLocalKnowledgeScope,
  GroundedAnswer,
  HybridGroundedAnswer,
  LocalKnowledgeGroundedAnswer,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  CapsuleSetId,
  ChunkId,
  DocumentId,
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgePodModelUsePolicy,
  KnowledgeSourceId,
  RetrievalReference,
  EvidenceManifest,
  EvidenceStore,
  UncertaintyMarker,
} from "@oscharko-dev/keiko-contracts";
import {
  KNOWLEDGE_POD_MODEL_USE_POLICY_SCHEMA_VERSION,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";

import {
  adoptActiveCentralEmbedding,
  createCapsuleSet,
  cutOverEmbeddingMigration,
  holdPodForIndexing,
  openKnowledgeStore,
  persistHtmlManualSourceMetadata,
  reembedPodIntoShadow,
  resolveKnowledgeStorePath,
  startEmbeddingMigration,
  updateCapsuleState,
  type KnowledgeStore,
  type RetrievalResult,
  type SearchOutcome,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  scriptedAdapter,
  seedCapsuleWithVectors,
} from "@oscharko-dev/keiko-local-knowledge/testing";

import {
  buildSelectedScopeFrom,
  handleGroundedAsk,
  modelWindowAwareBudget,
  sizeExclusionLines,
  withPromptExcerptByteLimit,
  type GroundedRunner,
  type HybridSeam,
} from "./grounded-qa.js";
import { groundedSourceScopeFingerprint } from "./grounded-qa-multi-source.js";
import { deriveContextProfile } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { EntailmentStage } from "./grounded-entailment-stage.js";
import { ClarificationNeededError } from "./grounded-orchestrator.js";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  createDefaultChatCapability,
  parseGatewayConfig,
  requestLiteLLMRerank,
  type GatewayCallRequest,
  type OpenAIEmbeddingOutcome,
  type ModelCapability,
  type NormalizedResponse,
  type RerankOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import type { GroundedRetriever } from "./grounded-qa-multi-source.js";
import {
  EmbeddingAdapterError,
  connectorQuery,
  connectorRetrievalTopK,
  createHybridAnswerer,
  estimateConnectorExcerptBytes,
  hashString32,
  runHybridGroundedAsk,
  type ConnectorRetrieve,
  type HybridGroundedAskCtx,
} from "./grounded-qa-hybrid.js";
import { normalizeGroundedAnswerPayload } from "./grounded-answer.js";
import { createInMemoryUiStore, createNodeUiStore, type UiStore } from "./store/index.js";
import { createMemoryVault } from "@oscharko-dev/keiko-memory-vault";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";
import type { UiHandlerDeps } from "./deps.js";
import { buildRedactor, createRunRegistry } from "./index.js";
import { createKnowledgeRequirementsProvider } from "./requirementsTool.js";
import {
  createKnowledgeRetrievalTurn,
  knowledgeCitationReadout,
} from "./knowledge-retrieval-turn.js";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { loadChatContinuityCheckpoint } from "./chat-compaction-resurfacing.js";
import { attachContextBudgetDiagnostics } from "./grounded-context-diagnostics.js";
import type { RouteContext } from "./routes.js";
import type { OrchestratorInput, RetrievalOnlyOutput } from "./grounded-orchestrator.js";
import { mockRequest, mockResponse } from "./_support.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import {
  closeFileServerLogSinks,
  createServerLogger,
  setServerLogger,
} from "./observability/index.js";
import { lookupGroundedTurn } from "./grounded-turn-registry.js";
import { runLocalKnowledgeProvider } from "./editor/codingContextProviders.js";
import { handleEditorLocalKnowledgeRetrieve } from "./editor/contextRoutes.js";
import { assembleCodingContext } from "./editor/codingContext.js";
import { retrieveEditorLocalKnowledge } from "./editor/localKnowledgeRetrieval.js";
import { processServerLogSink } from "./process-log-sink.js";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { WorkspaceNotFoundError } from "@oscharko-dev/keiko-workspace";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
  expectRegisteredActivityLogLine,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const NOW = 1_700_000_000_000;

const dataOnlyDifferential = vi.hoisted(() => ({
  enabled: false,
  serial: 0,
  packs: [] as unknown[],
}));
const toolGroupGate = vi.hoisted(() => ({
  afterRead: undefined as
    ((result: SearchOutcome, modelId: string | undefined) => Promise<void>) | undefined,
}));
const connectorReadGate = vi.hoisted(() => ({
  afterRead: undefined as
    ((result: RetrievalResult, modelId: string | undefined) => Promise<void>) | undefined,
}));
const memoryDeliveryGate = vi.hoisted(() => ({
  pause: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("./memory-turn-enablement.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./memory-turn-enablement.js")>();
  return {
    ...actual,
    answerMemoryResult: async (
      ...args: Parameters<typeof actual.answerMemoryResult>
    ): ReturnType<typeof actual.answerMemoryResult> => {
      const delivery = await actual.answerMemoryResult(...args);
      // The precomputed recall reaches this port during canonical answer enrichment.
      if (args[2] !== undefined && memoryDeliveryGate.pause !== undefined) {
        await memoryDeliveryGate.pause();
      }
      return delivery;
    },
  };
});
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: (
      ...args: Parameters<typeof actual.randomUUID>
    ): ReturnType<typeof actual.randomUUID> =>
      dataOnlyDifferential.enabled
        ? `00000000-0000-4000-8000-abcdef${String(++dataOnlyDifferential.serial).padStart(6, "0")}`
        : actual.randomUUID(...args),
  };
});
vi.mock("@oscharko-dev/keiko-local-knowledge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@oscharko-dev/keiko-local-knowledge")>();
  return {
    ...actual,
    searchVectorsForScope: async (
      ...args: Parameters<typeof actual.searchVectorsForScope>
    ): ReturnType<typeof actual.searchVectorsForScope> => {
      const result = await actual.searchVectorsForScope(...args);
      await toolGroupGate.afterRead?.(result, args[4].centralEmbeddingModel?.modelId);
      return result;
    },
    runLocalKnowledgeRetrieval: async (
      ...args: Parameters<typeof actual.runLocalKnowledgeRetrieval>
    ): ReturnType<typeof actual.runLocalKnowledgeRetrieval> => {
      const result = await actual.runLocalKnowledgeRetrieval(...args);
      await connectorReadGate.afterRead?.(result, args[0].centralEmbeddingModel?.modelId);
      return result;
    },
    runGroundedAnswer: async (
      ...args: Parameters<typeof actual.runGroundedAnswer>
    ): ReturnType<typeof actual.runGroundedAnswer> => {
      const result = await actual.runGroundedAnswer(...args);
      if (dataOnlyDifferential.enabled) dataOnlyDifferential.packs.push(result.pack);
      return result;
    },
  };
});

// `expect.any` is typed `any`; pinning it to the field type keeps the full-object diagnostics
// literals below type-safe while tolerating real elapsed time on provider-backed paths.
const ANY_LATENCY_MS = expect.any(Number) as unknown as number;
const CHAT_MODEL = "example-chat-model";
const ENTAILMENT_MODEL = "hybrid-entailment-model";
const HYBRID_ANSWER_SENTINEL = "Hybrid answer from injected seam [1] [2].";

function entailmentGatewayConfig(): ReturnType<typeof parseGatewayConfig> {
  const capability: ModelCapability = {
    id: ENTAILMENT_MODEL,
    kind: "chat",
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsResponseFormat: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "test",
    preferredUseCases: ["Chat"],
    knownLimitations: [],
  };
  return parseGatewayConfig(
    {
      providers: [
        {
          modelId: ENTAILMENT_MODEL,
          baseUrl: "https://fixture.example.com/v1",
          apiKey: "fixture-key",
          capability,
        },
      ],
    },
    {},
  );
}

describe("hybrid scope hash compatibility", () => {
  it("keeps non-BMP connector identities on the UTF-16 hash contract", () => {
    expect(hashString32("😀")).toBe("cb31c4b8");
  });
});

// ─── Store + temp-dir lifecycle ───────────────────────────────────────────────

let store: UiStore;
let tmp: string;

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

beforeEach(() => {
  store = createInMemoryUiStore();
  tmp = mkdtempSync(join(tmpdir(), "keiko-grounded-hybrid-"));
});

afterEach(() => {
  dataOnlyDifferential.enabled = false;
  connectorReadGate.afterRead = undefined;
  toolGroupGate.afterRead = undefined;
  memoryDeliveryGate.pause = undefined;
  vi.useRealTimers();
  resetServerLogger();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

function tempRoot(name: string): string {
  const root = join(tmp, name);
  mkdirSync(root, { recursive: true });
  return root;
}

// ─── Request / route helpers ──────────────────────────────────────────────────

function fakeReq(body: string): RouteContext["req"] {
  return mockRequest({ body });
}

// mockResponse() is a genuine PassThrough: it is an EventEmitter (so `res.emit("close")` in the
// disconnect test works) with a real `writableEnded` getter (false until end), which is exactly what
// the disconnect guard `res.on("close", () => { if (!res.writableEnded) abort(); })` reads.
function fakeRes(): RouteContext["res"] {
  return mockResponse().res;
}

function routeCtx(body: string, res: RouteContext["res"] = fakeRes()): RouteContext {
  return {
    correlationId: undefined,
    req: fakeReq(body),
    res,
    params: {},
    url: new URL("http://localhost/api/chats/messages/grounded"),
  };
}

function seedGermanContinuity(chatId: string): string {
  let correctionId = "";
  for (let index = 0; index < 120; index += 1) {
    const content =
      index === 100
        ? "Verbindliche Korrektur: Das Budget beträgt jetzt 60000 EUR."
        : index === 118
          ? "Welche Quellen erklären den Qwen-Ablauf zur Rechnungsextraktion?"
          : "Wir prüfen die Dokumentation zur Rechnungsextraktion ohne neue Entscheidung. ".repeat(
              20,
            );
    const message = store.createMessage({
      chatId,
      role: index % 2 === 0 ? "user" : "assistant",
      content,
      timestamp: NOW + index * 10,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    if (index === 100) correctionId = message.id;
  }
  return correctionId;
}

// ─── Deps builder ─────────────────────────────────────────────────────────────
// No real model port — the hybrid.answer seam replaces the model call.
// uiDbPath points to the temp dir so openStoreForDeps can open the REAL on-disk KnowledgeStore.

function hybridDeps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  const env: Record<string, string> = {};
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env,
    redactor: buildRedactor(env, undefined),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    uiDbPath: join(tmp, "keiko-ui.db"),
    ...overrides,
  };
}

// These legacy pins deliberately exercise the existing source-only operator policy.
function sourceOnlyDeps(deps: UiHandlerDeps): UiHandlerDeps {
  const config: NonNullable<UiHandlerDeps["config"]> = deps.config ?? {
    providers: [],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
  };
  return {
    ...deps,
    config: {
      ...config,
      groundedAnswers: { ...config.groundedAnswers, ownAssessment: "disabled" },
    },
  };
}

// ─── Capsule seeding helpers ──────────────────────────────────────────────────
// Seeds a REAL capsule into the on-disk KnowledgeStore (same path openStoreForDeps opens),
// marks it ready, closes the store. Mirrors how grounded-qa.test.ts seeds capsules.

// Unique per-capsule ids derived from the (unique) display name so multiple seeds into the same
// on-disk store never collide on capsules.id (UNIQUE constraint).
function seedIds(displayName: string): { capsuleId: string; sourceId: string } {
  const base = displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return { capsuleId: `cap-${base}`, sourceId: `src-${base}` };
}

async function seedReadyCapsule(
  displayName: string,
  options: { readonly modelUsePolicy?: KnowledgePodModelUsePolicy } = {},
): Promise<{ capsuleId: KnowledgeCapsuleId; label: string }> {
  const knowledgeStore = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  const seeded = await seedCapsuleWithVectors(knowledgeStore, {
    displayName,
    ...seedIds(displayName),
    ...(options.modelUsePolicy !== undefined ? { modelUsePolicy: options.modelUsePolicy } : {}),
  });
  updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
  knowledgeStore.close();
  return { capsuleId: seeded.capsuleId, label: displayName };
}

// Seeds a ready capsule whose single source is tagged as an `html-manual-http` source (mirrors
// the single-connector manual fixture in local-knowledge-grounded-qa.rescue.test.ts). Returns the
// seeded chunk/document ids so the caller can build a RetrievalReference whose citation carries
// the anchor/section metadata `projectHtmlManualCitationMetadata` projects.
async function seedReadyManualCapsule(displayName: string): Promise<{
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: DocumentId;
  readonly chunkId: ChunkId;
  readonly label: string;
}> {
  const knowledgeStore = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  const { capsuleId, sourceId } = seedIds(displayName);
  const seeded = await seedCapsuleWithVectors(knowledgeStore, {
    displayName,
    capsuleId,
    sourceId,
    safeDisplayName: "device-handbook.html",
    unit: {
      kind: "html-block",
      headingPath: ["Troubleshooting", "Timeouts"],
      anchorId: "timeouts",
      characterStart: 0,
      characterEnd: 120,
    },
  });
  persistHtmlManualSourceMetadata(knowledgeStore, seeded.capsuleId, seeded.sourceId, {
    schemaVersion: "1",
    scope: {
      kind: "html-manual-http",
      origin: "https://manual.internal",
      pathPrefix: null,
    },
    limits: {
      maxPages: 20,
      maxDepth: 3,
      maxBytes: 2_000_000,
      maxLinkSample: 50,
      timeoutMs: 30_000,
      followRedirects: false,
    },
    sourceFingerprint: `fp-${capsuleId}`,
    proposedPodName: displayName,
  });
  updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
  knowledgeStore.close();
  const chunkId = seeded.chunkIds[0];
  if (chunkId === undefined) throw new Error(`seeded manual capsule ${capsuleId} has no chunk`);
  return {
    capsuleId: seeded.capsuleId,
    sourceId: seeded.sourceId,
    documentId: seeded.documentId,
    chunkId,
    label: displayName,
  };
}

function modelUsePolicyDenying(
  operation: keyof KnowledgePodModelUsePolicy["operations"],
): KnowledgePodModelUsePolicy {
  return {
    schemaVersion: KNOWLEDGE_POD_MODEL_USE_POLICY_SCHEMA_VERSION,
    mode: "custom",
    operations: {
      ...standardPodModelUsePolicy().operations,
      [operation]: "deny",
    },
  };
}

// Seeds a NOT-READY capsule (indexing state). scopeStateFailure detects it and skips retrieval.
async function seedIndexingCapsule(displayName: string): Promise<KnowledgeCapsuleId> {
  const knowledgeStore = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  const seeded = await seedCapsuleWithVectors(knowledgeStore, {
    displayName,
    ...seedIds(displayName),
    documentId: `doc-${displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
  });
  updateCapsuleState(knowledgeStore, seeded.capsuleId, "indexing");
  knowledgeStore.close();
  return seeded.capsuleId;
}

function recordFailedRun(capsuleId: KnowledgeCapsuleId, code: string): void {
  const knowledgeStore = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  knowledgeStore._internal.db
    .prepare(
      "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-failed', :c, '[]', 12, 13, 'failed', 1, 0, 1, 0, :code, 'Run ended.', NULL, 0)",
    )
    .run({ c: capsuleId, code });
  updateCapsuleState(knowledgeStore, capsuleId, "error");
  knowledgeStore.close();
}

// A pod that is processed again while every document keeps a complete index: it still answers.
async function seedReprocessedCapsule(displayName: string): Promise<KnowledgeCapsuleId> {
  const capsuleId = await seedIndexingCapsule(displayName);
  releasePodHolds.push(holdPodForIndexing(capsuleId, () => true));
  return capsuleId;
}

const releasePodHolds: (() => void)[] = [];
afterEach(() => {
  for (const release of releasePodHolds.splice(0)) release();
});

function auditKindsFor(capsuleId: KnowledgeCapsuleId): readonly string[] {
  const knowledgeStore = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  try {
    const rows = knowledgeStore._internal.db
      .prepare(
        "SELECT kind FROM capsule_audit_events WHERE capsule_id = :capsuleId ORDER BY occurred_at ASC, kind ASC",
      )
      .all({ capsuleId: String(capsuleId) }) as unknown as readonly {
      readonly kind: string;
    }[];
    return rows.map((row) => row.kind);
  } finally {
    knowledgeStore.close();
  }
}

interface AuditReferenceCounts {
  readonly kind: string;
  readonly referenceCount: number;
  readonly citationCount: number;
  readonly modelId?: string;
}

function auditReferenceCountsFor(capsuleId: KnowledgeCapsuleId): readonly AuditReferenceCounts[] {
  const knowledgeStore = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  try {
    const rows = knowledgeStore._internal.db
      .prepare(
        "SELECT kind, details_json FROM capsule_audit_events WHERE capsule_id = :capsuleId AND kind IN ('answer-context-assembled', 'model-context-sent') ORDER BY kind ASC",
      )
      .all({ capsuleId: String(capsuleId) }) as unknown as readonly {
      readonly kind: string;
      readonly details_json: string;
    }[];
    return rows.map((row) => {
      const details = JSON.parse(row.details_json) as {
        readonly referenceCount?: unknown;
        readonly citationCount?: unknown;
        readonly modelId?: unknown;
      };
      if (typeof details.referenceCount !== "number" || typeof details.citationCount !== "number") {
        throw new Error("expected metadata-only reference counts");
      }
      return {
        kind: row.kind,
        referenceCount: details.referenceCount,
        citationCount: details.citationCount,
        ...(typeof details.modelId === "string" ? { modelId: details.modelId } : {}),
      };
    });
  } finally {
    knowledgeStore.close();
  }
}

// ─── Chat builders ────────────────────────────────────────────────────────────

function makeHybridChat(
  folderScopes: readonly ChatConnectedScope[],
  connectorScopes: readonly ChatLocalKnowledgeScope[],
): string {
  const project = store.createProject(tmp, "hybrid-test");
  const chat = store.createChat(project.path, "Hybrid test", CHAT_MODEL);
  if (folderScopes.length > 0) {
    store.updateChat(chat.id, { connectedScopes: [...folderScopes] });
  }
  if (connectorScopes.length > 0) {
    store.updateChat(chat.id, { localKnowledgeScopes: [...connectorScopes] });
  }
  return chat.id;
}

// ─── Pack factory ─────────────────────────────────────────────────────────────
// Returns a minimal valid ConnectedContextPack with one citation for the FolderRetriever seam.

function folderPack(
  scopePath: string,
  score: number,
  stableId: string,
  workspaceRoot = "/repo",
): ConnectedContextPack {
  const content = `evidence for ${scopePath}`;
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId: `pack-${stableId}`,
    scope: {
      schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
      scopeId: `cs-${stableId}`,
      workspaceRoot,
      kind: "directory",
      relativePaths: ["src"],
      conversationId: "chat-1",
      connectedAtMs: NOW,
    },
    query: {
      kind: "natural-language",
      text: "How does it work?",
      caseSensitive: false,
      maxResults: 50,
      emittedAtMs: NOW,
    },
    budget: { ...DEFAULT_EXPLORATION_BUDGET },
    usage: {
      searchCalls: 1,
      filesRead: 1,
      excerptBytes: content.length,
      modelInputTokens: 5,
      modelOutputTokens: 2,
      elapsedMs: 7,
      rerankCalls: 0,
    },
    files: [
      {
        scopePath,
        role: "read-only",
        selectionReason: "ranked",
        excerpts: [
          {
            atom: {
              schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
              stableId,
              scopePath,
              lineRange: { startLine: 1, endLine: 5 },
              score,
              provenance: {
                kind: "lexical-search",
                tool: "repo.searchText",
                queryFingerprint: "fp",
              },
              redactionState: "redacted",
              emittedAtMs: NOW,
              ledgerRef: undefined,
            },
            content,
            contentBytes: new TextEncoder().encode(content).length,
          },
        ],
      },
    ],
    omitted: [],
    uncertainty: [],
    emittedAtMs: NOW,
    ledgerRef: undefined,
  };
}

// ─── Seam factories ───────────────────────────────────────────────────────────

// FolderRetriever: maps scope.relativePaths[0] → pack. Mirrors grounded-qa-multi-source.test.ts.
function folderRetrieverFor(packs: ReadonlyMap<string, ConnectedContextPack>): GroundedRetriever {
  return (input: OrchestratorInput): Promise<RetrievalOnlyOutput> => {
    const key = input.scope.relativePaths[0] ?? "";
    const pack = packs.get(key);
    if (pack === undefined) throw new Error(`No fixture pack for path: ${key}`);
    return Promise.resolve({ pack, elapsedMs: 11, plan: { state: "ready" } as never });
  };
}

// Builds a fully-typed RetrievalReference whose citation carries every field the hybrid excerpt
// reader binds (documentId, capsuleId, sourceId, chunkId). The synthetic documentId need not match
// a seeded document_texts row — readCitationExcerpt returns "" when absent, which is fine here.
function connectorReference(
  capsuleId: KnowledgeCapsuleId,
  n: number,
  safeDisplayName: string,
): RetrievalReference {
  const chunkId = `chunk-${String(n)}` as ChunkId;
  const sourceId = String(capsuleId).startsWith("cap-")
    ? (`src-${String(capsuleId).slice(4)}` as KnowledgeSourceId)
    : (`src-${String(n)}` as KnowledgeSourceId);
  return {
    chunkId,
    capsuleId,
    score: 0.85,
    citation: {
      documentId: `doc-${String(n)}` as DocumentId,
      capsuleId,
      sourceId,
      chunkId,
      safeDisplayName,
    },
  };
}

// ConnectorRetrieve: returns one reference per capsuleId. The scope carries a capsuleId for
// capsule-kind scopes; we use it to distinguish two connectors in the dual-connector case.
function singleConnectorRetrieve(capsuleId: KnowledgeCapsuleId): ConnectorRetrieve {
  return (_store, _scope): Promise<RetrievalResult> =>
    Promise.resolve({
      references: [connectorReference(capsuleId, 1, `doc-from-${String(capsuleId)}`)],
      noEvidence: false,
    });
}

// Builds a RetrievalReference that matches a seeded HTML-manual capsule's actual lineage
// (chunk/document/source ids), carrying the section/anchor metadata that
// projectHtmlManualCitationMetadata reads. Unlike connectorReference, the ids must line up with a
// real seeded row so resolveHtmlManualCitationTarget's lineage lookup succeeds.
function manualConnectorReference(
  seeded: Awaited<ReturnType<typeof seedReadyManualCapsule>>,
): RetrievalReference {
  return {
    chunkId: seeded.chunkId,
    capsuleId: seeded.capsuleId,
    score: 0.93,
    citation: {
      documentId: seeded.documentId,
      capsuleId: seeded.capsuleId,
      sourceId: seeded.sourceId,
      chunkId: seeded.chunkId,
      safeDisplayName: "device-handbook.html",
      sectionPath: ["Troubleshooting", "Timeouts"],
      anchorId: "timeouts",
    },
  };
}

// ConnectorRetrieve returning exactly the manual capsule's own reference.
function singleManualConnectorRetrieve(
  seeded: Awaited<ReturnType<typeof seedReadyManualCapsule>>,
): ConnectorRetrieve {
  return (_store, _scope): Promise<RetrievalResult> =>
    Promise.resolve({
      references: [manualConnectorReference(seeded)],
      noEvidence: false,
    });
}

// ConnectorRetrieve for two capsules: each capsuleId gets its own distinct reference so the
// knowledgeCitations list carries BOTH connector labels.
function dualConnectorRetrieve(
  capA: KnowledgeCapsuleId,
  _capB: KnowledgeCapsuleId,
): ConnectorRetrieve {
  return (_store, scope): Promise<RetrievalResult> => {
    const cid = scope.kind === "capsule" ? scope.capsuleId : capA;
    const n = cid === capA ? 10 : 20;
    return Promise.resolve({
      references: [connectorReference(cid, n, `doc-from-${String(cid)}`)],
      noEvidence: false,
    });
  };
}

// HybridAnswerer: returns a sentinel string; tracks invocation count for mutation detection.
function sentinelAnswerer(
  response = HYBRID_ANSWER_SENTINEL,
  seen: { count: number } = { count: 0 },
) {
  return (_system: string, _user: string): Promise<string> => {
    seen.count += 1;
    return Promise.resolve(response);
  };
}

// HybridAnswerer that throws — proves a branch does NOT reach the hybrid answerer.
function throwingHybridAnswerer() {
  return (_system: string, _user: string): Promise<string> =>
    Promise.reject(new Error("hybrid.answer must NOT be called on this path"));
}

function rerankerGatewayConfig(): NonNullable<UiHandlerDeps["config"]> {
  return {
    providers: [],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    reranker: {
      modelId: "qwen3-reranker",
      baseUrl: "https://litellm.local/v1",
      apiKey: "reranker-test-key",
      timeoutMs: 30_000,
    },
  };
}

function successfulRerank(indices: readonly number[]): RerankOutcome {
  return {
    ok: true,
    value: {
      modelId: "qwen3-reranker",
      results: indices.map((index, offset) => ({
        index,
        relevanceScore: 1 - offset / 10,
      })),
    },
  };
}

// ─── Type narrowing helpers ───────────────────────────────────────────────────

function asHybrid(answer: GroundedAnswer): HybridGroundedAnswer {
  expect(answer.groundingKind, "expected hybrid answer").toBe("hybrid");
  return answer as HybridGroundedAnswer;
}

function asLocalKnowledge(answer: GroundedAnswer): LocalKnowledgeGroundedAnswer {
  expect(answer.groundingKind, "expected local-knowledge answer").toBe("local-knowledge");
  return answer as LocalKnowledgeGroundedAnswer;
}

// ─── Window fit: a folder path the prompt left out supports nothing ───────────

describe("hybrid grounded ask — folder evidence the window fit left out", () => {
  function expectSentHybridManifest(
    answer: HybridGroundedAnswer,
    evidenceStore: EvidenceStore,
    sentPacks: readonly ConnectedContextPack[],
    retrieved: ConnectedContextPack,
  ): void {
    const manifest = JSON.parse(
      evidenceStore.get(answer.evidenceRunId ?? "") ?? "{}",
    ) as EvidenceManifest;
    const files = sentPacks.flatMap((pack) => pack.files);
    expect(manifest.connectedContext?.modelRequest.sentToModel).toBe(true);
    expect(manifest.connectedContext?.files.map((file) => file.scopePath)).toEqual(
      files.map((file) => file.scopePath),
    );
    expect(
      manifest.connectedContext?.files
        .flatMap((file) => file.excerpts)
        .map((excerpt) => [excerpt.lineRange, excerpt.contentSha256]),
    ).toEqual(
      files
        .flatMap((file) => file.excerpts)
        .map((excerpt) => [
          excerpt.atom.lineRange,
          createHash("sha256").update(excerpt.content).digest("hex"),
        ]),
    );
    expect(manifest.connectedContext?.budget.usage.filesRead).toBe(retrieved.usage.filesRead);
    expect(manifest.connectedContext?.budget.usage.excerptBytes).toBe(retrieved.usage.excerptBytes);
    expect(retrieved.files).toHaveLength(2);
    expect(manifest.context?.totalCandidates).toBe(2);
  }

  function compoundHintPack(): ConnectedContextPack {
    const background = folderPack("src/background.ts", 0.9, "hint-background");
    const subject = folderPack("src/subject.ts", 0.8, "hint-subject");
    const files = [...background.files, ...subject.files].map((file) => ({
      ...file,
      excerpts: file.excerpts.map((excerpt) => {
        const content =
          file.scopePath === "src/subject.ts"
            ? "Unit-G42 allows 17 containers.\nRecords are retained.\nReview the shipment.\nRecord the event.\nComplete the check."
            : "The general procedure records a shipment.\nCheck the event.\nReview the log.\nRetain the record.\nComplete the workflow.";
        return { ...excerpt, content, contentBytes: Buffer.byteLength(content) };
      }),
    }));
    return {
      ...background,
      query: { ...background.query, text: "Explain the policy for Unit-G42." },
      files,
      usage: {
        ...background.usage,
        filesRead: files.length,
        excerptBytes: files
          .flatMap((file) => file.excerpts)
          .reduce((sum, excerpt) => sum + excerpt.contentBytes, 0),
      },
      diagnostics: {
        rankedCandidates: [],
        selection: {
          selectionConfidence: "high",
          keepOneFallbackApplied: false,
          floorReferenceKind: "ordinary-p75",
          relativeFloorPermille: 100,
          strongestOrdinaryScorePermille: 900,
          absoluteFloorPermille: 100,
          rerankerDisposition: "unconfigured",
          reranked: false,
          rerankFailedCalls: 0,
        },
      },
    };
  }

  it.each([false, true])(
    "projects actual fitted hybrid compound-hint confidence to returned and persisted evidence (tight=%s)",
    async (tight) => {
      const ctx = await hybridReviewContext();
      const pack = compoundHintPack();
      const evidenceStore = createInMemoryEvidenceStore();
      expect(validateConnectedContextPack(pack).ok).toBe(true);
      let sentPacks: readonly ConnectedContextPack[] = [];
      let prompt = "";
      let fullTokens = 0;
      const ask = (deps: UiHandlerDeps): ReturnType<typeof runHybridGroundedAsk> =>
        runHybridGroundedAsk({
          ...ctx,
          deps: { ...deps, evidenceStore },
          content: pack.query.text,
          folderRetriever: folderRetrieverFor(new Map([["", pack]])),
          answer: (system, user) => {
            prompt = user;
            fullTokens = countGatewayPromptTokens({
              messages: [
                { role: "system", content: system },
                { role: "user", content: user },
              ],
            });
            return Promise.resolve("The supplied source is available [1].");
          },
          entailmentStageFactory: () => ({
            evaluate: () => Promise.resolve([]),
            evaluateNumeric: () => Promise.resolve([]),
            evaluateHybrid: (
              _answer: string,
              packs: readonly ConnectedContextPack[],
            ): Promise<readonly UncertaintyMarker[]> => {
              sentPacks = packs;
              return Promise.resolve([]);
            },
          }),
        });
      expect((await ask(ctx.deps)).status).toBe(200);
      expect(sentPacks.flatMap((entry) => entry.files).map((file) => file.scopePath)).toEqual([
        "src/background.ts",
        "src/subject.ts",
      ]);
      expect(prompt).toContain("Unit-G42 allows 17 containers.");
      const profile = deriveContextProfile({
        maxInputTokens: fullTokens - (tight ? 1 : 0) + 512 + 64,
        reservedOutputTokens: 512,
        safetyMarginTokens: 64,
      });
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const result = await ask(
        tight ? hybridDeps({ contextProfileForModel: () => profile }) : ctx.deps,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(prompt.includes("Unit-G42 allows 17 containers.")).toBe(!tight);
      expect(sentPacks.flatMap((entry) => entry.files).map((file) => file.scopePath)).toEqual(
        tight ? ["src/background.ts"] : ["src/background.ts", "src/subject.ts"],
      );
      const confidence = tight ? "low" : "high";
      const answer = asHybrid(result.body as GroundedAnswer);
      expectSentHybridManifest(answer, evidenceStore, sentPacks, pack);
      expect(sentPacks[0]).toMatchObject({
        diagnostics: { selection: { selectionConfidence: confidence } },
      });
      expect(answer.contextPack.folder.selectionConfidence).toBe(confidence);
      expect(answer.contextPack.folder.usage.filesRead).toBe(pack.usage.filesRead);
      const selections = sink.events.filter((event) => event.op === "chat.context.selected");
      expect(selections).toHaveLength(1);
      expect(selections[0]?.extra).toMatchObject({ sourceSelectionConfidence: confidence });
      expect(sink.lines().join("\n")).not.toContain("Unit-G42");
      expect(store.findMessageById(answer.assistantMessageId)?.groundedAnswer).toEqual(answer);
      expect(pack).toMatchObject({ diagnostics: { selection: { selectionConfidence: "high" } } });
    },
  );

  function boundaryAsk(
    capsuleId: KnowledgeCapsuleId,
    pack: ConnectedContextPack,
    deps: UiHandlerDeps,
    memory: boolean,
    answer: NonNullable<HybridSeam["answer"]>,
  ): ReturnType<typeof runHybridGroundedAsk> {
    const chatId = makeHybridChat(
      [
        {
          kind: "files",
          relativePaths: ["src/only.ts"],
          connectedAtMs: NOW,
          root: tempRoot("zero-window"),
        },
      ],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );
    const chat = store.findChatById(chatId);
    if (chat === undefined) throw new TypeError("Missing chat");
    return runHybridGroundedAsk({
      chat,
      content: "What can you establish?",
      modelId: CHAT_MODEL,
      contextProfile: undefined,
      deps,
      signal: new AbortController().signal,
      answerOnlyContextAvailable: memory,
      folderRetriever: folderRetrieverFor(new Map([["src/only.ts", pack]])),
      connectorRetrieve: () => Promise.resolve({ references: [], noEvidence: true }),
      answer,
    });
  }

  it.each([false, true])(
    "refuses a window that cannot fit any hybrid reference before invocation (memory=%s)",
    async (memory) => {
      const { capsuleId } = await seedReadyCapsule("Empty Window Docs");
      const pack = folderPack("src/only.ts", 0.9, "only-window");
      let emptyTokens = 0;
      const probe = await boundaryAsk(
        capsuleId,
        { ...pack, files: [] },
        hybridDeps(),
        true,
        (system, user) => {
          emptyTokens = countGatewayPromptTokens({
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          });
          return Promise.resolve("Personal preference.");
        },
      );
      expect(probe.status).toBe(200);
      expect(emptyTokens).toBeGreaterThan(0);
      const profile = deriveContextProfile({
        maxInputTokens: emptyTokens + 512 + 64,
        reservedOutputTokens: 512,
        safetyMarginTokens: 64,
      });
      const call = vi.fn(sentinelAnswerer("Personal preference."));
      const result = await boundaryAsk(
        capsuleId,
        pack,
        hybridDeps({ contextProfileForModel: () => profile }),
        memory,
        call,
      );
      expect(result.status).toBe(502);
      expect(result.body).toMatchObject({ error: { code: "GATEWAY_CONTEXT_OVERFLOW" } });
      expect(call).not.toHaveBeenCalled();
    },
  );

  it.each([1, 5])(
    "authenticates only a sent partial folder range (cited line %s)",
    async (line) => {
      const { capsuleId } = await seedReadyCapsule("Partial Folder Docs");
      const original = folderPack("src/partial.ts", 0.9, "partial-window");
      const content = "first line\nsecond line\nthird line\nfourth line\nfifth line";
      const pack = {
        ...original,
        usage: { ...original.usage, excerptBytes: Buffer.byteLength(content) },
        files: original.files.map((file) => ({
          ...file,
          excerpts: file.excerpts.map((excerpt) => ({
            ...excerpt,
            content,
            contentBytes: Buffer.byteLength(content),
          })),
        })),
      };
      const sent = withPromptExcerptByteLimit(pack, 11);
      expect(sent.files[0]?.excerpts[0]?.atom.lineRange).toEqual({ startLine: 1, endLine: 1 });
      const chatId = makeHybridChat(
        [
          {
            kind: "files",
            relativePaths: ["src/partial.ts"],
            connectedAtMs: NOW,
            root: tempRoot("partial-window"),
          },
        ],
        [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
      );
      const result = await handleGroundedAsk(
        routeCtx(JSON.stringify({ chatId, content: "Explain the implementation" })),
        hybridDeps(),
        undefined,
        undefined,
        {
          folderRetriever: folderRetrieverFor(new Map([["src/partial.ts", sent]])),
          connectorRetrieve: singleConnectorRetrieve(capsuleId),
          answer: (_system, user) => {
            expect(user).toContain("first line");
            expect(user).not.toContain("fifth line");
            return Promise.resolve(`Implementation [src/partial.ts:${String(line)}].`);
          },
        },
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const answer = asHybrid(result.body as GroundedAnswer);
      expect(answer.uncertainty.some((marker) => marker.kind === "unsupported-citation")).toBe(
        line === 5,
      );
      expect(answer.contextPack.folder.filesInPrompt).toBe(1);
    },
  );

  // PR #3678 review: path citations and their judgment used every retrieved folder excerpt, so a
  // `[path:line]` could cite an excerpt the fitted prompt never carried and raise no warning.
  it("reports a path citation to a folder excerpt the fitted prompt did not carry", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Window Folder Docs");
    // A fresh chat per ask, so the second prompt carries no history of the first.
    const newChat = (): string =>
      makeHybridChat(
        ["alpha", "beta"].map((name) => ({
          kind: "directory" as const,
          relativePaths: [`src/${name}.ts`],
          connectedAtMs: NOW,
          root: tempRoot(`${name}-window-repo`),
        })),
        [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
      );
    const packMap = new Map([
      ["src/alpha.ts", folderPack("src/alpha.ts", 0.9, "alpha-window")],
      ["src/beta.ts", folderPack("src/beta.ts", 0.8, "beta-window")],
    ]);
    const ask = (
      deps: UiHandlerDeps,
      answer: (user: string) => string,
    ): ReturnType<typeof handleGroundedAsk> =>
      handleGroundedAsk(
        routeCtx(JSON.stringify({ chatId: newChat(), content: "What do alpha and beta do?" })),
        deps,
        undefined,
        undefined,
        {
          folderRetriever: folderRetrieverFor(packMap),
          connectorRetrieve: singleConnectorRetrieve(capId),
          answer: (system: string, user: string): Promise<string> =>
            Promise.resolve(answer(`${system}\u0000${user}`)),
        },
      );
    let fullTokens = 0;
    await ask(hybridDeps(), (prompt) => {
      const [system = "", user = ""] = prompt.split("\u0000");
      fullTokens = countGatewayPromptTokens({
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      });
      return "Nothing.";
    });
    const window = deriveContextProfile({
      maxInputTokens: fullTokens - 1 + 512 + 64,
      reservedOutputTokens: 512,
      safetyMarginTokens: 64,
    });

    const result = await ask(hybridDeps({ contextProfileForModel: () => window }), (prompt) => {
      const omitted = ["src/alpha.ts", "src/beta.ts"].find((path) => !prompt.includes(path));
      return `The service does this [${omitted ?? "src/none.ts"}:1-5].`;
    });

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.content).not.toContain("src/none.ts");
    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("unsupported-citation");
  });
});

// ─── Case 1: Mixed — 1 folder + 1 connector ──────────────────────────────────

describe("hybrid grounded ask — equal folder passages", () => {
  const PATHS = Array.from({ length: 8 }, (_, index) => `part-${String(index)}.ts`);

  // The production ids are a hash over the chat, so each chat brings them in another order.
  function equalPassagesPack(chat: string, prefix: string, better = 0): ConnectedContextPack {
    const files = PATHS.flatMap((path, index) => {
      const id = createHash("sha256").update(`${chat}|${prefix}|${path}`).digest("hex");
      return folderPack(`src/${prefix}/${path}`, index < better ? 0.9 : 0.5, id).files;
    });
    const pack = folderPack("src/unused.ts", 0.5, `${prefix}-${chat}`);
    const excerptBytes = files
      .flatMap((file) => file.excerpts)
      .reduce((total, excerpt) => total + excerpt.contentBytes, 0);
    return { ...pack, files, usage: { ...pack.usage, filesRead: files.length, excerptBytes } };
  }

  async function citedPaths(
    chatName: string,
    folders: readonly string[],
    betterInFirst = 0,
  ): Promise<string[]> {
    const { capsuleId } = await seedReadyCapsule(`Equal Passages ${chatName}`);
    const scopes = folders.map((name): ChatConnectedScope => ({
      kind: "directory",
      root: tempRoot(`${name}-${chatName}`),
      relativePaths: [name],
      connectedAtMs: NOW,
    }));
    const chat = store.findChatById(
      makeHybridChat(scopes, [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]),
    );
    if (chat === undefined) throw new TypeError("expected chat");
    let prompt = "";
    const result = await runHybridGroundedAsk({
      chat,
      content: "How does it work?",
      modelId: CHAT_MODEL,
      contextProfile: undefined,
      deps: hybridDeps({
        config: {
          ...rerankerGatewayConfig(),
          reranker: undefined,
          grounding: { ...DEFAULT_GROUNDING_LIMITS, hybridMaxCandidates: 5 },
        },
        configPresent: true,
      }),
      signal: new AbortController().signal,
      folderRetriever: folderRetrieverFor(
        new Map(
          folders.map((name, index) => [
            name,
            equalPassagesPack(chatName, name, index === 0 ? betterInFirst : 0),
          ]),
        ),
      ),
      connectorRetrieve: singleConnectorRetrieve(capsuleId),
      answer: (_system, user) => {
        prompt = user;
        return Promise.resolve("ok");
      },
    });
    expect(result.status).toBe(200);
    return [...prompt.matchAll(/evidence for (\S+)/gu)].map((match) => match[1] ?? "");
  }

  it("sends the first places of the folder in every chat", async () => {
    for (const chatName of ["one", "two", "three", "four"]) {
      expect(await citedPaths(chatName, ["alpha"])).toEqual(
        PATHS.slice(0, 4).map((path) => `src/alpha/${path}`),
      );
    }
  });

  it("lets folders take turns among equal passages when one folder also has better ones", async () => {
    expect(await citedPaths("one", ["zeta", "alpha"], 2)).toEqual([
      "src/zeta/part-0.ts",
      "src/zeta/part-1.ts",
      "src/zeta/part-2.ts",
      "src/alpha/part-0.ts",
    ]);
  });

  it("lets two folders take turns in every chat", async () => {
    for (const chatName of ["one", "two", "three", "four"]) {
      expect(await citedPaths(chatName, ["zeta", "alpha"])).toEqual([
        "src/zeta/part-0.ts",
        "src/alpha/part-0.ts",
        "src/zeta/part-1.ts",
        "src/alpha/part-1.ts",
      ]);
    }
  });
});

describe("hybrid grounded ask — 1 folder + 1 connector", () => {
  it("forwards validated assistant continuity hints to hybrid folder retrieval", async () => {
    const { capsuleId } = await seedReadyCapsule("Continuity Docs");
    const folder: ChatConnectedScope = {
      kind: "directory",
      root: tempRoot("continuity"),
      relativePaths: ["src/read.ts"],
      connectedAtMs: NOW,
    };
    const chat = store.findChatById(
      makeHybridChat([folder], [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]),
    );
    if (chat === undefined) throw new TypeError("expected chat");
    const continuity = {
      assistantReferents: [{ path: "src/read.ts", line: 4, origin: "assistant" as const }],
      previousRetrievalIntent: "targeted-code-search" as const,
      continuityReferentSource: "assistant-paths" as const,
    };
    const folderRetriever = vi.fn(
      folderRetrieverFor(new Map([["src/read.ts", folderPack("src/read.ts", 0.5, "read")]])),
    );
    const result = await runHybridGroundedAsk({
      chat,
      content: "What about now?",
      modelId: CHAT_MODEL,
      contextProfile: undefined,
      deps: hybridDeps(),
      signal: new AbortController().signal,
      folderRetriever,
      connectorRetrieve: singleConnectorRetrieve(capsuleId),
      answer: () => Promise.resolve("ok"),
      ...continuity,
    });
    expect(result.status).toBe(200);
    expect(folderRetriever).toHaveBeenCalledTimes(1);
    expect(folderRetriever.mock.calls[0]?.[0]).toMatchObject(continuity);
  });

  it.each([
    ["please paste validation.ts", "clarification", false],
    ["Missing evidence: [src/unread.ts]", "insufficiency", false],
    ["No evidence found in the connected scope.", "refusal", false],
    ["The service uses OAuth2. Which version do you mean?", "answer", true],
  ] as const)("projects conservative hybrid kind %s", async (content, kind, warns) => {
    const { capsuleId } = await seedReadyCapsule("Kinds Docs");
    const folder: ChatConnectedScope = {
      kind: "directory",
      root: tempRoot("kinds"),
      relativePaths: ["src/read.ts"],
      connectedAtMs: NOW,
    };
    const chat = store.findChatById(
      makeHybridChat([folder], [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]),
    );
    if (chat === undefined) throw new TypeError("expected chat");
    const result = await runHybridGroundedAsk({
      chat,
      content: "Explain the service",
      modelId: CHAT_MODEL,
      contextProfile: undefined,
      deps: hybridDeps(),
      signal: new AbortController().signal,
      insufficiencyScopeIndex: new Map([["src/unread.ts", "unread-in-scope"]]),
      folderRetriever: folderRetrieverFor(
        new Map([["src/read.ts", folderPack("src/read.ts", 0.5, "read")]]),
      ),
      connectorRetrieve: singleConnectorRetrieve(capsuleId),
      answer: () => Promise.resolve(content),
    });
    expect(result.status).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.answerKind).toBe(kind);
    expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(warns);
    expect(answer.uncertainty.some((marker) => marker.kind === "unsupported-citation")).toBe(false);
    if (kind === "insufficiency")
      expect(answer.insufficiencyDeclarations).toEqual([
        { scopePath: "src/unread.ts", state: "unread-in-scope" },
      ]);
  });

  it("removes unverified hybrid declaration text before wire and stored history", async () => {
    const { capsuleId } = await seedReadyCapsule("Unknown Declarations Docs");
    const folder: ChatConnectedScope = {
      kind: "directory",
      root: tempRoot("unknown"),
      relativePaths: ["src/read.ts"],
      connectedAtMs: NOW,
    };
    const chat = store.findChatById(
      makeHybridChat([folder], [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]),
    );
    if (chat === undefined) throw new TypeError("expected chat");
    const result = await runHybridGroundedAsk({
      chat,
      content: "Explain the service",
      modelId: CHAT_MODEL,
      contextProfile: undefined,
      deps: hybridDeps(),
      signal: new AbortController().signal,
      folderRetriever: folderRetrieverFor(
        new Map([["src/read.ts", folderPack("src/read.ts", 0.5, "read")]]),
      ),
      connectorRetrieve: singleConnectorRetrieve(capsuleId),
      answer: () =>
        Promise.resolve({
          content:
            "I need the missing file to answer this question.\nMissing evidence: [private/outside.ts]",
          usage: { promptTokens: 0, completionTokens: 0 },
          insufficiencyDeclarations: [
            { scopePath: "private/outside.ts", state: "unread-in-scope" },
          ],
        }),
    });
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.content).not.toContain("private/outside.ts");
    expect(answer.insufficiencyDeclarations).toBeUndefined();
    expect(
      store.listMessages(chat.id).find((message) => message.role === "assistant")?.content,
    ).not.toContain("private/outside.ts");
  });
  it.each([false, true])(
    "persists and replays the exact hybrid compaction flag: %s",
    async (compacted) => {
      const { capsuleId } = await seedReadyCapsule("Compacted History Docs");
      const chatId = makeHybridChat(
        [
          {
            kind: "directory",
            relativePaths: ["src/alpha.ts"],
            root: tempRoot("compaction-repo"),
            connectedAtMs: NOW,
          },
        ],
        [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
      );
      if (compacted) seedGermanContinuity(chatId);
      const profile = deriveContextProfile({
        maxInputTokens: 32_000,
        reservedOutputTokens: 8_000,
        safetyMarginTokens: 4_000,
      });
      const owner = hybridDeps({
        contextProfile: profile,
        evidenceStore: createInMemoryEvidenceStore(),
      });
      const pack = attachContextBudgetDiagnostics(
        folderPack("src/alpha.ts", 0.9, "compacted-alpha"),
        profile,
      );
      const answerer = vi.fn(sentinelAnswerer());
      const seam: HybridSeam = {
        folderRetriever: folderRetrieverFor(new Map([["src/alpha.ts", pack]])),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: answerer,
      };
      const request = JSON.stringify({
        chatId,
        content: "Explain alpha.",
        clientTurnId: "compacted-hybrid-replay",
      });
      const first = await handleGroundedAsk(routeCtx(request), owner, undefined, undefined, seam);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const answer = asHybrid(first.body as GroundedAnswer);
      expect(answer).not.toHaveProperty("memory");
      expect(answer.contextPack.folder.contextSummary?.compactionActive).toBe(compacted);
      expect(store.findMessageById(answer.assistantMessageId)?.groundedAnswer).toEqual(answer);
      const replay = await handleGroundedAsk(routeCtx(request), owner, undefined, undefined, seam);
      expect(replay).toEqual(first);
      expect(answerer).toHaveBeenCalledTimes(1);
    },
  );

  it("joins a hybrid root refusal to its request with the actual filesystem cause", async () => {
    const { capsuleId } = await seedReadyCapsule("Root Failure Docs");
    const scope: ChatConnectedScope = {
      root: tempRoot("hybrid-root"),
      kind: "directory",
      relativePaths: ["src/alpha.ts"],
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([scope], [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const correlationId = "hybrid-root-failure";
    const failure = new WorkspaceNotFoundError("root disappeared", "/private/customer/root");
    failure.cause = Object.assign(new Error("filesystem-private-canary"), { code: "ELOOP" });
    try {
      const result = await handleGroundedAsk(
        { ...routeCtx(JSON.stringify({ chatId, content: "Explain alpha" })), correlationId },
        hybridDeps(),
        undefined,
        undefined,
        {
          folderRetriever: () => Promise.reject(failure),
          connectorRetrieve: singleConnectorRetrieve(capsuleId),
          answer: sentinelAnswerer("Answer from the surviving source [1].", { count: 0 }),
        },
      );
      expect(result).toMatchObject({
        status: 400,
        body: { error: { message: "Connected scope root is not accessible." } },
      });
      const failures = sink.events.filter((event) => event.op === "workspace.root.denied");
      expect(failures).toHaveLength(1);
      const line = formatActivityLogProofLine(failures[0] ?? {});
      expect(expectActivityLogProof("workspace.root.denied.line", line)).toMatchObject({
        correlationId,
        failureKind: "ELOOP",
        errorKind: "unavailable",
        causeChain: ["Error"],
      });
      expect(JSON.stringify([result.body, line])).not.toContain("filesystem-private-canary");
      expect(JSON.stringify([result.body, line])).not.toContain("/private/customer/root");
    } finally {
      resetServerLogger();
    }
  });

  it("projects semantic folder provenance into the actual hybrid answer prompt", async () => {
    const { capsuleId } = await seedReadyCapsule("Context docs");
    const scope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/context.ts"],
      connectedAtMs: NOW,
      root: tempRoot("semantic-context"),
    };
    const chatId = makeHybridChat([scope], [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]);
    const pack = folderPack("src/context.ts", 0.9, "context-atom");
    const semanticPack = {
      ...pack,
      files: pack.files.map((file) => ({
        ...file,
        excerpts: file.excerpts.map((excerpt) => ({
          ...excerpt,
          atom: {
            ...excerpt.atom,
            provenance: {
              ...excerpt.atom.provenance,
              kind: "model-rerank" as const,
              tool: "repo.semanticSearch:context",
            },
          },
        })),
      })),
    };
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Describe the context." })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(new Map([["src/context.ts", semanticPack]])),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: (_system, user) => {
          expect(user).toContain(
            "Related semantic context (not verified as an exact literal match)",
          );
          expect(user).toContain("repo.semanticSearch:context");
          return Promise.resolve("Retrieved context [1].");
        },
      },
    );
    expect(result.status).toBe(200);
  });

  it("keeps selected alias attribution while hybrid folder access uses the canonical root", async () => {
    const { capsuleId } = await seedReadyCapsule("Alias documents");
    const canonicalRoot = tempRoot("canonical-folder");
    const selectedRoot = join(tmp, "selected-folder");
    symlinkSync(canonicalRoot, selectedRoot, "dir");
    const scope: ChatConnectedScope = {
      root: selectedRoot,
      kind: "directory",
      relativePaths: ["src/alpha.ts"],
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([scope], [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]);
    const chat = store.findChatById(chatId);
    if (chat === undefined) throw new TypeError("Missing hybrid alias fixture chat");
    const observed: string[] = [];
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Explain alpha" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: (input) => {
          observed.push(input.scope.workspaceRoot);
          return folderRetrieverFor(
            new Map([["src/alpha.ts", folderPack("src/alpha.ts", 1, "alias")]]),
          )(input);
        },
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer(HYBRID_ANSWER_SENTINEL, { count: 0 }),
      },
    );
    expect(result.status).toBe(200);
    expect(observed).toEqual([realpathSync(canonicalRoot)]);
    expect(store.findChatById(chatId)?.connectedScopes).toEqual([scope]);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations).not.toHaveLength(0);
    expect(answer.citations.map((citation) => citation.sourceScopeFingerprint)).toEqual(
      answer.citations.map(() =>
        groundedSourceScopeFingerprint(buildSelectedScopeFrom(chat, scope, "selected-alias")),
      ),
    );
  });

  it("returns groundingKind 'hybrid' with source-tagged citations, correct contextPack counts, and the answerer's content", async () => {
    // Arrange
    const { capsuleId: capId, label: connectorLabel } = await seedReadyCapsule("Alpha Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/alpha.ts"],
      connectedAtMs: NOW,
      root: tempRoot("alpha-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);

    const packMap = new Map([["src/alpha.ts", folderPack("src/alpha.ts", 0.7, "alpha-atom")]]);
    const answererSeen = { count: 0 };
    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(packMap),
      connectorRetrieve: singleConnectorRetrieve(capId),
      answer: sentinelAnswerer(HYBRID_ANSWER_SENTINEL, answererSeen),
    };
    const evidenceRunIds: string[] = [];
    const folderFingerprints: (string | undefined)[] = [];

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What is alpha?" })),
      hybridDeps({
        evidenceStore: {
          put: (runId: string, json: string): string => {
            evidenceRunIds.push(runId);
            collectManifestFingerprint(json, folderFingerprints);
            return runId;
          },
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
      }),
      undefined,
      undefined,
      hybrid,
    );

    // Assert
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);

    // groundingKind must be exactly "hybrid"
    // mutation: changing to "connected-context" fails groundingKind assertion
    expect(answer.groundingKind).toBe("hybrid");

    // content equals the injected answerer's string
    // mutation: dropping redactString in assembleHybridAnswer → content mismatch
    expect(answer.content).toBe(HYBRID_ANSWER_SENTINEL);

    // Folder citations: non-empty; EVERY citation carries the folder's source label AND a marker.
    // mutation: removing `.source` tag from selectedFolderCitations → forEach fails
    // mutation: removing marker from selectedFolderCitations → marker check fails
    expect(answer.citations.length).toBeGreaterThan(0);
    for (const citation of answer.citations) {
      expect(citation.source).toBe("alpha-repo");
      expect(citation.sourceScopeFingerprint).toMatch(/^[0-9a-f]{64}$/u);
      expect(typeof citation.marker).toBe("number");
      expect(Number(citation.marker) >= 1).toBe(true);
    }

    // Connector citations: non-empty; EVERY citation carries the connector's source label.
    // mutation: removing `.source` tag from selectedConnectorCitations → forEach fails
    expect(answer.knowledgeCitations.length).toBeGreaterThan(0);
    for (const kc of answer.knowledgeCitations) {
      expect(kc.source?.startsWith(`${connectorLabel} / `)).toBe(true);
    }

    // Global [n] marker sequence: all markers across both citation arrays are distinct positive
    // integers. Folder and connector markers come from the SAME sequence (no resets per kind).
    // mutation: using per-kind index resets → markers clash between kinds
    const folderMarkers = answer.citations.map((c) => Number(c.marker));
    const connectorMarkers = answer.knowledgeCitations.map((kc) =>
      parseInt(kc.marker.replace(/^\[(\d+)\]$/, "$1"), 10),
    );
    const allMarkers = [...folderMarkers, ...connectorMarkers];
    expect(new Set(allMarkers).size).toBe(allMarkers.length);

    // contextPack: kind === "hybrid" with correct folderSourceCount and connectorSourceCount
    // mutation: swapping the two counts → at least one count assertion fails
    expect(answer.contextPack.kind).toBe("hybrid");
    expect(answer.contextPack.folderSourceCount).toBe(1);
    expect(answer.contextPack.connectorSourceCount).toBe(1);
    // PR #3678 review: the hybrid prompt's candidate share reaches the meter.
    const { promptContext } = result.body as GroundedAnswer;
    expect(promptContext?.sourceTokens).toBeGreaterThan(0);
    expect(promptContext?.sentReferenceCount).toBe(
      answer.citations.length + answer.knowledgeCitations.length,
    );
    expect(folderFingerprints).toEqual([answer.citations[0]?.sourceScopeFingerprint]);
    expect(answer.evidenceRunId).toBe(evidenceRunIds[0]);
    expect(answer.evidenceRunIds).toEqual(evidenceRunIds);

    // referencesUsed ≤ referenceBudget (hybridMaxCandidates) — invariant from ADR-0036
    // mutation: using pre-RRF sum instead of selected count → violates invariant when budget shrinks
    expect(answer.contextPack.knowledge.referencesUsed).toBeLessThanOrEqual(
      answer.contextPack.knowledge.referenceBudget,
    );
    // Byte-diff pin (issue #2567 D5): toEqual, NOT toMatchObject — an ADDED diagnostics field is a
    // wire change on the grounded-answer contract and must fail here rather than pass silently.
    expect(answer.contextPack.reranker).toEqual({
      status: "disabled",
      mode: "none",
      candidateCount: 2,
      documentCount: 0,
      keptCount: 2,
      failureKind: "not-configured",
      latencyMs: 0,
    });
    expect(answer.contextPack.knowledge.reranker?.status).toBe("disabled");
    // Regression for Epic #1820 / #1922: a not-configured reranker is the default, fully-supported
    // install state on the hybrid path too — it must not degrade the connector's activity row (this
    // mirrors the single-scope assertion in local-knowledge-grounded-qa.rescue.test.ts).
    assertHealthyHybridRetrieval(answer);

    // Messages persisted in the UiStore
    const messages = store.listMessages(chatId);
    expect(messages.map((m) => m.id)).toContain(answer.userMessageId);
    expect(messages.map((m) => m.id)).toContain(answer.assistantMessageId);

    // Answerer invoked exactly once
    expect(answererSeen.count).toBe(1);
    expect([...auditKindsFor(capId)].sort()).toEqual([
      "answer-context-assembled",
      "model-context-sent",
      "retrieval-performed",
    ]);
  });

  it("does not project selected evidence that the assistant did not cite", async () => {
    const { capsuleId } = await seedReadyCapsule("Uncited Docs");
    const evidenceJson: string[] = [];
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/uncited.ts"],
      connectedAtMs: NOW,
      root: tempRoot("uncited-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What evidence is relevant?" })),
      hybridDeps({
        evidenceStore: {
          put: (_runId, json): string => {
            evidenceJson.push(json);
            return "evidence.json";
          },
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
      }),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(
          new Map([["src/uncited.ts", folderPack("src/uncited.ts", 0.7, "uncited-atom")]]),
        ),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer("Answer without citation markers."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations).toEqual([]);
    expect(answer.knowledgeCitations).toEqual([]);
    expect(answer.contextPack.folder.citationCount).toBe(0);
    expect(answer.contextPack.knowledge.citationCount).toBe(0);
    expect(answer.retrievalActivity?.summary.citationCount).toBe(0);
    expect(answer.uncertainty).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "uncited-answer",
          claim: expect.stringContaining("without a supported inline citation") as unknown,
        }),
      ]),
    );
    expect(auditReferenceCountsFor(capsuleId)).toEqual([
      { kind: "answer-context-assembled", referenceCount: 1, citationCount: 1 },
      { kind: "model-context-sent", referenceCount: 1, citationCount: 1, modelId: CHAT_MODEL },
    ]);
    const manifest = JSON.parse(evidenceJson[0] ?? "{}") as {
      readonly connectedContext?: {
        readonly summary?: { readonly citationCount?: unknown } | undefined;
      };
    };
    expect(manifest.connectedContext?.summary?.citationCount).toBe(0);
  });

  it("records both citation kinds when a hybrid answer uses numeric markers", async () => {
    const { capsuleId } = await seedReadyCapsule("Numeric Causal Docs");
    const chatId = makeHybridChat(
      [
        {
          kind: "directory",
          relativePaths: ["src/numeric.ts"],
          connectedAtMs: NOW,
          root: tempRoot("numeric-log-repo"),
        },
      ],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const correlationId = "hybrid-numeric-citation-evidence";
    const result = await handleGroundedAsk(
      {
        ...routeCtx(JSON.stringify({ chatId, content: "Which evidence supports this?" })),
        correlationId,
      },
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(
          new Map([["src/numeric.ts", folderPack("src/numeric.ts", 0.7, "numeric-atom")]]),
        ),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer("Supported evidence [1] and an unknown source [99]."),
      },
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const lines = sink.events.filter((event) => event.op === "search.citations.reconciled");
    expect(lines).toHaveLength(2);
    const parsed = lines.map((line) =>
      expectActivityLogProof("search.citations.reconciled.line", formatActivityLogProofLine(line)),
    );
    expect(parsed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          citationKind: "numeric",
          correlationId,
          outcome: "cited-with-dangling",
          referenceCount: 2,
          attachedCount: 1,
          danglingMarkerCount: 1,
        }),
        expect.objectContaining({
          citationKind: "file",
          correlationId,
          outcome: "uncited",
          attachedCount: 0,
          danglingMarkerCount: 0,
        }),
      ]),
    );
    const numeric = parsed.find((line) => line.citationKind === "numeric");
    expect(numeric).not.toHaveProperty("weakOverlapCount");
    expect(JSON.stringify(parsed)).not.toContain("Supported evidence");
    expect(JSON.stringify(parsed)).not.toContain("src/numeric.ts");
  });

  it("surfaces an unknown numeric evidence marker as unsupported", async () => {
    const { capsuleId } = await seedReadyCapsule("Unknown Marker Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/unknown-marker.ts"],
      connectedAtMs: NOW,
      root: tempRoot("unknown-marker-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Which evidence supports this?" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(
          new Map([
            [
              "src/unknown-marker.ts",
              folderPack("src/unknown-marker.ts", 0.7, "unknown-marker-atom"),
            ],
          ]),
        ),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer("Unsupported evidence marker [99]."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations).toEqual([]);
    expect(answer.knowledgeCitations).toEqual([]);
    expect(answer.uncertainty).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "unsupported-citation",
          claim: expect.stringContaining("[99]") as unknown as string,
        }),
      ]),
    );
  });

  it("projects only the selected evidence marker cited by the assistant", async () => {
    const { capsuleId } = await seedReadyCapsule("Partially Cited Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/partial.ts"],
      connectedAtMs: NOW,
      root: tempRoot("partial-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Which source proves this?" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(
          new Map([["src/partial.ts", folderPack("src/partial.ts", 0.7, "partial-atom")]]),
        ),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer("Only one source supports this [1]."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    const markers = [
      ...answer.citations.map((citation) => `[${String(citation.marker)}]`),
      ...answer.knowledgeCitations.map((citation) => citation.marker),
    ];
    expect(markers).toEqual(["[1]"]);
    expect(
      answer.contextPack.folder.citationCount + answer.contextPack.knowledge.citationCount,
    ).toBe(1);
  });

  it("omits connector audit evidence when connector evidence persistence is denied", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("No Evidence Persist Docs", {
      modelUsePolicy: modelUsePolicyDenying("evidencePersistence"),
    });
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/no-evidence-persist.ts"],
      connectedAtMs: NOW,
      root: tempRoot("no-evidence-persist-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const packMap = new Map([
      [
        "src/no-evidence-persist.ts",
        folderPack("src/no-evidence-persist.ts", 0.7, "no-evidence-persist-atom"),
      ],
    ]);

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What evidence is available?" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer("Hybrid answer from selected evidence [1] [2]."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.knowledgeCitations).toHaveLength(1);
    expect(auditKindsFor(capId)).toEqual([]);
  });

  it("retains the hybrid user turn when the client disconnects after answering", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Disconnect Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/disconnect.ts"],
      connectedAtMs: NOW,
      root: tempRoot("disconnect-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const packMap = new Map([
      ["src/disconnect.ts", folderPack("src/disconnect.ts", 0.7, "disconnect-atom")],
    ]);
    const res = fakeRes();
    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(packMap),
      connectorRetrieve: singleConnectorRetrieve(capId),
      answer: () => {
        res.emit("close");
        return Promise.resolve("late hybrid answer");
      },
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What changed?" }), res),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    expect(result.status).toBe(499);
    expect(store.listMessages(chatId)).toMatchObject([{ role: "user", content: "What changed?" }]);
  });

  it("returns 499 when empty hybrid retrieval ignores cancellation and resolves late", async () => {
    const { capsuleId } = await seedReadyCapsule("Late Empty Retrieval Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/late-empty.ts"],
      connectedAtMs: NOW,
      root: tempRoot("late-empty-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const folder = deferred<RetrievalOnlyOutput>();
    const connector = deferred<RetrievalResult>();
    const retrievalStarted = deferred<undefined>();
    let started = 0;
    let answerCalls = 0;
    const markStarted = (): void => {
      started += 1;
      if (started === 2) retrievalStarted.resolve(undefined);
    };
    const res = fakeRes();
    const outcome = handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "late empty hybrid" }), res),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: () => {
          markStarted();
          return folder.promise;
        },
        connectorRetrieve: () => {
          markStarted();
          return connector.promise;
        },
        answer: () => {
          answerCalls += 1;
          return Promise.resolve("must not answer");
        },
      },
    );
    await retrievalStarted.promise;

    res.emit("close");

    await expect(outcome).resolves.toMatchObject({ status: 499 });
    folder.resolve({
      pack: { ...folderPack("src/late-empty.ts", 0.5, "late-empty"), files: [] },
      elapsedMs: 1,
      plan: { state: "ready" } as never,
    });
    connector.resolve({ references: [], noEvidence: true, reason: "no-vectors" });
    await Promise.resolve();
    expect(answerCalls).toBe(0);
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", content: "late empty hybrid" },
    ]);
  });

  it("strips planner scaffolding from hybrid answers and carries final model usage", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Alpha Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/alpha.ts"],
      connectedAtMs: NOW,
      root: tempRoot("alpha-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What is alpha?" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(
          new Map([["src/alpha.ts", folderPack("src/alpha.ts", 0.7, "alpha-atom")]]),
        ),
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: () =>
          Promise.resolve({
            content: [
              "Searching for alpha context",
              '{ "query": "alpha", "tool": "repo.searchText" }',
              "Hybrid grounded answer.",
            ].join("\n"),
            usage: { promptTokens: 9, completionTokens: 3 },
          }),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.content).toBe("Hybrid grounded answer.");
    expect(answer.contextPack.folder.usage.modelInputTokens).toBe(14);
    expect(answer.contextPack.folder.usage.modelOutputTokens).toBe(5);
    const assistant = store
      .listMessages(chatId)
      .find((message) => message.id === answer.assistantMessageId);
    expect(assistant?.content).toBe("Hybrid grounded answer.");
  });
});

// ─── Case 1b: HTML-manual-tagged connector projects htmlManual metadata (Epic #1854) ──
//
// grounded-qa-hybrid.ts threads a `store` parameter through selectedConnectorCitations so that
// projectLocalKnowledgeCitation can call projectHtmlManualCitationMetadata for connector citations
// selected on the HYBRID (multi-connector) path, not just the single-connector local-knowledge
// path. Before that threading, selectedConnectorCitations called projectLocalKnowledgeCitation
// without a store, so `htmlManual` was always undefined here even for a manual-tagged capsule.

describe("hybrid grounded ask — HTML-manual citation metadata projection", () => {
  it("populates knowledgeCitations[].htmlManual for a manual-tagged connector merged with a folder", async () => {
    // Arrange: one folder + one HTML-manual-tagged connector, mirroring Case 1's 1-folder +
    // 1-connector hybrid shape so the citation flows through the SAME rerank/select/assemble path
    // as every other hybrid citation.
    const manualCapsule = await seedReadyManualCapsule("Device Handbook");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/handbook.ts"],
      connectedAtMs: NOW,
      root: tempRoot("handbook-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: manualCapsule.capsuleId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const packMap = new Map([
      ["src/handbook.ts", folderPack("src/handbook.ts", 0.7, "handbook-atom")],
    ]);
    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(packMap),
      connectorRetrieve: singleManualConnectorRetrieve(manualCapsule),
      answer: sentinelAnswerer(),
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "How do I fix a timeout?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    // Assert
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.knowledgeCitations.length).toBeGreaterThan(0);
    const manualCitation = answer.knowledgeCitations.find((kc) =>
      kc.source?.startsWith(`${manualCapsule.label} / `),
    );
    expect(manualCitation).toBeDefined();

    // htmlManual must be POPULATED, not undefined — this is the exact field the `store` threading
    // through selectedConnectorCitations exists to project on the hybrid path.
    // mutation: reverting the `store` parameter (calling projectLocalKnowledgeCitation without it)
    // makes projectHtmlManualCitationMetadata short-circuit on `store === undefined` → htmlManual
    // stays undefined and this assertion fails.
    expect(manualCitation?.htmlManual).toBeDefined();
    expect(manualCitation?.htmlManual).toMatchObject({
      sourceKind: "html-manual-http",
      pageTitle: "device-handbook.html",
      sectionPath: ["Troubleshooting", "Timeouts"],
      anchorId: "timeouts",
      open: { state: "available" },
    });

    // The opaque `open.target` handle is a base64 lineage-id token — it must never embed the raw
    // manual origin/path in plaintext, unlike `targetSummary.originSummary`, which is a SEPARATE,
    // intentionally safe field that legitimately carries the bare origin for citation-label display
    // mutation: dropping the classification/redaction step would leak the raw origin into `target`.
    const open = manualCitation?.htmlManual?.open;
    const target = open?.state === "available" ? open.target : "";
    expect(target).toMatch(/^keiko-html-manual-citation:/u);
    expect(target).not.toContain("https://manual.internal");
  });
});

// ─── Case 2: ≥2 connectors, 0 folders ────────────────────────────────────────

describe("hybrid grounded ask — 2 connectors, 0 folders", () => {
  it("routes to hybrid, carries folderSourceCount=0 and connectorSourceCount=2, both connector labels in knowledgeCitations", async () => {
    // Arrange
    const { capsuleId: capA, label: labelA } = await seedReadyCapsule("Beta Docs");
    const { capsuleId: capB, label: labelB } = await seedReadyCapsule("Gamma Docs");

    const chatId = makeHybridChat(
      [],
      [
        { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
      ],
    );

    const hybrid: HybridSeam = {
      connectorRetrieve: dualConnectorRetrieve(capA, capB),
      answer: sentinelAnswerer(),
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What is beta and gamma?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    // Assert
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.groundingKind).toBe("hybrid");

    // Folder citations must be empty (no folder scopes — zero folder evidence)
    // mutation: if folder retrieval runs anyway, citations would be non-empty
    expect(answer.citations).toHaveLength(0);

    // contextPack counts: folderSourceCount=0, connectorSourceCount=2
    // mutation: swapping or hardcoding either count fails both count assertions
    expect(answer.contextPack.kind).toBe("hybrid");
    expect(answer.contextPack.folderSourceCount).toBe(0);
    expect(answer.contextPack.connectorSourceCount).toBe(2);

    // Both connector labels must appear in knowledgeCitations
    // mutation: dropping one connector's retrieval → one label absent
    const kciLabels = answer.knowledgeCitations.map((kc) => kc.source);
    expect(kciLabels.some((label) => label?.startsWith(`${labelA} / `))).toBe(true);
    expect(kciLabels.some((label) => label?.startsWith(`${labelB} / `))).toBe(true);

    // Both labels must be DISTINCT (disambiguated by connectorLabels())
    // mutation: returning the same label for both → uniqueLabels.size === 1
    const uniqueLabels = new Set(kciLabels);
    expect(uniqueLabels.size).toBe(2);
  });

  // PR #3678 review: the hybrid prompt was sent without fitting it to the model's window. The
  // highest-ranked candidates that fit are kept, and the prompt share reports the trim.
  it("renders folder line offsets and unavailable counts in the actual hybrid prompt", async () => {
    const { capsuleId } = await seedReadyCapsule("Maintenance documents");
    const chatId = makeHybridChat(
      [
        {
          kind: "workspace-root",
          root: tempRoot("maintenance"),
          relativePaths: [],
          connectedAtMs: NOW,
        },
      ],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );
    const base = folderPack("src/service.html", 1, "maintenance-source");
    const pack: ConnectedContextPack = {
      ...base,
      usage: {
        ...base.usage,
        excerptBytes: Buffer.byteLength("<!-- archive -->\n<p>Maintenance: 731 hours.</p>\n"),
      },
      files: base.files.map((file) => ({
        ...file,
        excerpts: file.excerpts.map((excerpt) => ({
          ...excerpt,
          atom: { ...excerpt.atom, lineRange: { startLine: 181, endLine: 183 } },
          content: "<!-- archive -->\n<p>Maintenance: 731 hours.</p>\n",
          contentBytes: Buffer.byteLength("<!-- archive -->\n<p>Maintenance: 731 hours.</p>\n"),
        })),
      })),
      omitted: [
        { scopePath: "src/unavailable.html", reason: "tool-unavailable", omittedAtMs: NOW },
      ],
    };
    let prompt = "";
    expect(validateConnectedContextPack(pack)).toMatchObject({ ok: true });
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Which maintenance interval is documented?" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(new Map([["", pack]])),
        connectorRetrieve: () => Promise.resolve({ references: [], noEvidence: true }),
        answer: (_system, user) => {
          prompt = user;
          return Promise.resolve("Maintenance: 731 hours [1].");
        },
      },
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(prompt).toContain("182 | <p>Maintenance: 731 hours.</p>");
    expect(prompt).toContain("- tool-unavailable: 1");
    expect(prompt).toContain("Candidate file evidence unavailable for reading/retrieval: 1.");
    expect(prompt).not.toContain(".env");
  });

  it("keeps the highest-ranked candidates that fit the model's input budget", async () => {
    const { capsuleId: capA } = await seedReadyCapsule("Window Beta Docs");
    const { capsuleId: capB } = await seedReadyCapsule("Window Gamma Docs");
    // A fresh chat per ask, so the second prompt carries no history of the first.
    const newChat = (): string =>
      makeHybridChat(
        [],
        [
          { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
          { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
        ],
      );
    const manyReferences: ConnectorRetrieve = (_store, scope): Promise<RetrievalResult> => {
      const cid = scope.kind === "capsule" ? scope.capsuleId : capA;
      const base = cid === capA ? 10 : 20;
      return Promise.resolve({
        references: Array.from({ length: 4 }, (_, i) =>
          connectorReference(cid, base + i, `doc-${String(base + i)}-${"x".repeat(200)}`),
        ),
        noEvidence: false,
      });
    };
    const prompts: string[] = [];
    const ask = (deps: UiHandlerDeps): ReturnType<typeof handleGroundedAsk> =>
      handleGroundedAsk(
        routeCtx(JSON.stringify({ chatId: newChat(), content: "What is beta and gamma?" })),
        deps,
        undefined,
        undefined,
        {
          connectorRetrieve: manyReferences,
          answer: (system: string, user: string): Promise<string> => {
            prompts.push(user);
            return Promise.resolve(
              countGatewayPromptTokens({
                messages: [
                  { role: "system", content: system },
                  { role: "user", content: user },
                ],
              }).toString(),
            );
          },
        },
      );
    const full = await ask(hybridDeps());
    const fullTokens = Number((full.body as GroundedAnswer).content);
    const window = deriveContextProfile({
      maxInputTokens: fullTokens - 1 + 512 + 64,
      reservedOutputTokens: 512,
      safetyMarginTokens: 64,
    });

    const trimmed = await ask(hybridDeps({ contextProfileForModel: () => window }));

    expect(trimmed.status, JSON.stringify(trimmed.body)).toBe(200);
    const answer = trimmed.body as GroundedAnswer;
    expect(Number(answer.content)).toBeLessThanOrEqual(window.effectiveInputBudget);
    expect(prompts[1]?.length).toBeLessThan(prompts[0]?.length ?? 0);
    const sent = answer.promptContext?.sentReferenceCount ?? 0;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(answer.promptContext?.availableReferenceCount ?? 0);
    expect(asHybrid(answer).knowledgeCitations.length).toBeLessThanOrEqual(sent);
  });

  it("redacts an unsafe connector display name from the hybrid knowledge scope label", async () => {
    // The joined multi-connector scopeLabel previously had NO redaction or safe-text gate at
    // all — worse than the single-connector local-knowledge path, which at least ran the
    // audit/secret redactor. A pod display name containing a filesystem path or PII reached this
    // client-facing field verbatim.
    const unsafeName = "owner@example.com /Users/alice/private/plan.pdf";
    const { capsuleId: capA } = await seedReadyCapsule(unsafeName);
    const { capsuleId: capB } = await seedReadyCapsule("Gamma Docs");

    const chatId = makeHybridChat(
      [],
      [
        { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
      ],
    );

    const hybrid: HybridSeam = {
      connectorRetrieve: dualConnectorRetrieve(capA, capB),
      answer: sentinelAnswerer(),
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What is in the private plan?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    // Scoped to the field this fix owns: knowledgeCitations[].source carries its own,
    // pre-existing (not #1816) redaction path and is out of scope for this regression test.
    expect(answer.contextPack.knowledge.scopeLabel).not.toContain("owner@example.com");
    expect(answer.contextPack.knowledge.scopeLabel).not.toContain("/Users/alice/private");
    expect(answer.contextPack.knowledge.scopeLabel).toContain("Knowledge Pod");
    expect(answer.contextPack.knowledge.scopeLabel).toContain("Gamma Docs");
  });

  it("maps a planner ClarificationNeededError to an actionable 400, not a 500 (GRD-016)", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Clarify Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/alpha.ts"],
      connectedAtMs: NOW,
      root: tempRoot("alpha-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const hybrid: HybridSeam = {
      folderRetriever: () =>
        Promise.reject(
          new ClarificationNeededError({
            reason: "no-anchors",
            suggestedQuestions: ["What does parseConfig do?"],
            minimumAnchorCount: 1,
          }),
        ),
      connectorRetrieve: singleConnectorRetrieve(capId),
      answer: throwingHybridAnswerer(),
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "tell me everything" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    // GRD-016: a vague/no-anchor question is client-actionable → 400, not an opaque 500.
    expect(result.status, JSON.stringify(result.body)).toBe(400);
    const body = result.body as { error: { code: string; message: string } };
    expect(body.error.code).toBe("CLARIFICATION_NEEDED");
    expect(body.error.message).toContain("mehr Kontext");
    expect(body.error.message).not.toContain("clarification needed:");
  });

  it.each([
    ["What evidence exists?", "No matching evidence was found for this search."],
    ["Welche Belege gibt es?", "Keine passenden Belege für diese Suche gefunden."],
  ])(
    "returns localized no evidence without calling the model for zero references: %s",
    async (question, expected) => {
      const { capsuleId: capA } = await seedReadyCapsule("Empty A Docs");
      const { capsuleId: capB } = await seedReadyCapsule("Empty B Docs");
      const chatId = makeHybridChat(
        [],
        [
          { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
          { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
        ],
      );
      const connectorRetrieve: ConnectorRetrieve = () =>
        Promise.resolve({ references: [], noEvidence: true, reason: "no-vectors" });

      const result = await handleGroundedAsk(
        routeCtx(JSON.stringify({ chatId, content: question })),
        sourceOnlyDeps(hybridDeps()),
        undefined,
        undefined,
        { connectorRetrieve, answer: throwingHybridAnswerer() },
      );

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const answer = asHybrid(result.body as GroundedAnswer);
      expect(answer.content).toBe(expected);
      // A deterministic abstention sent no prompt, so it reports no prompt context.
      expect((result.body as GroundedAnswer).promptContext).toBeUndefined();
      expect(answer.citations).toHaveLength(0);
      expect(answer.knowledgeCitations).toHaveLength(0);
      expect(answer.uncertainty.some((u) => u.kind === "no-evidence")).toBe(true);
      expect(answer.uncertainty.some((u) => u.kind === "unsupported-citation")).toBe(false);
      expect(answer.retrievalActivity?.summary.unavailableCount).toBe(2);
      expect(answer.retrievalActivity?.summary.referenceCount).toBe(0);
      expect(answer.retrievalActivity?.summary.citationCount).toBe(0);
      expect(answer.retrievalActivity?.pods).toHaveLength(2);
      expect(answer.retrievalActivity?.pods.map((pod) => pod.state)).toEqual([
        "unavailable",
        "unavailable",
      ]);
      for (const pod of answer.retrievalActivity?.pods ?? []) {
        expect(pod.reasonCodes).toContain("no-vectors");
        expect(pod.counts.referenceCount).toBe(0);
        expect(pod.counts.citationCount).toBe(0);
      }
      expect(auditKindsFor(capA)).toEqual(["retrieval-performed"]);
      expect(auditKindsFor(capB)).toEqual(["retrieval-performed"]);
    },
  );

  // PR #3678 review: the entailment verdict line minted its own correlation, so the displayed
  // unsupported-claim total could not be joined to the grounded request it describes.
  it("records the entailment verdict on the grounded request's correlation", async () => {
    const { capsuleId: capA } = await seedReadyCapsule("Verdict A Docs");
    const { capsuleId: capB } = await seedReadyCapsule("Verdict B Docs");
    const chatId = makeHybridChat(
      [],
      [
        { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
      ],
    );
    const chat = store.findChatById(chatId);
    if (chat === undefined) throw new Error("expected hybrid chat");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await runHybridGroundedAsk({
        chat,
        content: "What package manager do I prefer?",
        answerContent:
          "User question:\nWhat package manager do I prefer?\n\nIncluded memory context:\nUse pnpm.",
        answerOnlyContextAvailable: true,
        modelId: ENTAILMENT_MODEL,
        contextProfile: undefined,
        correlationId: "corr-hybrid-verdict",
        deps: hybridDeps({
          config: entailmentGatewayConfig(),
          configPresent: true,
          modelPortFactory: (): ModelPort => ({
            call: () => Promise.reject(new Error("judge unavailable")),
          }),
        }),
        signal: new AbortController().signal,
        connectorRetrieve: () =>
          Promise.resolve({ references: [], noEvidence: true, reason: "no-vectors" }),
        answer: () => Promise.resolve("You prefer pnpm [1]."),
      });

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const verdict = sink.events.find((event) => event.op === "search.entailment.judged");
      expect(verdict?.correlationId).toBe("corr-hybrid-verdict");
    } finally {
      resetServerLogger();
    }
  });

  it.each(["[src/preferences.ts:42]", "`src/preferences.ts:42`", "src/preferences.ts:42"])(
    "reports an unsupported hybrid source location: %s",
    async (fabricated) => {
      const { capsuleId: capA } = await seedReadyCapsule("Memory Empty A Docs");
      const { capsuleId: capB } = await seedReadyCapsule("Memory Empty B Docs");
      const chatId = makeHybridChat(
        [],
        [
          { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
          { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
        ],
      );
      const chat = store.findChatById(chatId);
      if (chat === undefined) throw new Error("expected hybrid chat");
      let answererCalls = 0;
      let entailmentPortResolutions = 0;
      const result = await runHybridGroundedAsk({
        chat,
        content: "What package manager do I prefer?",
        answerContent:
          "User question:\nWhat package manager do I prefer?\n\nIncluded memory context:\nUse pnpm.",
        answerOnlyContextAvailable: true,
        modelId: ENTAILMENT_MODEL,
        contextProfile: undefined,
        deps: hybridDeps({
          config: entailmentGatewayConfig(),
          configPresent: true,
          modelPortFactory: (): ModelPort => {
            entailmentPortResolutions += 1;
            return { call: () => Promise.reject(new Error("no supported claim should be judged")) };
          },
        }),
        signal: new AbortController().signal,
        connectorRetrieve: () =>
          Promise.resolve({ references: [], noEvidence: true, reason: "no-vectors" }),
        answer: () => {
          answererCalls += 1;
          return Promise.resolve(`You prefer pnpm ${fabricated}.`);
        },
      });

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const answer = asHybrid(result.body as GroundedAnswer);
      expect(answererCalls).toBe(1);
      expect(entailmentPortResolutions).toBe(1);
      expect(answer.content).toContain("src/preferences.ts:42");
      expect(answer.citations).toEqual([]);
      expect(answer.knowledgeCitations).toEqual([]);
      expect(answer.evidenceRunId).toBeUndefined();
      expect(answer.evidenceRunIds).toEqual([]);
      expect(answer.uncertainty.some((u) => u.kind === "unsupported-citation")).toBe(true);
      // PR #3678 review: the answer-only request reached the model, so the context meter must see
      // the prompt it sent, like the Knowledge Pod and folder paths report theirs.
      const { promptContext } = result.body as GroundedAnswer;
      expect(promptContext?.estimatedPromptTokens).toBeGreaterThan(0);
      expect(promptContext?.sentReferenceCount).toBe(0);
    },
  );
});

function assertHealthyHybridRetrieval(answer: HybridGroundedAnswer): void {
  expect(answer.retrievalActivity?.summary.degradedCount).toBe(0);
  expect(answer.retrievalActivity?.pods.map((pod) => pod.state)).not.toContain("degraded");
  expect(
    answer.retrievalActivity?.pods.some((pod) => pod.reasonCodes.includes("reranker-unavailable")),
  ).toBe(false);
}

function collectManifestFingerprint(json: string, fingerprints: (string | undefined)[]): void {
  const manifest = JSON.parse(json) as {
    connectedContext?: { scope: { sourceScopeFingerprint?: string } };
  };
  if (manifest.connectedContext !== undefined)
    fingerprints.push(manifest.connectedContext.scope.sourceScopeFingerprint);
}

describe("hybrid bounded citation repair", () => {
  interface RepairControls {
    readonly failure?: Error;
    readonly original?: string;
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    readonly gatewayConfig?: UiHandlerDeps["gatewayConfig"];
  }

  function repairModel(
    calls: GatewayCallRequest[],
    repaired: string,
    controls: RepairControls,
  ): ModelPort {
    return {
      call: (request): Promise<NormalizedResponse> => {
        calls.push(request);
        if (calls.length > 1 && controls.failure !== undefined)
          return Promise.reject(controls.failure);
        return Promise.resolve({
          modelId: CHAT_MODEL,
          content:
            calls.length === 1 ? (controls.original ?? "The implementation works.") : repaired,
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "hybrid-repair",
            promptTokens: controls.promptTokens ?? 10,
            completionTokens: controls.completionTokens ?? 4,
            latencyMs: 1,
            costClass: "medium",
          },
        });
      },
    };
  }

  async function repairChat(
    folders: boolean,
  ): Promise<NonNullable<ReturnType<UiStore["findChatById"]>>> {
    const { capsuleId: capA } = await seedReadyCapsule("Repair A Docs");
    const { capsuleId: capB } = await seedReadyCapsule("Repair B Docs");
    const folderScopes: ChatConnectedScope[] = folders
      ? [
          {
            kind: "files",
            root: tempRoot("repair"),
            relativePaths: ["src/repair.ts"],
            connectedAtMs: NOW,
          },
        ]
      : [];
    const connectorScopes: ChatLocalKnowledgeScope[] = (folders ? [capA] : [capA, capB]).map(
      (capsuleId) => ({ kind: "capsule", capsuleId, connectedAtMs: NOW }),
    );
    const chat = store.findChatById(makeHybridChat(folderScopes, connectorScopes));
    if (chat === undefined) throw new TypeError("Missing hybrid repair chat");
    return chat;
  }

  async function repairAsk(
    repaired: string,
    folders: boolean,
    controls: RepairControls = {},
  ): Promise<{
    readonly calls: GatewayCallRequest[];
    readonly diagnostics: ServerDiagnosticRecord[];
    readonly answer: HybridGroundedAnswer;
  }> {
    const chat = await repairChat(folders);
    const calls: GatewayCallRequest[] = [];
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = hybridDeps({
      diagnostics: { record: (record) => diagnostics.push(record) },
      ...(controls.gatewayConfig === undefined ? {} : { gatewayConfig: controls.gatewayConfig }),
    });
    const signal = new AbortController().signal;
    const result = await runHybridGroundedAsk({
      chat,
      content: "How does the implementation work?",
      modelId: CHAT_MODEL,
      contextProfile: undefined,
      deps,
      signal,
      correlationId: "corr-hybrid-repair",
      answer: createHybridAnswerer(
        repairModel(calls, repaired, controls),
        CHAT_MODEL,
        signal,
        "corr-hybrid-repair",
        deps,
      ),
      folderRetriever: folderRetrieverFor(
        new Map([["src/repair.ts", folderPack("src/repair.ts", 0.9, "repair")]]),
      ),
      connectorRetrieve: (knowledgeStore, scope, selected, connectorSignal) => {
        if (scope.kind !== "capsule") throw new TypeError("Missing capsule");
        return singleConnectorRetrieve(scope.capsuleId)(
          knowledgeStore,
          scope,
          selected,
          connectorSignal,
        );
      },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return { calls, diagnostics, answer: asHybrid(result.body as GroundedAnswer) };
  }

  it.each([false, true])(
    "repairs one supported numeric marker without changing prose (folders=%s)",
    async (folders) => {
      const { calls, answer } = await repairAsk("The implementation works [1].", folders);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.messages[1]?.content).toContain("The implementation works.");
      expect(calls[1]?.messages[1]?.content).toContain("[1]");
      expect(answer.content).toBe("The implementation works [1].");
      expect(answer.citationBehaviour).toBe("cites-after-repair");
      expect(answer.citations.length + answer.knowledgeCitations.length).toBe(1);
      if (!folders) expect(answer.contextPack.folder.filesInPrompt).toBe(0);
    },
  );

  // Customer path with a local Gemma: told to cite "its [n] marker and source label", the model
  // wrote `[1, Lastenheft]`, and a correct answer showed no source at all.
  it("counts a marker that repeats its own source's name, without a repair call", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const { calls, answer } = await repairAsk("unused", false, {
      original: "The implementation works [1, Repair A Docs].",
    });
    expect(calls).toHaveLength(1);
    expect(answer.content).toBe("The implementation works [1].");
    expect(answer.knowledgeCitations).toHaveLength(1);
    const prompt = calls[0]?.messages.map((message) => message.content).join("\n") ?? "";
    expect(prompt).toContain("Never put a source name inside the brackets.");
    expect(prompt).not.toContain("marker and source label");
    const numeric = sink.events.find(
      (event) =>
        event.op === "search.citations.reconciled" && event.extra?.citationKind === "numeric",
    );
    expect(numeric?.extra).toMatchObject({ namedMarkerCount: 1, outcome: "cited" });
  });

  it("does not count a marker that names another source", async () => {
    const { answer } = await repairAsk("The implementation works [1, Repair B Docs].", false, {
      original: "The implementation works [1, Repair B Docs].",
    });
    expect(answer.knowledgeCitations).toEqual([]);
  });

  it("rejects an invented numeric source after exactly one repair", async () => {
    const { calls, answer } = await repairAsk("The implementation works [99].", true);
    expect(calls).toHaveLength(2);
    expect(answer.content).toBe("The implementation works.");
    expect(answer.citationBehaviour).toBe("never");
    expect(answer.citations).toEqual([]);
    expect(answer.knowledgeCitations).toEqual([]);
  });
  it.each(["Which file should I inspect?", "No evidence found."])(
    "does not repair a non-claim numeric answer: %s",
    async (original) => {
      const { calls, answer } = await repairAsk("Changed content.", false, { original });
      expect(calls).toHaveLength(1);
      expect(answer.content).toBe(original);
      expect(answer.citationBehaviour).toBeUndefined();
    },
  );

  it("keeps the numeric repair input window after observing an almost full-window prompt", async () => {
    const { calls, answer } = await repairAsk("The implementation works [1].", false, {
      promptTokens: DEFAULT_EXPLORATION_BUDGET.modelInputTokensMax - 100,
    });
    expect(calls).toHaveLength(2);
    expect(
      calls.every(
        (call) => countGatewayPromptTokens(call) <= DEFAULT_EXPLORATION_BUDGET.modelInputTokensMax,
      ),
    ).toBe(true);
    expect(answer.content).toBe("The implementation works [1].");
    expect(answer.citationBehaviour).toBe("cites-after-repair");
    expect(answer.knowledgeCitations).toHaveLength(1);
  });

  it("does not dispatch numeric repair beyond the original output budget", async () => {
    const controls = { completionTokens: DEFAULT_EXPLORATION_BUDGET.modelOutputTokensMax };
    const { calls, answer } = await repairAsk("The implementation works [1].", false, controls);
    expect(calls).toHaveLength(1);
    expect(answer.content).toBe("The implementation works.");
    expect(answer.citationBehaviour).toBe("never");
    expect(answer.knowledgeCitations).toEqual([]);
  });

  it("repairs a current missing citation despite three prior reliable citation observations", async () => {
    const configured = reliableCitationRuntime(tmp, CHAT_MODEL);
    try {
      expect(citationBehaviourFor(configured, CHAT_MODEL)).toBe("cites");
      const { calls, answer } = await repairAsk("The implementation works [1].", false, {
        gatewayConfig: configured.gatewayConfig,
      });
      expect(calls).toHaveLength(2);
      expect(answer.content).toBe("The implementation works [1].");
      expect(answer.citationBehaviour).toBe("cites-after-repair");
      expect(answer.uncertainty.map((marker) => marker.kind)).not.toContain("uncited-answer");
      expect(answer.citations.length + answer.knowledgeCitations.length).toBe(1);
      expect(citationBehaviourFor(configured, CHAT_MODEL)).toBeUndefined();
    } finally {
      await configured.dispose?.();
    }
  });

  it("preserves a connector-only repair failure's body-free error frames and cause chain", async () => {
    const failure = new TypeError("private-model-response", {
      cause: new Error("private-provider-detail"),
    });
    const { calls, answer, diagnostics } = await repairAsk("", false, { failure });
    expect(calls).toHaveLength(2);
    expect(answer.content).toBe("The implementation works.");
    const repairFailures = diagnostics.filter(
      (record) => record.code === "GROUNDED_CITATION_REPAIR_FAILED",
    );
    expect(repairFailures).toHaveLength(1);
    expect(repairFailures[0]).toMatchObject({
      correlationId: "corr-hybrid-repair",
      errorClass: "TypeError",
    });
    expect(repairFailures[0]?.frames?.length).toBeGreaterThan(0);
    expect(repairFailures[0]?.causeChain?.length).toBeGreaterThan(0);
    expect(JSON.stringify(diagnostics)).not.toContain("private-model-response");
    expect(JSON.stringify(diagnostics)).not.toContain("private-provider-detail");
  });
});

async function hybridReviewContext(): Promise<HybridGroundedAskCtx> {
  const { capsuleId } = await seedReadyCapsule("Hybrid review docs");
  const chatId = makeHybridChat(
    [{ kind: "workspace-root", root: tempRoot("review"), relativePaths: [], connectedAtMs: NOW }],
    [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
  );
  const chat = store.findChatById(chatId);
  if (chat === undefined) throw new Error("Missing review chat");
  return {
    chat,
    content: "Explain the connected source",
    modelId: CHAT_MODEL,
    contextProfile: undefined,
    deps: hybridDeps(),
    correlationId: "hybrid-review-request",
    signal: new AbortController().signal,
    folderRetriever: folderRetrieverFor(new Map([["", folderPack("src/review.ts", 1, "review")]])),
    connectorRetrieve: () => Promise.resolve({ references: [], noEvidence: true }),
    answer: () => Promise.resolve("Source behavior [1]."),
  };
}

async function hybridFanoutContext(): Promise<HybridGroundedAskCtx> {
  const context = await hybridReviewContext();
  const folders: ChatConnectedScope[] = Array.from({ length: 6 }, (_, index) => ({
    kind: "workspace-root",
    relativePaths: [],
    connectedAtMs: NOW,
    root: tempRoot(`hybrid-fanout-${String(index)}`),
  }));
  const connectors: ChatLocalKnowledgeScope[] = [];
  for (let index = 0; index < 6; index += 1) {
    const { capsuleId } = await seedReadyCapsule(`Fanout docs ${String(index)}`);
    connectors.push({ kind: "capsule", capsuleId, connectedAtMs: NOW });
  }
  const chat = store.findChatById(makeHybridChat(folders, connectors));
  if (chat === undefined) throw new TypeError("Missing hybrid fanout chat");
  return { ...context, chat };
}

function largeHybridOmissionPack(): ConnectedContextPack {
  return {
    ...folderPack("src/review.ts", 1, "review"),
    omitted: Array.from({ length: 2000 }, (_, index) => ({
      scopePath: `src/${String(index)}-${"long-directory-name/".repeat(8)}large.html`,
      reason: "size-exceeded",
      omittedAtMs: NOW,
    })),
  };
}

function assertHybridWindowFitLine(
  sink: ReturnType<typeof createBufferedServerLogSink>,
  promptTokens: number,
  inputBudget: number,
): void {
  const events = sink.events.filter((event) => event.op === "search.prompt.window-fitted");
  expect(events).toHaveLength(1);
  const line = formatActivityLogProofLine(events[0] ?? {});
  expect(expectActivityLogProof("search.prompt.window-fitted.line", line)).toMatchObject({
    correlationId: "hybrid-review-request",
    state: "trimmed",
    referenceCount: 1,
    sentReferenceCount: 1,
    promptTokens,
    inputBudget,
    completeness: "complete",
    loss: "none",
  });
  expect(JSON.stringify(line)).not.toContain("long-directory-name");
}

describe("hybrid model budget and runtime truth", () => {
  it.each([false, true])(
    "protects the complete skill at hybrid fitting (overflow: %s)",
    async (overflow) => {
      const ctx = await hybridReviewContext();
      const body = "# Synthetic method\nExplain the boundary first. Grüße 😀.\n".repeat(
        overflow ? 1500 : 1,
      );
      const profile = deriveContextProfile({
        maxInputTokens: 8192,
        reservedOutputTokens: 1024,
        safetyMarginTokens: 128,
      });
      const skill = store.markdownSkills.import({
        fileName: "method.md",
        contentBase64: Buffer.from(body).toString("base64"),
      });
      store.markdownSkills.select(ctx.chat.id, skill, 0);
      const userMessage = store.createMessage({
        chatId: ctx.chat.id,
        role: "user",
        content: ctx.content,
        timestamp: NOW,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
      const prompts: string[] = [];
      const result = await runHybridGroundedAsk({
        ...ctx,
        deps: { ...ctx.deps, contextProfile: profile },
        contextProfile: profile,
        userMessage,
        answer: (_system, user) => {
          prompts.push(user);
          return Promise.resolve("Source behavior [1].");
        },
      });
      if (overflow) {
        expect(result.status).toBe(502);
        expect(result.body).toMatchObject({ error: { code: "GATEWAY_CONTEXT_OVERFLOW" } });
        expect(prompts).toHaveLength(0);
      } else {
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]?.split(body)).toHaveLength(2);
        expect((result.body as GroundedAnswer).promptContext?.protectedSkill?.reference.id).toBe(
          skill.id,
        );
      }
    },
  );
  it("uses the selected model budget before retrieving folder excerpts", async () => {
    const ctx = await hybridReviewContext();
    const profile = deriveContextProfile({
      maxInputTokens: 32000,
      reservedOutputTokens: 1024,
      safetyMarginTokens: 64,
    });
    const deps = hybridDeps({ contextProfile: profile });
    const budgets: ExplorationBudget[] = [];
    const result = await runHybridGroundedAsk({
      ...ctx,
      deps,
      contextProfile: profile,
      folderRetriever: async (input) => {
        budgets.push(input.budget ?? DEFAULT_EXPLORATION_BUDGET);
        const out = await folderRetrieverFor(
          new Map([["", folderPack("src/review.ts", 1, "review")]]),
        )(input);
        return { ...out, pack: { ...out.pack, budget: input.budget ?? out.pack.budget } };
      },
    });
    expect(result.status).toBe(200);
    expect(budgets).toEqual([modelWindowAwareBudget(deps, CHAT_MODEL)]);
    expect(asHybrid(result.body as GroundedAnswer).contextPack.folder.budget).toEqual(
      buildGroundedAnswerContextPackSummary(
        {
          ...folderPack("src/budget.ts", 1, "budget"),
          budget: modelWindowAwareBudget(deps, CHAT_MODEL),
        },
        0,
        0,
      ).budget,
    );
  });

  it("includes safe size-exclusion metadata in the actual model prompt", async () => {
    const ctx = await hybridReviewContext();
    const pack: ConnectedContextPack = {
      ...folderPack("src/review.ts", 1, "review"),
      omitted: [{ scopePath: "src/large.html", reason: "size-exceeded", omittedAtMs: NOW }],
    };
    expect(validateConnectedContextPack(pack)).toEqual({ ok: true });
    let prompt = "";
    const result = await runHybridGroundedAsk({
      ...ctx,
      folderRetriever: folderRetrieverFor(new Map([["", pack]])),
      answer: (_system, user) => {
        prompt = user;
        return Promise.resolve("Source behavior [1].");
      },
    });
    expect(result.status).toBe(200);
    for (const line of sizeExclusionLines(pack, ctx.deps.redactor)) expect(prompt).toContain(line);
    expect(prompt).not.toContain(".env");
    expect(prompt).toContain("not file-content evidence");
  });

  it("fits large exclusion inventories while retaining answer evidence and exact prompt metrics", async () => {
    const ctx = await hybridReviewContext();
    // Path metadata now has its own 4 KiB envelope. A small configured model keeps this
    // regression exercising actual prompt fitting, rather than demanding a fictitious trim.
    const profile = deriveContextProfile({
      maxInputTokens: 2048,
      reservedOutputTokens: 1024,
      safetyMarginTokens: 64,
    });
    const pack = largeHybridOmissionPack();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    let sentTokens = 0;
    let prompt = "";
    const result = await runHybridGroundedAsk({
      ...ctx,
      contextProfile: profile,
      deps: sourceOnlyDeps(hybridDeps({ contextProfile: profile })),
      folderRetriever: folderRetrieverFor(new Map([["", pack]])),
      answer: (system, user) => {
        prompt = user;
        sentTokens = countGatewayPromptTokens(
          {
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          },
          profile.tokenAccounting,
        );
        return Promise.resolve("Source behavior [1].");
      },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(prompt).toContain("evidence for src/review.ts");
    expect(prompt).toContain("Files excluded by file-size policy: 2000.");
    expect(prompt).toContain("Additional excluded paths not listed:");
    // The original 960-token grant already spent five tokens during folder retrieval.
    expect(sentTokens).toBeLessThanOrEqual(955);
    expect((result.body as GroundedAnswer).promptContext?.estimatedPromptTokens).toBe(sentTokens);
    assertHybridWindowFitLine(sink, sentTokens, 955);
  });

  it("measures wall time through retrieval, model wait and entailment", async () => {
    const ctx = await hybridReviewContext();
    const clock = { now: NOW };
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
    try {
      const result = await runHybridGroundedAsk({
        ...ctx,
        folderRetriever: async (input) => {
          clock.now += 1000;
          return folderRetrieverFor(new Map([["", folderPack("src/review.ts", 1, "review")]]))(
            input,
          );
        },
        answer: () => {
          clock.now += 35000;
          return Promise.resolve("Source behavior [1].");
        },
        entailmentStageFactory: () => ({
          evaluate: (): ReturnType<EntailmentStage["evaluate"]> => Promise.resolve([]),
          evaluateNumeric: (): ReturnType<EntailmentStage["evaluateNumeric"]> =>
            Promise.resolve([]),
          evaluateHybrid: (): ReturnType<EntailmentStage["evaluate"]> => {
            clock.now += 2000;
            return Promise.resolve([]);
          },
        }),
      });
      expect(result.status).toBe(200);
      const answer = asHybrid(result.body as GroundedAnswer);
      expect(answer.elapsedMs).toBe(38000);
      expect(answer.contextPack.folder.elapsedMs).toBe(38000);
      expect(answer.contextPack.folder.usage.elapsedMs).toBe(7);
      expect(store.listMessages(ctx.chat.id).at(-1)?.groundedAnswer?.elapsedMs).toBe(38000);
    } finally {
      now.mockRestore();
    }
  });

  it.each(["folder", "connector"] as const)(
    "aborts the other retrieval branch after a fatal %s failure",
    async (failedSource) => {
      const ctx = await hybridFanoutContext();
      const parent = new AbortController();
      const release = deferred<undefined>();
      const failure = new TypeError("fatal hybrid fixture");
      const signals: (AbortSignal | undefined)[] = [];
      const retrieve = async (
        kind: "folder" | "connector",
        signal?: AbortSignal,
      ): Promise<never> => {
        signals.push(signal);
        if (kind === failedSource) throw failure;
        await release.promise;
        signal?.throwIfAborted();
        throw new Error("sibling should have been cancelled");
      };
      const run = runHybridGroundedAsk({
        ...ctx,
        signal: parent.signal,
        folderRetriever: (_input, signal) => retrieve("folder", signal),
        connectorRetrieve: (_store, _scope, _selected, signal) => retrieve("connector", signal),
        answer: () => {
          throw new Error("failed retrieval must not answer");
        },
      });
      try {
        await expect(run).rejects.toBe(failure);
        expect(signals).toHaveLength(8);
        expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
        expect(signals.every((signal) => signal?.reason === failure)).toBe(true);
        expect(parent.signal.aborted).toBe(false);
      } finally {
        release.resolve(undefined);
        await setImmediate();
      }
      expect(signals).toHaveLength(8);
    },
  );

  it("preserves unexpected failures for the route diagnostic owner without a raw 500 response", async () => {
    const ctx = await hybridReviewContext();
    const failure = new TypeError("private-file /customer/secrets.sql failed");
    await expect(
      runHybridGroundedAsk({
        ...ctx,
        answer: () => Promise.reject(failure),
      }),
    ).rejects.toBe(failure);
  });
});

// ─── Case 3: Not-ready connector skipped, others answer ──────────────────────

// ─── Case 2b: every folder denied + 2 connectors ─────────────────────────────
//
// Canonicalization skips a denied folder; the hybrid merge (2+ connectors) must then answer from the
// connectors ALONE. Before the fix, `withCanonicalFolderScopes(chat, [])` returned the ORIGINAL chat,
// so `capSourcesToLimits` re-read the denied legacy `connectedScope` through `buildConnectedScopes`
// and retrieved it without the authority canonicalization had withheld (#3376 review P1).

describe("hybrid grounded ask — every folder denied + 2 connectors", () => {
  it("answers from the connectors alone and never retrieves the denied folder", async () => {
    // Arrange — the folder resolves to the chat's project path, which sits inside a credential
    // directory (deny-listed locus; the store refuses an explicit deny-listed `root`, so the denial
    // is reached the way the route reaches it). It is stored in the LEGACY single-scope field so the
    // exact bypass the review named is on the table.
    const { capsuleId: capA, label: labelA } = await seedReadyCapsule("Denied Folder Docs A");
    const { capsuleId: capB, label: labelB } = await seedReadyCapsule("Denied Folder Docs B");
    const deniedRoot = join(tmp, ".aws", "project");
    mkdirSync(deniedRoot, { recursive: true });
    const project = store.createProject(deniedRoot, "denied");
    const chat = store.createChat(project.path, "Denied folder + 2 connectors", CHAT_MODEL);
    store.updateChat(chat.id, {
      connectedScope: { kind: "directory", relativePaths: ["src/secret.ts"], connectedAtMs: NOW },
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
      ],
    });
    const folderRetrievals = { count: 0 };
    const hybrid: HybridSeam = {
      folderRetriever: (): Promise<RetrievalOnlyOutput> => {
        folderRetrievals.count += 1;
        return Promise.reject(new Error("a denied folder must never be retrieved"));
      },
      connectorRetrieve: dualConnectorRetrieve(capA, capB),
      answer: sentinelAnswerer(),
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId: chat.id, content: "What do the connectors say?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    // Assert — the ask proceeds from the connectors; the denied folder is skipped, never retrieved.
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(folderRetrievals.count).toBe(0);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations).toHaveLength(0);
    expect(answer.contextPack.folderSourceCount).toBe(0);
    expect(answer.contextPack.connectorSourceCount).toBe(2);
    const kciLabels = answer.knowledgeCitations.map((kc) => kc.source);
    expect(kciLabels.some((label) => label?.startsWith(`${labelA} / `))).toBe(true);
    expect(kciLabels.some((label) => label?.startsWith(`${labelB} / `))).toBe(true);
    // The skip is visible as uncertainty (the hybrid path keys it by its reason) and never echoes
    // the denied path (CWE-209).
    expect(answer.uncertainty.some((u) => u.kind === "not-accessible")).toBe(true);
    expect(JSON.stringify(result.body)).not.toContain(".aws");
  });
});

describe("hybrid grounded ask — not-ready connector is skipped", () => {
  // A run that ended on a changed search model leaves the pod recorded as an error. Nothing in the pod
  // is broken: the answer says that it needs processing, as the pod list and the pod's own page do.
  it.each([
    ["INCOMPATIBLE_EMBEDDING_IDENTITY", "stale-capsule"],
    ["PARSE_ERR", "retrieval-failure"],
  ])("names why a pod whose last run ended with %s is skipped", async (code, reason) => {
    const { capsuleId: ready } = await seedReadyCapsule("Ready Docs");
    const stopped = await seedIndexingCapsule("Stopped Docs");
    recordFailedRun(stopped, code);
    const chatId = makeHybridChat(
      [],
      [ready, stopped].map((capsuleId) => ({ kind: "capsule", capsuleId, connectedAtMs: NOW })),
    );
    const connectorRetrieve: ConnectorRetrieve = () =>
      Promise.resolve({
        references: [connectorReference(ready, 99, "doc-from-ready")],
        noEvidence: false,
      });

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What do you know?" })),
      hybridDeps(),
      undefined,
      undefined,
      { connectorRetrieve, answer: sentinelAnswerer() },
    );

    const answer = asHybrid(result.body as GroundedAnswer);
    const activity = answer.retrievalActivity?.pods.find((pod) => pod.podId === stopped);
    expect(activity).toMatchObject({ state: "degraded", reasonCodes: [reason] });
  });

  it("skips the indexing connector, surfaces uncertainty naming it, and the ready connector's citations are present", async () => {
    // Arrange: one ready connector + one indexing (not-ready) connector.
    // scopeStateFailure detects the indexing state and pushes to `skipped` instead of retrieving.
    const { capsuleId: readyCap, label: readyLabel } = await seedReadyCapsule("Ready Docs");
    const indexingCap = await seedIndexingCapsule("Indexing Docs");

    // Two connectors, no folders → hybrid dispatch (folderScopes.length === 0 + connectorCount === 2)
    const chatId = makeHybridChat(
      [],
      [
        { kind: "capsule", capsuleId: readyCap, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: indexingCap, connectedAtMs: NOW },
      ],
    );

    // Count retrievals: the indexing connector must be skipped, so count must be 1
    let retrievalCallCount = 0;
    const connectorRetrieve: ConnectorRetrieve = (_store, _scope): Promise<RetrievalResult> => {
      retrievalCallCount += 1;
      return Promise.resolve({
        references: [connectorReference(readyCap, 99, `doc-from-${readyLabel}`)],
        noEvidence: false,
      });
    };

    const hybrid: HybridSeam = {
      connectorRetrieve,
      answer: sentinelAnswerer(),
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What do you know?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    // Assert
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.groundingKind).toBe("hybrid");

    // Ready connector's knowledge citations must be present
    // mutation: if the ready connector is also skipped, no citations appear
    expect(answer.knowledgeCitations.length).toBeGreaterThan(0);
    const readyCitations = answer.knowledgeCitations.filter((kc) =>
      kc.source?.startsWith(`${readyLabel} / `),
    );
    expect(readyCitations.length).toBeGreaterThan(0);

    // The skipped connector must produce an uncertainty entry containing its label
    // mutation: removing skippedUncertainty() call from assembleHybridAnswer → this fails
    const skippedUncertainties = answer.uncertainty.filter((u) =>
      u.claim.includes("Indexing Docs"),
    );
    expect(skippedUncertainties.length).toBeGreaterThan(0);

    // The indexing capsule must NOT appear in knowledgeCitations
    // mutation: removing scopeStateFailure skip guard → indexing connector retrieves and appears
    const indexingCitations = answer.knowledgeCitations.filter((kc) =>
      kc.source?.startsWith("Indexing Docs / "),
    );
    expect(indexingCitations).toHaveLength(0);
    const readyActivity = answer.retrievalActivity?.pods.find((pod) => pod.podId === readyCap);
    const indexingActivity = answer.retrievalActivity?.pods.find(
      (pod) => pod.podId === indexingCap,
    );
    expect(readyActivity).toMatchObject({
      displayName: "Ready Docs",
      state: "searched",
      counts: { referenceCount: 1, citationCount: 1 },
    });
    expect(readyActivity?.reasonCodes).toContain("searched");
    expect(indexingActivity).toMatchObject({
      displayName: "Indexing Docs",
      state: "unavailable",
      reasonCodes: ["indexing-in-progress"],
      counts: { referenceCount: 0, citationCount: 0 },
    });
    expect(answer.retrievalActivity?.privacy.privatePathsExposed).toBe(false);

    // Retrieval was called exactly once (only the ready connector)
    // mutation: removing the skip check → retrievalCallCount would be 2
    expect(retrievalCallCount).toBe(1);
  });

  it("keeps asking a pod that is processed again and says so beside its result", async () => {
    const first = await seedReprocessedCapsule("Handbook");
    const second = await seedReprocessedCapsule("Policies");
    const chatId = makeHybridChat(
      [],
      [
        { kind: "capsule", capsuleId: first, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: second, connectedAtMs: NOW },
      ],
    );
    const asked: string[] = [];
    const connectorRetrieve: ConnectorRetrieve = (_store, scope): Promise<RetrievalResult> => {
      const capsuleId = scope.kind === "capsule" ? scope.capsuleId : first;
      asked.push(String(capsuleId));
      return Promise.resolve({
        references: [connectorReference(capsuleId, 99, `doc-from-${String(capsuleId)}`)],
        noEvidence: false,
      });
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What do you know?" })),
      hybridDeps(),
      undefined,
      undefined,
      { connectorRetrieve, answer: sentinelAnswerer() },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect([...asked].sort()).toEqual([String(first), String(second)].sort());
    expect(answer.uncertainty.some((entry) => entry.claim.includes("skipped"))).toBe(false);
    for (const podId of [first, second]) {
      const pod = answer.retrievalActivity?.pods.find((entry) => entry.podId === podId);
      expect(pod?.state).toBe("searched");
      expect(pod?.reasonCodes).toEqual(
        expect.arrayContaining(["searched", "indexing-in-progress"]),
      );
    }
  });

  it("returns no evidence without calling the model when every connector is skipped", async () => {
    const indexingA = await seedIndexingCapsule("Indexing A Docs");
    const indexingB = await seedIndexingCapsule("Indexing B Docs");
    const chatId = makeHybridChat(
      [],
      [
        { kind: "capsule", capsuleId: indexingA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: indexingB, connectedAtMs: NOW },
      ],
    );
    let retrievalCallCount = 0;
    const connectorRetrieve: ConnectorRetrieve = () => {
      retrievalCallCount += 1;
      return Promise.resolve({ references: [], noEvidence: true });
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What do the skipped sources say?" })),
      sourceOnlyDeps(hybridDeps()),
      undefined,
      undefined,
      { connectorRetrieve, answer: throwingHybridAnswerer() },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.content).toBe("No matching evidence was found for this search.");
    expect(answer.citations).toHaveLength(0);
    expect(answer.knowledgeCitations).toHaveLength(0);
    expect(answer.uncertainty.some((u) => u.kind === "no-evidence")).toBe(true);
    expect(answer.uncertainty.filter((u) => u.claim.includes("Indexing"))).toHaveLength(2);
    expect(retrievalCallCount).toBe(0);
    expect(auditKindsFor(indexingA)).toEqual([]);
    expect(auditKindsFor(indexingB)).toEqual([]);
  });
});

// ─── Case 3b: EmbeddingAdapterError is skipped, not aborted (Fix 2) ──────────
//
// When one connector's embedding adapter is unavailable, retrieveConnectors()
// must skip that connector and continue — not abort the whole hybrid run.
// Before the fix, the RouteResult from retrieveOneConnector was returned
// immediately, discarding all folder packs and any already-retrieved connectors.

describe("hybrid grounded ask — EmbeddingAdapterError is skipped, not aborted", () => {
  it("1 bad-embedding connector + 1 ready connector + 1 folder → 200 with folder and ready-connector citations, skip in uncertainty", async () => {
    // Arrange
    const { capsuleId: readyCap, label: readyLabel } = await seedReadyCapsule("Ready Embed Docs");
    const { capsuleId: badCap } = await seedReadyCapsule("Bad Embed Docs");

    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/fe.ts"],
      connectedAtMs: NOW,
      root: tempRoot("fe-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [
        { kind: "capsule", capsuleId: badCap, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: readyCap, connectedAtMs: NOW },
      ],
    );

    const packMap = new Map([["src/fe.ts", folderPack("src/fe.ts", 0.6, "fe-atom")]]);

    // ConnectorRetrieve: throws EmbeddingAdapterError for badCap, succeeds for readyCap.
    const connectorRetrieve: ConnectorRetrieve = (_store, scope): Promise<RetrievalResult> => {
      if (scope.kind === "capsule" && scope.capsuleId === badCap) {
        throw new EmbeddingAdapterError({
          status: 409,
          body: { error: { code: "NO_EMBEDDING", message: "no embedding" } },
        });
      }
      return Promise.resolve({
        references: [connectorReference(readyCap, 77, `doc-from-${readyLabel}`)],
        noEvidence: false,
      });
    };

    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(packMap),
      connectorRetrieve,
      answer: sentinelAnswerer(),
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What is here?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    // Assert — must be 200 (skip, not abort)
    // mutation: reverting Fix 2 makes this 409 instead of 200
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);

    // Folder citations must be present (folder packs must not be discarded)
    // mutation: if Fix 2 reverted, folderPacks are discarded along with the abort
    expect(answer.citations.length).toBeGreaterThan(0);

    // Ready connector citations must be present
    // mutation: if remaining connectors are skipped instead of retrieved, length === 0
    expect(answer.knowledgeCitations.some((kc) => kc.source?.startsWith(`${readyLabel} / `))).toBe(
      true,
    );

    // Skip surfaced in uncertainty for the bad connector
    // mutation: removing the skipped.push() call → no skip uncertainty appears
    const skipEntries = answer.uncertainty.filter((u) => u.kind === "embedding-unavailable");
    expect(skipEntries.length).toBeGreaterThan(0);
  });

  it("all connectors have bad embedding → skip all connectors, still answer from folders", async () => {
    const { capsuleId: badCap1 } = await seedReadyCapsule("Bad Embed 1");
    const { capsuleId: badCap2 } = await seedReadyCapsule("Bad Embed 2");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/fe2.ts"],
      connectedAtMs: NOW,
      root: tempRoot("fe2-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [
        { kind: "capsule", capsuleId: badCap1, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: badCap2, connectedAtMs: NOW },
      ],
    );
    const packMap = new Map([["src/fe2.ts", folderPack("src/fe2.ts", 0.6, "fe2-atom")]]);
    const connectorRetrieve: ConnectorRetrieve = (): Promise<RetrievalResult> => {
      throw new EmbeddingAdapterError({ status: 409, body: {} });
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Folder only?" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve,
        answer: sentinelAnswerer(),
      },
    );

    // Folder still answers even when all connectors are skipped
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations.length).toBeGreaterThan(0);
    expect(answer.knowledgeCitations).toHaveLength(0);
    expect(answer.uncertainty.filter((u) => u.kind === "embedding-unavailable")).toHaveLength(2);
  });
});

// ─── Folder retrieval fans out with bounded concurrency (issue #2147) ─────────
//
// retrieveFolderPacks() must retrieve multiple connected folder scopes concurrently (bounded by
// MAX_FOLDER_RETRIEVAL_CONCURRENCY), mirroring retrieveConnectors() in the same file and
// retrieveAllSources() on the folders-only path. Before the fix, folders were retrieved one at a
// time in a plain sequential loop, so wall-clock folder-retrieval latency scaled linearly with
// folder count whenever the hybrid path was used (any folder+connector mix, or 2+ connectors).

describe("hybrid grounded ask — folder retrieval concurrency", () => {
  it("retrieves multiple folder sources concurrently, not one at a time", async () => {
    const { capsuleId } = await seedReadyCapsule("Concurrency Connector");
    const folders: ChatConnectedScope[] = Array.from({ length: 4 }, (_unused, i) => ({
      kind: "directory" as const,
      relativePaths: [`src/concurrent-${String(i)}.ts`],
      connectedAtMs: NOW,
      root: tempRoot(`concurrent-folder-${String(i)}`),
    }));
    const chatId = makeHybridChat(folders, [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]);

    let inFlight = 0;
    let maxInFlight = 0;
    const retriever: GroundedRetriever = async (input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      const key = input.scope.relativePaths[0] ?? "";
      return {
        pack: folderPack(key, 0.5, `atom-${key}`),
        elapsedMs: 20,
        plan: { state: "ready" } as never,
      };
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "scan concurrently" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: retriever,
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer(),
      },
    );

    // mutation: reverting retrieveFolderPacks to a sequential for-loop → maxInFlight stays at 1
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });
});

// ─── Case 3c: Folder pack-validation failure is skipped, not aborted (Fix 3) ──
//
// When one folder's retrieved pack fails isValidGroundedPack, retrieveFolderPacks()
// must skip that folder and continue — not abort the whole hybrid run.
// Before the fix, return internalError() terminated the entire run.

describe("hybrid grounded ask — folder pack-validation failure is skipped, not aborted", () => {
  it("skips a closed assembler omission failure while retaining connector evidence", async () => {
    const { capsuleId } = await seedReadyCapsule("Assembly Connector");
    const source: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/bad.ts"],
      root: tempRoot("invalid-assembly"),
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([source], [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]);
    const records: ServerDiagnosticRecord[] = [];
    const correlationId = "hybrid-pack-validation-review";
    const result = await handleGroundedAsk(
      {
        ...routeCtx(JSON.stringify({ chatId, content: "Explain connected sources" })),
        correlationId,
      },
      hybridDeps({ diagnostics: { record: (record) => records.push(record) } }),
      undefined,
      undefined,
      {
        folderRetriever: (input) => failInvalidOmissionAssembly(input.scope),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer(),
      },
    );
    expect(result.status).toBe(200);
    const validationRecords = records.filter(
      (record) => record.diagnosticStage === "grounded-pack-validation",
    );
    expect(validationRecords).toHaveLength(1);
    expect(validationRecords[0]).toMatchObject({
      correlationId,
      diagnosticOutcome: "source-skipped",
      diagnosticStage: "grounded-pack-validation",
      sourceIndex: 0,
      originalCode: "CONTEXT_PACK_OMISSIONS_INVALID",
      validatorThrew: true,
    });
    expect(validationRecords[0]).not.toHaveProperty("httpStatus");
    expect(validationRecords[0]?.validationReasons).toContain("omissions-invalid-path");
    expect(validationRecords[0]?.violationCount).toBeGreaterThan(0);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.knowledgeCitations.length).toBeGreaterThan(0);
    expect(answer.uncertainty.some((marker) => marker.kind === "pack-validation-failed")).toBe(
      true,
    );
  });

  it("1 bad-pack folder + 1 healthy folder + 1 connector → 200 with healthy-folder and connector citations, skip in uncertainty", async () => {
    const { capsuleId: capId, label: connLabel } = await seedReadyCapsule("Fix3 Connector");

    const goodFolderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/good.ts"],
      connectedAtMs: NOW,
      root: tempRoot("good-repo"),
    };
    const badFolderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/bad.ts"],
      connectedAtMs: NOW,
      root: tempRoot("bad-repo"),
    };
    const chatId = makeHybridChat(
      [goodFolderScope, badFolderScope],
      [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
    );

    // Good pack for "src/good.ts"; invalid pack (empty stableId) for "src/bad.ts".
    const goodPackMap = new Map<string, ConnectedContextPack>([
      ["src/good.ts", folderPack("src/good.ts", 0.8, "good-atom")],
      ["src/bad.ts", { ...folderPack("src/bad.ts", 0.3, "bad-atom"), stableId: "" }],
    ]);

    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(goodPackMap),
      connectorRetrieve: singleConnectorRetrieve(capId),
      answer: sentinelAnswerer(),
    };

    const records: ServerDiagnosticRecord[] = [];
    const correlationId = "hybrid-pack-validation-review";
    const result = await handleGroundedAsk(
      { ...routeCtx(JSON.stringify({ chatId, content: "What works?" })), correlationId },
      hybridDeps({ diagnostics: { record: (record) => records.push(record) } }),
      undefined,
      undefined,
      hybrid,
    );

    // Must be 200, not 500
    // mutation: reverting Fix 3 (return internalError) makes this 500
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);

    // Good folder citations must be present
    // mutation: if good folder is also dropped, no citations
    expect(answer.citations.some((c) => c.source === "good-repo")).toBe(true);

    // Bad folder must NOT appear in citations
    expect(answer.citations.some((c) => c.source === "bad-repo")).toBe(false);

    // Connector citations must be present
    expect(answer.knowledgeCitations.some((kc) => kc.source?.startsWith(`${connLabel} / `))).toBe(
      true,
    );

    // Skipped folder surfaced in uncertainty
    // mutation: removing skippedFolders from assembleHybridAnswer → no skip uncertainty
    const skipEntries = answer.uncertainty.filter(
      (u) => u.kind === "pack-validation-failed" && u.claim.includes("bad-repo"),
    );
    expect(skipEntries.length).toBeGreaterThan(0);
  });

  it("all folders bad + 1 connector → 200 from connector alone, skips in uncertainty", async () => {
    const { capsuleId: capId, label: connLabel } = await seedReadyCapsule("Fix3 Only Connector");
    const badFolder1: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/b1.ts"],
      connectedAtMs: NOW,
      root: tempRoot("bad1-repo"),
    };
    const badFolder2: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/b2.ts"],
      connectedAtMs: NOW,
      root: tempRoot("bad2-repo"),
    };
    const chatId = makeHybridChat(
      [badFolder1, badFolder2],
      [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
    );

    const badPackMap = new Map<string, ConnectedContextPack>([
      ["src/b1.ts", { ...folderPack("src/b1.ts", 0.5, "b1-atom"), stableId: "" }],
      ["src/b2.ts", { ...folderPack("src/b2.ts", 0.5, "b2-atom"), stableId: "" }],
    ]);

    const records: ServerDiagnosticRecord[] = [];
    const correlationId = "hybrid-pack-validation-review";
    const result = await handleGroundedAsk(
      { ...routeCtx(JSON.stringify({ chatId, content: "Connector only?" })), correlationId },
      hybridDeps({ diagnostics: { record: (record) => records.push(record) } }),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(badPackMap),
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer(),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations).toHaveLength(0);
    expect(answer.knowledgeCitations.some((kc) => kc.source?.startsWith(`${connLabel} / `))).toBe(
      true,
    );
    expect(answer.uncertainty.filter((u) => u.kind === "pack-validation-failed")).toHaveLength(2);
  });
});

// ─── Case 3d: a per-folder EmbeddingAdapterError is skipped (graceful), other errors propagate ──
//
// Mirrors the connector path (Case 3b / retrieveOneConnector): a folder whose embedding adapter is
// unavailable is skipped (reason "embedding-unavailable") so the remaining folders + connectors
// still answer. EVERY OTHER folder error propagates to the boundary for map+redact — ProviderError
// -> 502, generic -> 500, ClarificationNeededError -> 400 — covered by grounded-qa.error-redaction
// .test.ts and the GRD-016 test above. (Silently dropping a folder on a hard error would return a
// misleadingly "complete" answer, so only the recoverable embedding outage is skipped.)

describe("hybrid grounded ask — folder EmbeddingAdapterError is skipped, not aborted", () => {
  it("1 embedding-unavailable folder + 1 healthy folder + 1 connector → 200 with healthy-folder and connector citations, embedding-unavailable in uncertainty", async () => {
    const { capsuleId: capId, label: connLabel } = await seedReadyCapsule("ThrowSkip Connector");

    const goodFolderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/healthy.ts"],
      connectedAtMs: NOW,
      root: tempRoot("healthy-repo"),
    };
    const throwFolderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/throwing.ts"],
      connectedAtMs: NOW,
      root: tempRoot("throwing-repo"),
    };
    const chatId = makeHybridChat(
      [goodFolderScope, throwFolderScope],
      [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
    );

    const packMap = new Map<string, ConnectedContextPack>([
      ["src/healthy.ts", folderPack("src/healthy.ts", 0.8, "healthy-atom")],
    ]);
    // Retriever: succeeds for "src/healthy.ts", throws for "src/throwing.ts".
    const throwingFolderRetriever: GroundedRetriever = (
      input: OrchestratorInput,
    ): Promise<RetrievalOnlyOutput> => {
      const key = input.scope.relativePaths[0] ?? "";
      if (key === "src/throwing.ts") {
        return Promise.reject(
          new EmbeddingAdapterError({
            status: 503,
            body: { error: { code: "EMBEDDING_UNAVAILABLE", message: "embedding adapter down" } },
          }),
        );
      }
      const pack = packMap.get(key);
      if (pack === undefined) return Promise.reject(new Error(`No fixture pack for path: ${key}`));
      return Promise.resolve({ pack, elapsedMs: 9, plan: { state: "ready" } as never });
    };

    const hybrid: HybridSeam = {
      folderRetriever: throwingFolderRetriever,
      connectorRetrieve: singleConnectorRetrieve(capId),
      answer: sentinelAnswerer(),
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What is healthy?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    // Must be 200 — the throwing folder is skipped, not propagated.
    // mutation: removing the try/catch in retrieveFolderPacks → the throw escapes → 500
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);

    // Healthy folder citations must be present (retrieval for that folder succeeded).
    // mutation: if the catch also drops the healthy folder, citations would be empty
    expect(answer.citations.some((c) => c.source === "healthy-repo")).toBe(true);

    // Throwing folder must NOT appear in citations.
    expect(answer.citations.some((c) => c.source === "throwing-repo")).toBe(false);

    // Connector citations must be present (connectors are unaffected by folder errors).
    expect(answer.knowledgeCitations.some((kc) => kc.source?.startsWith(`${connLabel} / `))).toBe(
      true,
    );

    // Skipped folder surfaces in uncertainty as "embedding-unavailable" (same as the connector path).
    // mutation: rethrowing EmbeddingAdapterError instead of skipping → 502/500, no skip entry.
    const skipEntries = answer.uncertainty.filter((u) => u.kind === "embedding-unavailable");
    expect(skipEntries.length).toBeGreaterThan(0);
  });

  it("all folders embedding-unavailable + 1 connector → 200 from connector alone with embedding-unavailable skips", async () => {
    const { capsuleId: capId, label: connLabel } = await seedReadyCapsule(
      "ThrowSkip Only Connector",
    );
    const throwFolder1: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/err1.ts"],
      connectedAtMs: NOW,
      root: tempRoot("err1-repo"),
    };
    const throwFolder2: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/err2.ts"],
      connectedAtMs: NOW,
      root: tempRoot("err2-repo"),
    };
    const chatId = makeHybridChat(
      [throwFolder1, throwFolder2],
      [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
    );

    const alwaysThrowRetriever: GroundedRetriever = (): Promise<RetrievalOnlyOutput> =>
      Promise.reject(
        new EmbeddingAdapterError({
          status: 503,
          body: { error: { code: "EMBEDDING_UNAVAILABLE", message: "embedding adapter down" } },
        }),
      );

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Connector only from throw?" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: alwaysThrowRetriever,
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer(),
      },
    );

    // mutation: reverting the try/catch makes this 500
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations).toHaveLength(0);
    expect(answer.knowledgeCitations.some((kc) => kc.source?.startsWith(`${connLabel} / `))).toBe(
      true,
    );
    expect(answer.uncertainty.filter((u) => u.kind === "embedding-unavailable")).toHaveLength(2);
  });
});

// ─── Case 4a: Folders-only must NOT reach the hybrid branch ──────────────────

describe("AC5 routing — folders-only must not invoke hybrid.answer", () => {
  it("routes a single-folder chat through the connected-context path and never calls hybrid.answer", async () => {
    // Arrange: 1 connectedScope, 0 localKnowledgeScopes.
    // The dispatch at handleGroundedAsk takes the folder branch (connectorCount === 0).
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/app.ts"],
      connectedAtMs: NOW,
      root: tempRoot("myapp"),
    };
    const chatId = makeHybridChat([folderScope], []);

    // A throwing hybrid.answer proves the hybrid branch is never entered.
    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(new Map()),
      answer: throwingHybridAnswerer(),
    };

    // A real runner for the single-folder path — injected via the `runner` param.
    const singlePack = folderPack("src/app.ts", 0.6, "app-atom");
    let singleRunnerInvoked = false;
    const singleRunner: GroundedRunner = (_input: OrchestratorInput) => {
      singleRunnerInvoked = true;
      return Promise.resolve({
        pack: singlePack,
        assistantContent: "folder-only answer",
        elapsedMs: 5,
      });
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What is in app.ts?" })),
      hybridDeps(),
      singleRunner,
      undefined,
      hybrid,
    );

    // Assert: 200 from the connected-context path (hybrid path would throw)
    expect(result.status, JSON.stringify(result.body)).toBe(200);

    // Single-source runner was invoked — confirms the folder path was taken
    // mutation: if the dispatch condition is inverted, singleRunnerInvoked stays false
    expect(singleRunnerInvoked).toBe(true);

    // Result must NOT be a hybrid answer
    // mutation: if hybrid dispatch runs instead, groundingKind would be "hybrid"
    const answer = result.body as GroundedAnswer;
    expect(answer.groundingKind).toBe("connected-context");
  });
});

// ─── Case 4b: Single connector (no folders) routes to local-knowledge, not hybrid ──

function skillRoutingSession(paired: boolean): {
  channel: NonNullable<UiHandlerDeps["codingAppSessionChannel"]>;
  context: (body: string) => RouteContext;
} {
  const registry = createSessionRegistry();
  const session = registry.mint("knowledge-skill-routing");
  return {
    channel: createCodingAppSessionChannel({ registry }),
    context: (body): RouteContext => {
      const ctx = routeCtx(body);
      if (paired) ctx.req.headers.cookie = `${APP_SESSION_COOKIE_NAME}=${session.cookieToken}`;
      return ctx;
    },
  };
}

function assertKnowledgeSkill(
  answer: GroundedAnswer,
  modelPrompts: readonly string[],
  embeddingInputs: readonly string[],
  skillBody: string,
  skillId: string,
  selected: boolean,
): void {
  const synthesis = modelPrompts.filter((prompt) => prompt.includes("Citations:"));
  expect(synthesis.length).toBeGreaterThan(0);
  for (const prompt of synthesis) expect(prompt.split(skillBody)).toHaveLength(selected ? 2 : 1);
  expect(embeddingInputs.some((query) => query.includes(skillBody))).toBe(false);
  expect(answer.promptContext?.protectedSkill?.reference.id).toBe(selected ? skillId : undefined);
}

describe("AC5 routing — single connector must route to handleLocalKnowledgeGroundedAsk", () => {
  it.each([false, true])(
    "routes a single-localKnowledgeScope chat with protected skill %s",
    async (selectedSkill) => {
      const session = skillRoutingSession(selectedSkill);
      // Arrange: exactly 1 connector, 0 folders.
      // handleGroundedAsk dispatches to handleLocalKnowledgeGroundedAsk (folderScopes.length===0 + connectorCount===1).
      const { capsuleId: capId } = await seedReadyCapsule("Solo Docs");
      const chatId = makeHybridChat(
        [],
        [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
      );

      // A throwing hybrid.answer proves the hybrid branch is never entered.
      const hybrid: HybridSeam = {
        answer: throwingHybridAnswerer(),
      };

      // The single-connector path requires a real model port (not injected as a hybrid seam).
      // We provide a full config with the chat model + embedding model so capability resolution passes.
      const embeddingModelId = "text-embedding-3-small"; // matches seedCapsuleWithVectors default
      const adapter = scriptedAdapter();
      const embeddingInputs: string[] = [];
      const modelPrompts: string[] = [];
      const fakeModelPort: ModelPort = {
        call: (request) => {
          const prompt = request.messages.map((message) => message.content).join("\n");
          modelPrompts.push(prompt);
          // As Gemma does: the source's name inside the marker.
          const label = /^\[1\] (.+)$/mu.exec(prompt)?.[1] ?? "";
          return Promise.resolve({
            modelId: CHAT_MODEL,
            content: `Local knowledge answer [1, ${label}].`,
            finishReason: "stop" as const,
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "lk-test",
              promptTokens: 10,
              completionTokens: 5,
              latencyMs: 5,
              costClass: "medium" as const,
            },
          });
        },
      };
      const configuredDeps: UiHandlerDeps = {
        ...hybridDeps({
          evidenceStore: createInMemoryEvidenceStore(),
          localKnowledgeEmbeddingRequest: (request) => {
            embeddingInputs.push(request.input);
            return adapter.request(request);
          },
        }),
        config: {
          providers: [
            {
              modelId: CHAT_MODEL,
              baseUrl: "https://provider.example/v1",
              apiKey: "example-secret-token",
              timeoutMs: 30_000,
              maxRetries: 0,
              retryBaseDelayMs: 500,
            },
            {
              modelId: embeddingModelId,
              baseUrl: "https://provider.example/v1",
              apiKey: "example-secret-token",
              timeoutMs: 30_000,
              maxRetries: 0,
              retryBaseDelayMs: 500,
            },
          ],
          circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
          capabilities: [
            {
              id: CHAT_MODEL,
              kind: "chat",
              contextWindow: 64_000,
              maxOutputTokens: 4_096,
              toolCalling: true,
              structuredOutput: true,
              streaming: true,
              supportsImageInput: false,
              supportsDocumentInput: false,
              workflowEligible: false,
              costClass: "medium",
              latencyClass: "standard",
              throughputHint: "test",
              preferredUseCases: [],
              knownLimitations: [],
            },
          ],
        },
        configPresent: true,
        codingAppSessionChannel: session.channel,
        modelPortFactory: () => fakeModelPort,
      };

      const correctionId = seedGermanContinuity(chatId);
      const originalMessages = store.listMessages(chatId, 500);
      const skillBody = "# Synthetic method\nExplain edge cases before examples. Grüße 😀.\n";
      const skill = store.markdownSkills.import({
        fileName: "method.md",
        contentBase64: Buffer.from(skillBody).toString("base64"),
      });
      if (selectedSkill) store.markdownSkills.select(chatId, skill, 0);
      const followUp = "Erkläre das.";
      const result = await handleGroundedAsk(
        session.context(JSON.stringify({ chatId, content: followUp, modelId: CHAT_MODEL })),
        configuredDeps,
        undefined,
        undefined,
        hybrid,
      );

      // Assert: local-knowledge path returns 200 with groundingKind "local-knowledge"
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const answer = result.body as GroundedAnswer;

      // mutation: if the dispatch condition (folderScopes.length===0 && connectorCount===1) is
      // removed or inverted, the hybrid path is taken and groundingKind would be "hybrid"
      expect(answer.groundingKind).toBe("local-knowledge");

      // Type narrowing confirms we got the right answer shape (throws if wrong groundingKind)
      const lkAnswer = asLocalKnowledge(answer);
      // The named marker is plain and counts as a citation of this source.
      expect(lkAnswer.content).toContain("Local knowledge answer [1].");
      expect(lkAnswer.citations).toHaveLength(1);
      assertKnowledgeSkill(
        answer,
        modelPrompts,
        embeddingInputs,
        skillBody,
        skill.id,
        selectedSkill,
      );
      expect(lkAnswer.contextPack.kind).toBe("local-knowledge");
      expect(embeddingInputs).toContain(
        `${followUp}\nWelche Quellen erklären den Qwen-Ablauf zur Rechnungsextraktion?`,
      );
      expect(modelPrompts.some((prompt) => prompt.includes("60000 EUR"))).toBe(true);
      expect(store.listMessages(chatId, 500).slice(0, 120)).toEqual(originalMessages);
      const firstCheckpoint = loadChatContinuityCheckpoint(
        configuredDeps.evidenceStore,
        chatId,
        store.chatHistoryRevision(chatId),
      );
      expect(firstCheckpoint).toBeUndefined();
      expect(store.readChatContinuityCheckpoint(chatId)).toBeUndefined();
      const repeated = await handleGroundedAsk(
        session.context(
          JSON.stringify({ chatId, content: "Bitte erkläre das nochmal.", modelId: CHAT_MODEL }),
        ),
        configuredDeps,
        undefined,
        undefined,
        hybrid,
      );
      expect(repeated.status, JSON.stringify(repeated.body)).toBe(200);
      expect(store.findMessageById(correctionId)?.content).toContain("60000 EUR");
      const previousRevision = store.chatHistoryRevision(chatId);
      store.createMessage({
        chatId,
        role: "user",
        content: "Verbindliche Korrektur: Das Budget beträgt jetzt 55000 EUR.",
        timestamp: NOW + 1005,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
      expect(store.chatHistoryRevision(chatId)).toBeGreaterThan(previousRevision);
      modelPrompts.length = 0;
      const revised = await handleGroundedAsk(
        session.context(
          JSON.stringify({ chatId, content: "Welches Budget ist gültig?", modelId: CHAT_MODEL }),
        ),
        configuredDeps,
        undefined,
        undefined,
        hybrid,
      );
      expect(revised.status, JSON.stringify(revised.body)).toBe(200);
      expect(modelPrompts.some((prompt) => prompt.includes("55000 EUR"))).toBe(true);
      const revisedPrompt = modelPrompts.find((prompt) => prompt.includes("55000 EUR")) ?? "";
      expect(revisedPrompt.lastIndexOf("55000 EUR")).toBeGreaterThan(
        revisedPrompt.lastIndexOf("60000 EUR"),
      );
      expect(
        loadChatContinuityCheckpoint(
          configuredDeps.evidenceStore,
          chatId,
          store.chatHistoryRevision(chatId),
        ),
      ).toBeUndefined();
    },
  );

  // ADR-0173 D5: local-knowledge-grounded-qa.ts's StoreBackedAnswerGenerator.generate is the real
  // model.call site this dispatch path reaches (no seam bypasses it here, unlike the hybrid tests
  // above) — it must stamp the request's correlation id into GatewayCallRequest.logContext.
  it("threads the request correlation id into the local-knowledge answerer's model gateway call", async () => {
    // The same fixture runs unchanged on clean dev and the candidate: only IDs, time and the
    // external embedding/model ports are deterministic; retrieval/assembly/generation stay real.
    const outputPath = process.env.KEIKO_DATA_ONLY_DIFFERENTIAL_PATH;
    if (outputPath !== undefined) {
      // Paired exports run sequentially; ordinary parallel test runs keep their unique temp root.
      const fixedRoot = join(tmpdir(), "keiko-data-only-4084-differential");
      mkdirSync(fixedRoot);
      rmSync(tmp, { recursive: true, force: true });
      tmp = fixedRoot;
    }
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(NOW);
    dataOnlyDifferential.enabled = true;
    dataOnlyDifferential.serial = 0;
    dataOnlyDifferential.packs = [];
    const { capsuleId: capId } = await seedReadyCapsule("Solo Docs Correlation");
    const chatId = makeHybridChat([], [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }]);
    const hybrid: HybridSeam = { answer: throwingHybridAnswerer() };
    const embeddingModelId = "text-embedding-3-small";
    const adapter = scriptedAdapter();
    const seenRequests: GatewayCallRequest[] = [];
    const seenResponses: NormalizedResponse[] = [];
    const recordingModelPort: ModelPort = {
      call: (request): Promise<NormalizedResponse> => {
        seenRequests.push(request);
        const response: NormalizedResponse = {
          modelId: CHAT_MODEL,
          content: "Local knowledge answer [1].",
          finishReason: "stop" as const,
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "lk-logcontext-test",
            promptTokens: 10,
            completionTokens: 5,
            latencyMs: 5,
            costClass: "medium" as const,
          },
        };
        seenResponses.push(response);
        return Promise.resolve(response);
      },
    };
    const configuredDeps: UiHandlerDeps = {
      ...hybridDeps({ localKnowledgeEmbeddingRequest: adapter.request }),
      config: {
        providers: [
          {
            modelId: CHAT_MODEL,
            baseUrl: "https://provider.example/v1",
            apiKey: "example-secret-token",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
          {
            modelId: embeddingModelId,
            baseUrl: "https://provider.example/v1",
            apiKey: "example-secret-token",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: CHAT_MODEL,
            kind: "chat",
            contextWindow: 64_000,
            maxOutputTokens: 4_096,
            toolCalling: true,
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "test",
            preferredUseCases: [],
            knownLimitations: [],
          },
        ],
      },
      configPresent: true,
      modelPortFactory: () => recordingModelPort,
    };
    const requestCtx: RouteContext = {
      ...routeCtx(JSON.stringify({ chatId, content: "Solo question", modelId: CHAT_MODEL })),
      correlationId: "cid-local-knowledge-000001",
    };

    const result = await handleGroundedAsk(
      requestCtx,
      configuredDeps,
      undefined,
      undefined,
      hybrid,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(seenRequests.length).toBeGreaterThan(0);
    for (const request of seenRequests) {
      expect(request.logContext?.correlationId).toBe("cid-local-knowledge-000001");
    }
    expect(dataOnlyDifferential.packs).toHaveLength(1);
    const answer = asLocalKnowledge(result.body as GroundedAnswer);
    expect(answer.citations).toHaveLength(1);
    expect(seenResponses.map((response) => response.usage)).toEqual([
      {
        requestId: "lk-logcontext-test",
        promptTokens: 10,
        completionTokens: 5,
        latencyMs: 5,
        costClass: "medium",
      },
    ]);
    const observation =
      JSON.stringify({
        packs: dataOnlyDifferential.packs,
        modelRequests: seenRequests,
        modelResponses: seenResponses,
        output: result,
        history: store.listMessages(chatId),
      }) + "\n";
    if (outputPath !== undefined)
      writeFileSync(outputPath, observation, { mode: 0o600, flag: "wx" });
    const baselineDigest = process.env.KEIKO_DATA_ONLY_DIFFERENTIAL_BASELINE_SHA256;
    if (baselineDigest !== undefined)
      expect(createHash("sha256").update(observation).digest("hex")).toBe(baselineDigest);
  });
});

// ─── Case 4c: Configured model reranker over hybrid candidates ────────────────

// The old and replacement indexes share the question vocabulary but have distinct live rows.
const CUTOVER_OLD: EmbeddingModelIdentity = {
  modelId: "text-embedding-3-small",
  provider: "openai",
  vectorDimensions: 1536,
  vectorMetric: "cosine",
};
const CUTOVER_NEW: EmbeddingModelIdentity = {
  ...CUTOVER_OLD,
  modelId: "text-embedding-3-large",
};
const CUTOVER_QUESTION = "What does the handover policy establish?";
const HOLDOVER_WITNESS = "Holdover witness";
const REPLACEMENT_WITNESS = "Replacement witness";

async function seedCutoverPods(
  knowledgeStore: KnowledgeStore,
  count: number,
  identity: EmbeddingModelIdentity = CUTOVER_OLD,
): Promise<readonly KnowledgeCapsuleId[]> {
  const ids: KnowledgeCapsuleId[] = [];
  for (let index = 0; index < count; index += 1) {
    const label = `Handover Pod ${String(index + 1)}`;
    const witness = index === count - 1 ? REPLACEMENT_WITNESS : HOLDOVER_WITNESS;
    const pod = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: label,
      ...seedIds(label),
      documentId: `doc-handover-${String(index)}`,
      identity,
      text: `The handover policy is documented. ${witness} ${String(index + 1)}.`,
      chunkingOptions: { maxTokens: 128, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, pod.capsuleId, "ready");
    ids.push(pod.capsuleId);
  }
  return ids;
}

async function prepareCutover(
  knowledgeStore: KnowledgeStore,
  pods: readonly KnowledgeCapsuleId[],
  target: EmbeddingModelIdentity,
): Promise<void> {
  const moved = pods.at(-1);
  if (moved === undefined) throw new TypeError("Expected a Pod to re-index");
  startEmbeddingMigration(
    knowledgeStore,
    target,
    pods.map((capsuleId) => ({
      capsuleId,
      choice: capsuleId === moved ? "reindex" : "leave",
    })),
  );
  const prepared = await reembedPodIntoShadow(knowledgeStore, moved, {
    adapter: scriptedAdapter({ identity: target }),
    batchSize: 64,
    concurrency: 1,
    now: () => NOW,
    idSource: () => "hybrid-shadow-fixture",
  });
  expect(prepared).toMatchObject({ state: "ready" });
}

function cutoverDeps(rerankRequest?: NonNullable<UiHandlerDeps["rerankRequest"]>): UiHandlerDeps {
  const baseUrl = "https://handover-provider.example.test/v1";
  const config = parseGatewayConfig({
    providers: [CUTOVER_OLD, CUTOVER_NEW].map(({ modelId }) => ({
      modelId,
      baseUrl,
      apiKey: "fixture-embedding-key",
    })),
    groundedAnswers: { ownAssessment: "disabled" },
    ...(rerankRequest === undefined
      ? {}
      : {
          reranker: {
            modelId: "reranker-handover",
            baseUrl,
            apiKey: "fixture-reranker-key",
            timeoutMs: 1000,
          },
        }),
  });
  const old = scriptedAdapter({ identity: CUTOVER_OLD });
  const replacement = scriptedAdapter({ identity: CUTOVER_NEW });
  return hybridDeps({
    config,
    configPresent: true,
    localKnowledgeEmbeddingRequest: (call): Promise<OpenAIEmbeddingOutcome> =>
      (call.modelId === CUTOVER_NEW.modelId ? replacement : old).request(call),
    ...(rerankRequest === undefined ? {} : { rerankRequest }),
  });
}

function askDuringCutover(
  pods: readonly KnowledgeCapsuleId[],
  deps: UiHandlerDeps,
  prompts: string[],
  entailmentStageFactory?: NonNullable<HybridSeam["entailmentStageFactory"]>,
): { readonly chatId: string; readonly pending: ReturnType<typeof handleGroundedAsk> } {
  const chatId = makeHybridChat(
    [],
    pods.map((capsuleId) => ({ kind: "capsule", capsuleId, connectedAtMs: NOW })),
  );
  return {
    chatId,
    pending: handleGroundedAsk(
      {
        ...routeCtx(JSON.stringify({ chatId, content: CUTOVER_QUESTION })),
        correlationId: "hybrid-cutover-fixture",
      },
      deps,
      undefined,
      undefined,
      {
        answer: (_system, user) => {
          prompts.push(user);
          return Promise.resolve("The handover policy is documented [1].");
        },
        ...(entailmentStageFactory === undefined ? {} : { entailmentStageFactory }),
      },
    ),
  };
}

function canonicalCutoverConfig(): NonNullable<UiHandlerDeps["config"]> {
  const config = cutoverDeps().config;
  if (config === undefined) throw new TypeError("Expected fixture embedding configuration");
  return {
    ...config,
    providers: [
      ...config.providers,
      {
        modelId: CHAT_MODEL,
        baseUrl: "https://handover-chat.example.invalid/v1",
        apiKey: "fixture-chat-key",
        timeoutMs: 1000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
      },
    ],
    capabilities: [...(config.capabilities ?? []), createDefaultChatCapability(CHAT_MODEL)],
  };
}

function canonicalCutoverChat(
  chatStore: UiStore,
  knowledgeStore: KnowledgeStore,
  pods: readonly KnowledgeCapsuleId[],
  mode: "scoped" | "hybrid",
): { readonly id: string; readonly projectPath: string } {
  const root = tempRoot(`canonical-${mode}-project`);
  const project = chatStore.createProject(root, "Canonical Chat");
  const chat = chatStore.createChat(project.path, "Cutover confirmation", CHAT_MODEL);
  const scopes: readonly ChatLocalKnowledgeScope[] =
    mode === "scoped"
      ? [
          {
            kind: "capsule-set",
            connectedAtMs: NOW,
            capsuleSetId: createCapsuleSet(knowledgeStore, {
              id: "canonical-cutover-set" as CapsuleSetId,
              displayName: "Handover Set",
              tags: [],
              capsuleIds: pods,
            }).id,
          },
        ]
      : pods.map((capsuleId) => ({ kind: "capsule", capsuleId, connectedAtMs: NOW }));
  return chatStore.updateChat(chat.id, { localKnowledgeScopes: scopes });
}

function withoutEmbeddingProviders(): NonNullable<UiHandlerDeps["config"]> {
  const config = canonicalCutoverConfig();
  return {
    ...config,
    providers: config.providers.filter(({ modelId }) => modelId === CHAT_MODEL),
    capabilities: config.capabilities?.filter(({ id }) => id === CHAT_MODEL),
  };
}

async function seedPodsWithDifferentIndexes(
  knowledgeStore: KnowledgeStore,
): Promise<{ readonly active: KnowledgeCapsuleId; readonly retired: KnowledgeCapsuleId }> {
  adoptActiveCentralEmbedding(knowledgeStore, CUTOVER_OLD);
  const [active] = await seedCutoverPods(knowledgeStore, 1);
  if (active === undefined) throw new TypeError("Expected the active Pod fixture");
  const retired = await seedCapsuleWithVectors(knowledgeStore, {
    displayName: "Retired handover Pod",
    ...seedIds("Retired handover Pod"),
    documentId: "retired-handover-document",
    identity: CUTOVER_NEW,
    text: "The handover policy is documented. Retired foreign evidence.",
    chunkingOptions: { maxTokens: 128, minTokens: 0, overlapTokens: 0 },
  });
  updateCapsuleState(knowledgeStore, retired.capsuleId, "ready");
  return { active, retired: retired.capsuleId };
}

function fixtureGroundedResponse(modelId: string, content: string): NormalizedResponse {
  return {
    modelId,
    content,
    toolCalls: [],
    structuredOutput: null,
    finishReason: "stop",
    usage: {
      requestId: "handover-answer-fixture",
      promptTokens: 1,
      completionTokens: 1,
      latencyMs: 1,
      costClass: "low",
    },
  };
}

it.each([false, true])(
  "ranks the editor retrieval route over more than eight passages (withdrawn: %s)",
  async (withdrawn) => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    try {
      const active: EmbeddingModelIdentity = { ...CUTOVER_OLD, normalization: "l2" };
      adoptActiveCentralEmbedding(knowledgeStore, active);
      const pods = await seedCutoverPods(knowledgeStore, 10, active);
      const set = createCapsuleSet(knowledgeStore, {
        id: "editor-ranking-set" as CapsuleSetId,
        displayName: "Editor Set",
        tags: [],
        capsuleIds: pods,
      });
      const rank = vi.fn<NonNullable<UiHandlerDeps["rerankRequest"]>>((request) => {
        const first = pods[0];
        if (withdrawn && first !== undefined) updateCapsuleState(knowledgeStore, first, "stale");
        return Promise.resolve(
          successfulRerank(request.documents.map((_, index) => index).reverse()),
        );
      });
      const result = await retrieveEditorLocalKnowledge(
        {
          ...cutoverDeps(rank),
          redactor: (value: unknown): unknown =>
            typeof value === "string" ? value.replaceAll("PRIVATE_EDITOR_TERM", "") : value,
        },
        knowledgeStore,
        { kind: "capsule-set", capsuleSetId: set.id, connectedAtMs: NOW },
        `${CUTOVER_QUESTION} PRIVATE_EDITOR_TERM`,
        new AbortController().signal,
        "editor-ranking",
      );
      expect(result.kind).toBe(withdrawn ? "not-ready" : "ok");
      expect(rank).toHaveBeenCalledOnce();
      expect(rank.mock.calls[0]?.[0].documents.length).toBeGreaterThan(8);
      expect(rank.mock.calls[0]?.[0].query.trim()).toBe(CUTOVER_QUESTION);
      if (result.kind === "ok") expect(result.references[0]?.capsuleId).toBe(pods.at(-1));
    } finally {
      knowledgeStore.close();
    }
  },
);

it.each(["local-knowledge/retrieve", "context"] as const)(
  "withholds editor evidence when retrieval spans a cutover for %s",
  async (operation) => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const resume = deferred<undefined>();
    try {
      adoptActiveCentralEmbedding(knowledgeStore, CUTOVER_OLD);
      const pods = await seedCutoverPods(knowledgeStore, 1);
      const [capsuleId] = pods;
      if (capsuleId === undefined) throw new TypeError("Expected a fixture Pod");
      await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
      const diagnostics: ServerDiagnosticRecord[] = [];
      const read = deferred<boolean>();
      connectorReadGate.afterRead = async (result, modelId): Promise<void> => {
        read.resolve(result.references.length > 0 && modelId === CUTOVER_OLD.modelId);
        await resume.promise;
      };
      const pending = retrieveEditorLocalKnowledge(
        {
          ...cutoverDeps(),
          config: canonicalCutoverConfig(),
          diagnostics: { record: (record) => diagnostics.push(record) },
        },
        knowledgeStore,
        { kind: "capsule", capsuleId, connectedAtMs: NOW },
        CUTOVER_QUESTION,
        new AbortController().signal,
        "editor-cutover",
        operation,
      );
      try {
        expect(await Promise.race([read.promise, pending.then(() => false)])).toBe(true);
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
      } finally {
        resume.resolve(undefined);
      }
      expect(await pending).toMatchObject({ kind: "not-ready", reason: "GROUNDING_SCOPE_CHANGED" });
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          operation: `POST /api/editor/${operation}`,
          source: "editor.knowledge.embedding-epoch-changed",
          correlationId: "editor-cutover",
          diagnosticOutcome: operation === "context" ? "routine" : "request-refused",
        }),
      );
      expect(diagnostics.at(-1)?.httpStatus).toBe(operation === "context" ? undefined : 409);
      expect(JSON.stringify(diagnostics)).not.toContain(CUTOVER_QUESTION);
    } finally {
      knowledgeStore.close();
    }
  },
);

it.each(["context", "completion", "test-generation"] as const)(
  "checks editor evidence after reranking for %s",
  async (operation) => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    try {
      adoptActiveCentralEmbedding(knowledgeStore, CUTOVER_OLD);
      const pods = await seedCutoverPods(knowledgeStore, 1);
      const [capsuleId] = pods;
      if (capsuleId === undefined) throw new TypeError("Expected a fixture Pod");
      await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
      const documentPath = "handover.ts";
      writeFileSync(join(tmp, documentPath), "export const handover = true;");
      const diagnostics: ServerDiagnosticRecord[] = [];
      const rank = vi.fn<NonNullable<UiHandlerDeps["rerankRequest"]>>((request) => {
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
        return Promise.resolve(successfulRerank(request.documents.map((_, index) => index)));
      });
      const pending = assembleCodingContext(
        {
          schemaVersion: "1",
          purpose: "completion",
          documentPath,
          queryText: CUTOVER_QUESTION,
          capsuleId,
          symbol: undefined,
          changedFiles: undefined,
          capsuleSetId: undefined,
        },
        {
          deps: {
            ...cutoverDeps(rank),
            diagnostics: { record: (record) => diagnostics.push(record) },
          },
          realRoot: tmp,
          fs: nodeWorkspaceFs,
          signal: new AbortController().signal,
          nowMs: NOW,
          correlationId: "editor-pack-cutover",
          editorOperation: operation,
        },
      );
      await expect(pending).rejects.toMatchObject({ code: "GROUNDING_SCOPE_CHANGED" });
      expect(rank).toHaveBeenCalledOnce();
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          operation: `POST /api/editor/${operation}`,
          source: "editor.knowledge.embedding-epoch-changed",
          correlationId: "editor-pack-cutover",
          diagnosticOutcome: operation === "completion" ? "routine" : "request-refused",
        }),
      );
      expect(diagnostics.at(-1)?.httpStatus).toBe(operation === "completion" ? undefined : 409);
      expect(JSON.stringify(diagnostics)).not.toContain(CUTOVER_QUESTION);
    } finally {
      knowledgeStore.close();
    }
  },
);

it.each([true, false])(
  "editor refuses a reachable foreign Pod with an embedding provider available: %s",
  async (embeddingConfigured) => {
    const searches: unknown[] = [];
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      logSink: {
        write: ({ op, correlationId }) => {
          if (op === "search.knowledge-pod.ranked") searches.push(correlationId);
        },
      },
    });
    try {
      const { active, retired } = await seedPodsWithDifferentIndexes(knowledgeStore);
      const original = cutoverDeps();
      const request = vi.fn(original.localKnowledgeEmbeddingRequest);
      const deps: UiHandlerDeps = {
        ...original,
        config: embeddingConfigured ? canonicalCutoverConfig() : withoutEmbeddingProviders(),
        localKnowledgeEmbeddingRequest: request,
      };
      const signal = new AbortController().signal;
      const scopeFor = (capsuleId: KnowledgeCapsuleId): ChatLocalKnowledgeScope => ({
        kind: "capsule",
        capsuleId,
        connectedAtMs: NOW,
      });
      const refused = await retrieveEditorLocalKnowledge(
        deps,
        knowledgeStore,
        scopeFor(retired),
        CUTOVER_QUESTION,
        signal,
        "editor-search",
      );
      expect(refused).toMatchObject({ kind: "ok", noEvidence: true, references: [] });
      expect(request).not.toHaveBeenCalled();
      const compatible = await retrieveEditorLocalKnowledge(
        deps,
        knowledgeStore,
        scopeFor(active),
        CUTOVER_QUESTION,
        signal,
        "editor-search",
      );
      expect(compatible).toMatchObject({
        kind: "ok",
        noEvidence: false,
        references: [expect.objectContaining({ capsuleId: active })],
      });
      if (!embeddingConfigured) expect(request).not.toHaveBeenCalled();
      expect(searches).toEqual(["editor-search", "editor-search"]);
      // The two editor entry points hand their request's correlation on.
      const log = createBufferedServerLogSink();
      const writer = vi.spyOn(processServerLogSink(), "write").mockImplementation(log.write);
      try {
        const ctx = routeCtx(JSON.stringify({ queryText: CUTOVER_QUESTION, capsuleId: active }));
        await handleEditorLocalKnowledgeRetrieve({ ...ctx, correlationId: "editor-route" }, deps);
        await runLocalKnowledgeProvider(
          {
            deps,
            realRoot: tmp,
            fs: nodeWorkspaceFs,
            signal,
            maxBytesPerExcerpt: 1_000,
            currentTimeMs: () => NOW,
            nowMs: NOW,
            correlationId: "editor-context",
          },
          { queryText: CUTOVER_QUESTION, capsuleId: active, capsuleSetId: undefined },
        );
      } finally {
        writer.mockRestore();
      }
      const ranked = log.events.filter(({ op }) => op === "search.knowledge-pod.ranked");
      expect(ranked.map(({ correlationId }) => correlationId)).toEqual([
        "editor-route",
        "editor-context",
      ]);
    } finally {
      knowledgeStore.close();
    }
  },
);

it.each(["scoped", "hybrid"] as const)(
  "keeps %s Chat keyword citations in the active index when the last embedding provider leaves",
  async (mode) => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    try {
      const { active, retired } = await seedPodsWithDifferentIndexes(knowledgeStore);
      const chat = canonicalCutoverChat(store, knowledgeStore, [active, retired], mode);
      const prompts: string[] = [];
      const original = cutoverDeps();
      const embeddingRequest = vi.fn(original.localKnowledgeEmbeddingRequest);
      const deps: UiHandlerDeps = {
        ...original,
        config: withoutEmbeddingProviders(),
        localKnowledgeEmbeddingRequest: embeddingRequest,
        modelPortFactory: () => ({
          call: (request): Promise<NormalizedResponse> => {
            const prompt = request.messages.at(-1)?.content ?? "";
            prompts.push(prompt);
            return Promise.resolve(
              fixtureGroundedResponse(CHAT_MODEL, "The handover policy is documented [1]."),
            );
          },
        }),
      };
      const result = await handleGroundedAsk(
        routeCtx(
          JSON.stringify({ chatId: chat.id, content: CUTOVER_QUESTION, modelId: CHAT_MODEL }),
        ),
        deps,
      );
      expect(result.status).toBe(200);
      const answer = result.body as GroundedAnswer;
      const body = mode === "hybrid" ? asHybrid(answer) : asLocalKnowledge(answer);
      const citations = body.groundingKind === "hybrid" ? body.knowledgeCitations : body.citations;
      expect(citations.map(({ lineage }) => lineage.capsuleId)).toEqual([active]);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(REPLACEMENT_WITNESS);
      expect(prompts[0]).not.toContain("Retired foreign evidence");
      const refused = body.retrievalActivity?.pods.find(({ podId }) => podId === retired);
      expect(refused?.reasonCodes).toContain("reindex-required");
      expect(embeddingRequest).not.toHaveBeenCalled();
    } finally {
      knowledgeStore.close();
    }
  },
);

function canonicalCutoverRoute(chatId: string, projectPath: string): RouteContext {
  return {
    ...routeCtx(
      JSON.stringify({
        chatId,
        content: CUTOVER_QUESTION,
        modelId: CHAT_MODEL,
        clientTurnId: "canonical-cutover-turn",
        memory: {
          enabled: true,
          mode: "governed-assist",
          budgetTokens: 1200,
          context: {
            userId: "local-operator",
            workspaceId: projectPath,
            projectId: projectPath,
            conversationId: chatId,
          },
        },
      }),
    ),
    correlationId: "canonical-grounded-epoch",
  };
}

it.each(["scoped", "hybrid"] as const)(
  "withholds canonical %s publication after a cutover during final memory enrichment",
  async (mode) => {
    const dbPath = join(tmp, "canonical-ui.db");
    const persistedChat = withMemoryAllowed(createNodeUiStore(dbPath));
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const vault = createMemoryVault({
      memoryDir: tempRoot("canonical-memory"),
      redactString: (value) => value,
    });
    const resume = deferred<undefined>();
    try {
      const pods = await seedCutoverPods(knowledgeStore, 2);
      await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
      const chat = canonicalCutoverChat(persistedChat, knowledgeStore, pods, mode);
      const bufferedLog = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink: bufferedLog, level: "debug" }));
      const synthesisRequests: GatewayCallRequest[] = [];
      const deps: UiHandlerDeps = {
        ...cutoverDeps(),
        config: canonicalCutoverConfig(),
        store: persistedChat,
        uiDbPath: dbPath,
        memoryVault: vault,
        modelPortFactory: () => ({
          call: (request): Promise<NormalizedResponse> => {
            const rewriting =
              request.messages[0]?.content.startsWith("Rewrite broad retrieval questions") === true;
            if (!rewriting) synthesisRequests.push(request);
            return Promise.resolve({
              modelId: CHAT_MODEL,
              content: rewriting ? '{"queries":[]}' : "The handover policy is documented [1].",
              toolCalls: [],
              structuredOutput: null,
              finishReason: "stop",
              usage: {
                requestId: "canonical-epoch-answer",
                promptTokens: 1,
                completionTokens: 1,
                latencyMs: 1,
                costClass: "low",
              },
            });
          },
        }),
      };
      const enrichment = deferred<boolean>();
      memoryDeliveryGate.pause = async (): Promise<void> => {
        enrichment.resolve(true);
        await resume.promise;
      };
      const staged = vi.spyOn(persistedChat, "attachGroundedAnswer");
      const complete = vi.spyOn(persistedChat, "completeChatTurn");
      const pending = handleGroundedAsk(canonicalCutoverRoute(chat.id, chat.projectPath), deps);
      let stagedId: string | undefined;
      try {
        expect(await Promise.race([enrichment.promise, pending.then(() => false)])).toBe(true);
        const firstStage = staged.mock.calls[0];
        expect(firstStage?.[1]).toMatchObject({
          content: "The handover policy is documented [1].",
        });
        expect(firstStage?.[2]?.length).toBeGreaterThan(0);
        stagedId = firstStage?.[0];
        expect(complete).not.toHaveBeenCalled();
        expect(persistedChat.listMessages(chat.id).map((message) => message.role)).toEqual([
          "user",
        ]);
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({
          ok: true,
          movedPodCount: 1,
          leftPodCount: 1,
        });
      } finally {
        resume.resolve(undefined);
      }
      expect(await pending).toMatchObject({
        status: 409,
        body: {
          error: { code: "GROUNDING_SCOPE_CHANGED", correlationId: "canonical-grounded-epoch" },
        },
      });
      expect(complete).not.toHaveBeenCalled();
      expect(synthesisRequests).toHaveLength(1);
      expect(bufferedLog.events.filter((event) => event.op === "chat.response.message")).toEqual(
        [],
      );
      expect(bufferedLog.events).toContainEqual(
        expect.objectContaining({
          op: "chat.send.rejected",
          status: 409,
          correlationId: "canonical-grounded-epoch",
        }),
      );
      const reopened = createNodeUiStore(dbPath);
      try {
        expect(reopened.listMessages(chat.id)).toMatchObject([
          { role: "user", content: CUTOVER_QUESTION },
        ]);
        if (stagedId === undefined) throw new TypeError("Expected a staged answer id");
        expect(reopened.findMessageById(stagedId)).toBeUndefined();
        expect(reopened.findGroundedPreviewCitations(stagedId)).toBeUndefined();
        expect(lookupGroundedTurn(stagedId)).toBeUndefined();
        expect(reopened.memoryLearning?.hasPendingMarkedUser(chat.id)).toBe(false);
      } finally {
        reopened.close();
      }
      // A refused publication must not erase the fact that the model already received evidence.
      expect(pods.flatMap(auditReferenceCountsFor)).toContainEqual(
        expect.objectContaining({ kind: "model-context-sent" }),
      );
    } finally {
      vault.close();
      persistedChat.close();
      knowledgeStore.close();
    }
  },
);

describe("hybrid central embedding cutover (#4821)", () => {
  it("re-acquires every connector after a cutover between retrieval waves", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const resume = deferred<undefined>();
    try {
      const pods = await seedCutoverPods(knowledgeStore, 5);
      await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
      const oldWave = deferred<boolean>();
      const oldEvidence: RetrievalResult[] = [];
      connectorReadGate.afterRead = async (result, modelId): Promise<void> => {
        if (modelId !== CUTOVER_OLD.modelId || oldEvidence.length >= 4) return;
        oldEvidence.push(result);
        if (oldEvidence.length === 4) oldWave.resolve(true);
        await resume.promise;
      };
      const prompts: string[] = [];
      const { pending } = askDuringCutover(pods, cutoverDeps(), prompts);
      try {
        expect(await Promise.race([oldWave.promise, pending.then(() => false)])).toBe(true);
        expect(oldEvidence.map((outcome) => outcome.references.length)).toEqual([1, 1, 1, 1]);
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({
          ok: true,
          movedPodCount: 1,
          leftPodCount: 4,
        });
      } finally {
        resume.resolve(undefined);
      }
      const result = await pending;
      expect(result.status).toBe(200);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(REPLACEMENT_WITNESS);
      expect(prompts[0]).not.toContain(HOLDOVER_WITNESS);
      const answer = asHybrid(result.body as GroundedAnswer);
      expect(
        answer.retrievalActivity?.pods.filter((pod) =>
          pod.reasonCodes.includes("reindex-required"),
        ),
      ).toHaveLength(4);
    } finally {
      knowledgeStore.close();
    }
  });

  it.each(["between scope groups", "before publication"] as const)(
    "refuses a Knowledge tool result after a cutover %s",
    async (when) => {
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      const resume = deferred<undefined>();
      try {
        const pods = await seedCutoverPods(knowledgeStore, 2);
        const [old, next] = pods;
        if (old === undefined || next === undefined)
          throw new TypeError("Expected two fixture Pods");
        const set = createCapsuleSet(knowledgeStore, {
          id: "tool-filtered-pod-set" as CapsuleSetId,
          displayName: "Filtered Pod",
          tags: [],
          capsuleIds: [next],
        });
        const chatId = makeHybridChat(
          [],
          [
            { kind: "capsule", capsuleId: old, connectedAtMs: NOW },
            { kind: "capsule-set", capsuleSetId: set.id, connectedAtMs: NOW },
          ],
        );
        await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
        const firstGroup = deferred<boolean>();
        const seenModels: (string | undefined)[] = [];
        toolGroupGate.afterRead = async (result, modelId): Promise<void> => {
          seenModels.push(modelId);
          if (seenModels.length !== 1) return;
          expect(result.references.map((reference) => reference.capsuleId)).toEqual([old]);
          firstGroup.resolve(true);
          if (when === "between scope groups") await resume.promise;
        };
        const turn = createKnowledgeRetrievalTurn();
        const readout = knowledgeCitationReadout(turn);
        readout.open(1);
        const diagnosticDir = tempRoot("epoch-refusal-log");
        vi.stubEnv("KEIKO_STATE_DIR", diagnosticDir);
        const tool = createKnowledgeRequirementsProvider(cutoverDeps())
          .tools()
          .find(({ name }) => name === "knowledge.documents");
        if (tool === undefined) throw new TypeError("Expected the Knowledge tool");
        let published = false;
        const cutover = (): void => {
          expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
          published = true;
        };
        const pending = tool.execute(
          { view: "retrieve", query: CUTOVER_QUESTION },
          {
            chatId,
            userMessageId: "cutover-group-turn",
            invocationId: "cutover-group-call",
            correlationId: "hybrid-tool-group-cutover",
            signal: new AbortController().signal,
            beforeEffect: (): boolean => {
              if (when === "before publication" && seenModels.length === 2 && !published) cutover();
              return true;
            },
            knowledgeRetrievalTurn: turn,
          },
        );
        if (when === "between scope groups") {
          try {
            expect(await Promise.race([firstGroup.promise, pending.then(() => false)])).toBe(true);
            cutover();
          } finally {
            resume.resolve(undefined);
          }
        }
        const result = await pending;
        expect(published).toBe(true);
        expect(seenModels).toEqual(
          when === "before publication"
            ? [CUTOVER_OLD.modelId, CUTOVER_OLD.modelId]
            : [CUTOVER_OLD.modelId],
        );
        expect(result).toMatchObject({ isError: true, data: { outcome: "failed" } });
        expect(result.data).not.toHaveProperty("items");
        expect(readout.passages().every((passage) => passage === undefined)).toBe(true);
        expect(turn.searches).toBe(0);
        const diagnostics = persistedActivityLogLines(
          readPersistedActivityLog(diagnosticDir),
          "server.diagnostic.failure",
        );
        expect(diagnostics).toHaveLength(1);
        const line = diagnostics[0] ?? "";
        expect(expectRegisteredActivityLogLine("server.diagnostic.failure", line)).toMatchObject({
          level: "warn",
          errorKind: "validation-failed",
          diagnosticOutcome: "request-refused",
          code: "GROUNDING_SCOPE_CHANGED",
          correlationId: "hybrid-tool-group-cutover",
          diagnosticOperation: "knowledge.documents",
        });
        expect(line).not.toContain(CUTOVER_QUESTION);
        expect(line).not.toContain(REPLACEMENT_WITNESS);
      } finally {
        closeFileServerLogSinks();
        vi.unstubAllEnvs();
        knowledgeStore.close();
      }
    },
  );

  it("does not send the next physical TEI batch after the first batch spans a cutover", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const resume = deferred<undefined>();
    try {
      const pods = await seedCutoverPods(knowledgeStore, 2);
      await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
      const chatting = makeHybridChat(
        [],
        pods.map((capsuleId) => ({
          kind: "capsule",
          capsuleId,
          connectedAtMs: NOW,
        })),
      );
      const chat = store.findChatById(chatting);
      if (chat === undefined) throw new TypeError("Expected synthetic Chat");
      const firstBatch = deferred<boolean>();
      const dispatches: number[] = [];
      const rerankRequest: NonNullable<UiHandlerDeps["rerankRequest"]> = (request) =>
        requestLiteLLMRerank({
          ...request,
          api: "tei",
          fetchImpl: async (_url, init): Promise<Response> => {
            if (typeof init?.body !== "string") throw new TypeError("Expected TEI request body");
            const body = JSON.parse(init.body) as { readonly texts: readonly string[] };
            expect(
              body.texts.some((text) => text.includes("The handover policy is documented")),
            ).toBe(true);
            dispatches.push(body.texts.length);
            if (dispatches.length === 1) {
              firstBatch.resolve(true);
              await resume.promise;
            }
            return Response.json(
              body.texts.map((_text, index) => ({ index, score: 1 - index / 32 })),
            );
          },
        });
      const pending = runHybridGroundedAsk({
        chat,
        content: CUTOVER_QUESTION,
        modelId: CHAT_MODEL,
        contextProfile: undefined,
        deps: cutoverDeps(rerankRequest),
        signal: new AbortController().signal,
        answer: throwingHybridAnswerer(),
        connectorRetrieve: (_store, scope): Promise<RetrievalResult> => {
          if (scope.kind !== "capsule") throw new TypeError("Expected capsule scope");
          const offset = scope.capsuleId === pods[0] ? 0 : 20;
          return Promise.resolve({
            noEvidence: false,
            references: Array.from({ length: 20 }, (_, index) => {
              const reference = connectorReference(
                scope.capsuleId,
                offset + index + 1,
                `Passage ${String(offset + index)}`,
              );
              return {
                ...reference,
                citation: {
                  ...reference.citation,
                  documentId: (offset === 0 ? "doc-handover-0" : "doc-handover-1") as DocumentId,
                  characterStart: 0,
                  characterEnd: 40,
                },
              };
            }),
          });
        },
      });
      try {
        expect(await Promise.race([firstBatch.promise, pending.then(() => false)])).toBe(true);
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
      } finally {
        resume.resolve(undefined);
      }
      expect(await pending).toMatchObject({ status: 409 });
      expect(dispatches).toEqual([32]);
    } finally {
      knowledgeStore.close();
    }
  });

  it("does not send another citation judgment after a cutover during the first judgment", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const resume = deferred<undefined>();
    try {
      const pods = await seedCutoverPods(knowledgeStore, 2);
      await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
      const folder = tempRoot("citation-epoch-folder");
      const path = "src/handover-policy.ts";
      const chatting = makeHybridChat(
        [{ kind: "directory", root: folder, relativePaths: [path], connectedAtMs: NOW }],
        pods.map((capsuleId) => ({
          kind: "capsule",
          capsuleId,
          connectedAtMs: NOW,
        })),
      );
      const chat = store.findChatById(chatting);
      if (chat === undefined) throw new TypeError("Expected synthetic Chat");
      const deps = cutoverDeps();
      const config = deps.config;
      if (config === undefined) throw new TypeError("Expected configured embeddings");
      const judge = entailmentGatewayConfig();
      const entered = deferred<boolean>();
      const judgments: GatewayCallRequest[] = [];
      const pending = runHybridGroundedAsk({
        chat,
        content: CUTOVER_QUESTION,
        modelId: ENTAILMENT_MODEL,
        contextProfile: undefined,
        deps: {
          ...deps,
          config: {
            ...config,
            providers: [...config.providers, ...judge.providers],
            capabilities: [...(config.capabilities ?? []), ...(judge.capabilities ?? [])],
          },
          modelPortFactory: () => ({
            call: async (request): Promise<NormalizedResponse> => {
              judgments.push(request);
              if (judgments.length === 1) {
                entered.resolve(true);
                await resume.promise;
              }
              return {
                modelId: ENTAILMENT_MODEL,
                content: '{"verdict":"supported"}',
                toolCalls: [],
                finishReason: "stop",
                structuredOutput: null,
                usage: {
                  requestId: "cutover-judgment",
                  promptTokens: 1,
                  completionTokens: 1,
                  latencyMs: 1,
                  costClass: "low",
                },
              };
            },
          }),
        },
        signal: new AbortController().signal,
        folderRetriever: folderRetrieverFor(
          new Map([[path, folderPack(path, 0.9, "cutover-file", folder)]]),
        ),
        answer: (_system, user) => {
          const marker = /^\[(\d+)\] ### Connector source:/mu.exec(user)?.[1];
          if (marker === undefined) throw new TypeError("Expected numbered Pod evidence");
          return Promise.resolve(
            `The folder records the policy [${path}:1]. The Pod documents it [${marker}].`,
          );
        },
      });
      try {
        expect(await Promise.race([entered.promise, pending.then(() => false)])).toBe(true);
        expect(judgments[0]?.messages.at(-1)?.content).toContain("<ge-excerpt>");
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
      } finally {
        resume.resolve(undefined);
      }
      expect(await pending).toMatchObject({ status: 409 });
      expect(judgments).toHaveLength(1);
      expect(store.listMessages(chatting)).toHaveLength(0);
    } finally {
      knowledgeStore.close();
    }
  });

  it("discards a synthesized answer if the epoch changes before citation judgment settles", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const resume = deferred<undefined>();
    try {
      const pods = await seedCutoverPods(knowledgeStore, 2);
      const entered = deferred<boolean>();
      const prompts: string[] = [];
      const record = vi.fn<NonNullable<UiHandlerDeps["diagnostics"]>["record"]>();
      const { chatId, pending } = askDuringCutover(
        pods,
        { ...cutoverDeps(), diagnostics: { record } },
        prompts,
        () => ({
          evaluate: (): Promise<readonly UncertaintyMarker[]> => Promise.resolve([]),
          evaluateNumeric: (): Promise<readonly UncertaintyMarker[]> => Promise.resolve([]),
          evaluateHybrid: async (): Promise<readonly UncertaintyMarker[]> => {
            entered.resolve(true);
            await resume.promise;
            return [];
          },
        }),
      );
      try {
        expect(await Promise.race([entered.promise, pending.then(() => false)])).toBe(true);
        expect(prompts).toHaveLength(1);
        await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
      } finally {
        resume.resolve(undefined);
      }
      expect(await pending).toMatchObject({
        status: 409,
        body: { error: { code: "GROUNDING_SCOPE_CHANGED" } },
      });
      expect(store.listMessages(chatId).map(({ role }) => role)).toEqual(["user"]);
      const refusal = record.mock.calls
        .map(([event]) => event)
        .find((event) => event.source === "grounded.qa.embedding-epoch-changed");
      expect(refusal).toMatchObject({
        correlationId: "hybrid-cutover-fixture",
        httpStatus: 409,
        diagnosticOutcome: "request-refused",
      });
      expect(JSON.stringify(refusal)).not.toContain(HOLDOVER_WITNESS);
      for (const pod of pods) {
        expect(auditKindsFor(pod).filter((kind) => kind === "retrieval-performed")).toHaveLength(1);
        expect(auditReferenceCountsFor(pod)).toEqual([
          { kind: "answer-context-assembled", referenceCount: 1, citationCount: 1 },
          { kind: "model-context-sent", referenceCount: 1, citationCount: 1, modelId: CHAT_MODEL },
        ]);
      }
    } finally {
      knowledgeStore.close();
    }
  });

  it("retains scoped retrieval and model audit when a held citation judgment refuses publication", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const resume = deferred<undefined>();
    try {
      const pods = await seedCutoverPods(knowledgeStore, 2);
      await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
      const chat = canonicalCutoverChat(store, knowledgeStore, pods, "scoped");
      const config = canonicalCutoverConfig();
      const judge = entailmentGatewayConfig();
      const entered = deferred<boolean>();
      const calls: GatewayCallRequest[] = [];
      const pending = handleGroundedAsk(
        routeCtx(
          JSON.stringify({
            chatId: chat.id,
            content: CUTOVER_QUESTION,
            modelId: ENTAILMENT_MODEL,
          }),
        ),
        {
          ...cutoverDeps(),
          config: {
            ...config,
            providers: [...config.providers, ...judge.providers],
            capabilities: [...(config.capabilities ?? []), ...(judge.capabilities ?? [])],
          },
          modelPortFactory: () => ({
            call: async (request): Promise<NormalizedResponse> => {
              calls.push(request);
              if (request.responseFormat?.type === "json_schema") {
                entered.resolve(true);
                await resume.promise;
                return fixtureGroundedResponse(ENTAILMENT_MODEL, '{"verdict":"supported"}');
              }
              return fixtureGroundedResponse(
                ENTAILMENT_MODEL,
                "The handover policy is documented [1].",
              );
            },
          }),
        },
      );
      try {
        expect(await Promise.race([entered.promise, pending.then(() => false)])).toBe(true);
        expect(calls.at(-1)?.messages.at(-1)?.content).toContain("<ge-excerpt>");
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
      } finally {
        resume.resolve(undefined);
      }
      expect(await pending).toMatchObject({
        status: 409,
        body: { error: { code: "GROUNDING_SCOPE_CHANGED" } },
      });
      expect(calls).toHaveLength(2);
      expect(store.listMessages(chat.id).map(({ role }) => role)).toEqual(["user"]);
      const oldest = pods[0];
      if (oldest === undefined) throw new TypeError("Expected a Pod id");
      expect(auditKindsFor(oldest).filter((kind) => kind === "retrieval-performed")).toHaveLength(
        1,
      );
      expect(auditReferenceCountsFor(oldest)).toEqual([
        { kind: "answer-context-assembled", referenceCount: 1, citationCount: 1 },
        {
          kind: "model-context-sent",
          referenceCount: 1,
          citationCount: 1,
          modelId: ENTAILMENT_MODEL,
        },
      ]);
    } finally {
      knowledgeStore.close();
    }
  });

  it.each(["scoped", "hybrid"] as const)(
    "retains an observed %s provider dispatch when the index changes before the response",
    async (mode) => {
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      const resume = deferred<undefined>();
      try {
        const pods = await seedCutoverPods(knowledgeStore, 2);
        await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
        const chat = canonicalCutoverChat(store, knowledgeStore, pods, mode);
        const dispatched = deferred<boolean>();
        const pending = handleGroundedAsk(
          routeCtx(
            JSON.stringify({
              chatId: chat.id,
              content: CUTOVER_QUESTION,
              modelId: CHAT_MODEL,
            }),
          ),
          {
            ...cutoverDeps(),
            config: canonicalCutoverConfig(),
            modelPortFactory: () => ({
              call: async (request): Promise<NormalizedResponse> => {
                request.refreshAttemptMessages?.(request.messages);
                const grant = request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 20 });
                dispatched.resolve(true);
                await resume.promise;
                const response = fixtureGroundedResponse(
                  CHAT_MODEL,
                  "The handover policy is documented [1].",
                );
                grant?.settle(response.usage, true, "observed");
                return response;
              },
            }),
          },
        );
        try {
          expect(await Promise.race([dispatched.promise, pending.then(() => false)])).toBe(true);
          expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
        } finally {
          resume.resolve(undefined);
        }
        expect(await pending).toMatchObject({
          status: 409,
          body: { error: { code: "GROUNDING_SCOPE_CHANGED" } },
        });
        expect(store.listMessages(chat.id).map(({ role }) => role)).toEqual(["user"]);
        for (const pod of pods) {
          expect(auditKindsFor(pod).filter((kind) => kind === "retrieval-performed")).toHaveLength(
            1,
          );
          expect(auditReferenceCountsFor(pod)).toEqual([
            { kind: "answer-context-assembled", referenceCount: 1, citationCount: 1 },
            {
              kind: "model-context-sent",
              referenceCount: 1,
              citationCount: 1,
              modelId: CHAT_MODEL,
            },
          ]);
        }
      } finally {
        knowledgeStore.close();
      }
    },
  );

  it("checks the epoch again at a deferred physical answer send", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const resume = deferred<undefined>();
    try {
      const pods = await seedCutoverPods(knowledgeStore, 2);
      const chatId = makeHybridChat(
        [],
        pods.map((capsuleId) => ({
          kind: "capsule",
          capsuleId,
          connectedAtMs: NOW,
        })),
      );
      const chat = store.findChatById(chatId);
      if (chat === undefined) throw new TypeError("Expected hybrid Chat");
      const waitingToSend = deferred<boolean>();
      let sends = 0;
      const model: ModelPort = {
        call: async (request): Promise<NormalizedResponse> => {
          expect(request.messages.at(-1)?.content).toContain(HOLDOVER_WITNESS);
          waitingToSend.resolve(true);
          await resume.promise;
          request.refreshAttemptMessages?.(request.messages);
          sends += 1;
          throw new Error("Provider sent stale evidence");
        },
      };
      const pending = runHybridGroundedAsk({
        chat,
        content: CUTOVER_QUESTION,
        modelId: CHAT_MODEL,
        contextProfile: undefined,
        deps: { ...cutoverDeps(), modelPortFactory: () => model },
        signal: new AbortController().signal,
      });
      try {
        expect(await Promise.race([waitingToSend.promise, pending.then(() => false)])).toBe(true);
        await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
        expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({ ok: true });
      } finally {
        resume.resolve(undefined);
      }
      expect(await pending).toMatchObject({ status: 409 });
      expect(sends).toBe(0);
      expect(store.listMessages(chatId)).toHaveLength(0);
      for (const pod of pods) {
        expect(auditKindsFor(pod).filter((kind) => kind === "retrieval-performed")).toHaveLength(1);
        expect(auditReferenceCountsFor(pod)).toEqual([
          { kind: "answer-context-assembled", referenceCount: 1, citationCount: 1 },
        ]);
      }
    } finally {
      knowledgeStore.close();
    }
  });

  it.each([true, false])(
    "blocks preassembled evidence after an ABA cutover when the reranker succeeds: %s",
    async (rerankerSucceeds) => {
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      const resume = deferred<undefined>();
      try {
        const pods = await seedCutoverPods(knowledgeStore, 2);
        const rerankEntered = deferred<boolean>();
        const prompts: string[] = [];
        const { chatId, pending } = askDuringCutover(
          pods,
          cutoverDeps(async (request) => {
            expect(request.documents.join(" ")).toContain(REPLACEMENT_WITNESS);
            rerankEntered.resolve(true);
            await resume.promise;
            return rerankerSucceeds
              ? {
                  ok: true,
                  value: { modelId: request.modelId, results: [{ index: 0, relevanceScore: 0.9 }] },
                }
              : { ok: false, kind: "transport" };
          }),
          prompts,
        );
        try {
          expect(await Promise.race([rerankEntered.promise, pending.then(() => false)])).toBe(true);
          await prepareCutover(knowledgeStore, pods, CUTOVER_NEW);
          expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({
            ok: true,
            active: { modelId: CUTOVER_NEW.modelId },
          });
          await prepareCutover(knowledgeStore, pods, CUTOVER_OLD);
          expect(cutOverEmbeddingMigration(knowledgeStore)).toMatchObject({
            ok: true,
            active: { modelId: CUTOVER_OLD.modelId },
          });
        } finally {
          resume.resolve(undefined);
        }
        const result = await pending;
        expect(prompts).toEqual([]);
        expect(result.status).toBe(409);
        expect(store.listMessages(chatId).map(({ role }) => role)).toEqual(["user"]);
      } finally {
        knowledgeStore.close();
      }
    },
  );
});

describe("hybrid model reranker", () => {
  it("passes the resolved follow-up to real connector retrieval without answer-only memory", async () => {
    const { capsuleId: first } = await seedReadyCapsule("Resolved Query A");
    const { capsuleId: second } = await seedReadyCapsule("Resolved Query B");
    const chatId = makeHybridChat(
      [],
      [first, second].map((capsuleId) => ({
        kind: "capsule" as const,
        capsuleId,
        connectedAtMs: NOW,
      })),
    );
    const chat = store.findChatById(chatId);
    if (chat === undefined) throw new TypeError("Missing chat");
    const embeddingInputs: string[] = [];
    const adapter = scriptedAdapter();
    const config = parseGatewayConfig({
      providers: [
        {
          modelId: "text-embedding-3-small",
          baseUrl: "https://provider.example/v1",
          apiKey: "example-secret-token",
        },
      ],
    });
    const deps = hybridDeps({
      config,
      configPresent: true,
      localKnowledgeEmbeddingRequest: (request) => {
        embeddingInputs.push(request.input);
        return adapter.request(request);
      },
    });
    const retrievalContent = "Erkläre das.\nQwen invoice extraction";
    const result = await runHybridGroundedAsk({
      chat,
      content: "Erkläre das.",
      retrievalContent,
      answerContent: "Erkläre das.\nANSWER_ONLY_PRIVATE_MEMORY",
      modelId: CHAT_MODEL,
      contextProfile: undefined,
      deps,
      signal: new AbortController().signal,
      answer: sentinelAnswerer(),
    });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    // The shared embedding cache coalesces the identical query used by both real connectors.
    expect(embeddingInputs.filter((input) => input === retrievalContent)).toHaveLength(1);
    expect(embeddingInputs).not.toContain("Erkläre das.");
    expect(embeddingInputs.join("\n")).not.toContain("ANSWER_ONLY_PRIVATE_MEMORY");
  });
  it("keeps memory context out of retrieval and reranking while including it in generation", async () => {
    const { capsuleId } = await seedReadyCapsule("Memory Boundary Docs");
    const canonicalQuestion = "Where is the payment handler defined?";
    const memoryMarker = "MEMORY-ONLY-MARKER";
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/memory-boundary.ts"],
      connectedAtMs: NOW,
      root: tempRoot("memory-boundary-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );
    const chat = store.findChatById(chatId);
    if (chat === undefined) throw new Error("expected hybrid chat");
    const retrievalQueries: string[] = [];
    const rerankQueries: string[] = [];
    const answerUsers: string[] = [];
    const baseRetriever = folderRetrieverFor(
      new Map([
        [
          "src/memory-boundary.ts",
          folderPack("src/memory-boundary.ts", 0.5, "memory-boundary-atom"),
        ],
      ]),
    );
    const deps = hybridDeps({
      config: rerankerGatewayConfig(),
      configPresent: true,
      rerankRequest: (request) => {
        rerankQueries.push(request.query);
        return Promise.resolve(successfulRerank([0, 1]));
      },
    });

    const result = await runHybridGroundedAsk({
      chat,
      content: canonicalQuestion,
      answerContent: `${canonicalQuestion}\n\nConversation memory:\n${memoryMarker}`,
      modelId: CHAT_MODEL,
      contextProfile: deps.contextProfile,
      deps,
      signal: new AbortController().signal,
      folderRetriever: async (input) => {
        retrievalQueries.push(input.query.text);
        return await baseRetriever(input);
      },
      connectorRetrieve: singleConnectorRetrieve(capsuleId),
      answer: (_system, user) => {
        answerUsers.push(user);
        return Promise.resolve("Memory-aware hybrid answer [1] [2].");
      },
    });

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(retrievalQueries).toEqual([canonicalQuestion]);
    expect(rerankQueries).toEqual([canonicalQuestion]);
    expect(answerUsers[0]).toContain(memoryMarker);
    expect(retrievalQueries.join(" ")).not.toContain(memoryMarker);
    expect(rerankQueries.join(" ")).not.toContain(memoryMarker);
  });

  it("reorders the preliminary candidate pool before prompt and citation assembly", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Rerank Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/rerank.ts"],
      connectedAtMs: NOW,
      root: tempRoot("rerank-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const packMap = new Map([["src/rerank.ts", folderPack("src/rerank.ts", 0.5, "rerank-atom")]]);
    const seenUsers: string[] = [];

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Rerank the evidence?" })),
      hybridDeps({
        config: rerankerGatewayConfig(),
        configPresent: true,
        rerankRequest: (request) => {
          expect(request.modelId).toBe("qwen3-reranker");
          expect(request.topN).toBe(16);
          expect(request.documents).toHaveLength(2);
          return Promise.resolve(successfulRerank([1, 0]));
        },
      }),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: (_system, user) => {
          seenUsers.push(user);
          return Promise.resolve("Reranked hybrid answer [1] [2].");
        },
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.citations[0]?.marker).toBe(1);
    expect(answer.knowledgeCitations[0]?.marker).toBe("[2]");
    expect((seenUsers[0] ?? "").indexOf("[1] ### Folder source")).toBeLessThan(
      (seenUsers[0] ?? "").indexOf("[2] ### Connector source"),
    );
    expect(answer.contextPack.reranker).toEqual({
      status: "applied",
      mode: "provider-backed",
      candidateCount: 2,
      documentCount: 2,
      keptCount: 2,
      latencyMs: ANY_LATENCY_MS,
    });
    expect(answer.retrievalActivity?.pods[0]?.modes).toContain("reranked");
  });

  it("does not call the configured reranker when connector policy denies external reranking", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Denied Rerank Docs", {
      modelUsePolicy: modelUsePolicyDenying("externalReranking"),
    });
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/rerank-denied.ts"],
      connectedAtMs: NOW,
      root: tempRoot("rerank-denied-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const packMap = new Map([
      ["src/rerank-denied.ts", folderPack("src/rerank-denied.ts", 0.5, "rerank-denied-atom")],
    ]);
    let rerankCalls = 0;

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Should rerank run?" })),
      hybridDeps({
        config: rerankerGatewayConfig(),
        configPresent: true,
        rerankRequest: () => {
          rerankCalls += 1;
          return Promise.resolve(successfulRerank([1, 0]));
        },
      }),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer("Policy-denied rerank fallback answer [1] [2]."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(rerankCalls).toBe(0);
    expect(answer.contextPack.reranker).toEqual({
      status: "denied",
      mode: "local-only",
      candidateCount: 2,
      documentCount: 0,
      keptCount: 2,
      failureKind: "policy-denied",
      latencyMs: 0,
    });
    expect(answer.retrievalActivity?.pods[0]?.reasonCodes).toContain("policy-denied");
  });

  it.each(["timeout", "cancelled"] as const)(
    "falls back to the preliminary order when the configured reranker returns %s",
    async (kind) => {
      const { capsuleId: capId } = await seedReadyCapsule(`Failed Rerank Docs ${kind}`);
      const folderScope: ChatConnectedScope = {
        kind: "directory",
        relativePaths: [`src/rerank-${kind}.ts`],
        connectedAtMs: NOW,
        root: tempRoot(`rerank-${kind}-repo`),
      };
      const connectorScope: ChatLocalKnowledgeScope = {
        kind: "capsule",
        capsuleId: capId,
        connectedAtMs: NOW,
      };
      const chatId = makeHybridChat([folderScope], [connectorScope]);
      const packMap = new Map([
        [`src/rerank-${kind}.ts`, folderPack(`src/rerank-${kind}.ts`, 0.5, `rerank-${kind}-atom`)],
      ]);

      const result = await handleGroundedAsk(
        routeCtx(JSON.stringify({ chatId, content: `Reranker ${kind} fallback?` })),
        hybridDeps({
          config: rerankerGatewayConfig(),
          configPresent: true,
          rerankRequest: () => Promise.resolve({ ok: false, kind }),
        }),
        undefined,
        undefined,
        {
          folderRetriever: folderRetrieverFor(packMap),
          connectorRetrieve: singleConnectorRetrieve(capId),
          answer: sentinelAnswerer("Fallback answer [1] [2]."),
        },
      );

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const answer = asHybrid(result.body as GroundedAnswer);
      expect(answer.knowledgeCitations[0]?.marker).toBe("[1]");
      expect(answer.contextPack.reranker).toEqual({
        status: "unavailable",
        mode: "provider-backed",
        candidateCount: 2,
        documentCount: 2,
        keptCount: 2,
        failureKind: kind,
        latencyMs: ANY_LATENCY_MS,
      });
      expect(answer.retrievalActivity?.pods[0]).toMatchObject({
        state: "degraded",
        reasonCodes: ["searched", "reranker-unavailable"],
      });
    },
  );

  it("falls back with invalid-response diagnostics when reranker response is unusable", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Invalid Rerank Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/rerank-invalid.ts"],
      connectedAtMs: NOW,
      root: tempRoot("rerank-invalid-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const packMap = new Map([
      ["src/rerank-invalid.ts", folderPack("src/rerank-invalid.ts", 0.5, "rerank-invalid-atom")],
    ]);

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Invalid fallback?" })),
      hybridDeps({
        config: rerankerGatewayConfig(),
        configPresent: true,
        rerankRequest: () => Promise.resolve({ ok: false, kind: "invalid-response" }),
      }),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer("Invalid fallback answer [1] [2]."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.contextPack.reranker).toEqual({
      status: "invalid-response",
      mode: "provider-backed",
      candidateCount: 2,
      documentCount: 2,
      keptCount: 2,
      failureKind: "invalid-response",
      latencyMs: ANY_LATENCY_MS,
    });
  });

  // The transport-level invalid-response journey above short-circuits BEFORE applyRerankMapping, so
  // it never proves the mapping rejection reaches the wire. This drives a transport-SUCCESSFUL
  // response whose indices are unusable (duplicate index 0), which is the only way the caller-level
  // "invalid-response" status can originate from the mapping guard itself.
  it("falls back with invalid-response diagnostics for a duplicate-index provider response", async () => {
    const { capsuleId: capId } = await seedReadyCapsule("Duplicate Rerank Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/rerank-duplicate.ts"],
      connectedAtMs: NOW,
      root: tempRoot("rerank-duplicate-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);
    const packMap = new Map([
      ["src/rerank-duplicate.ts", folderPack("src/rerank-duplicate.ts", 0.5, "rerank-dup-atom")],
    ]);

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Duplicate index fallback?" })),
      hybridDeps({
        config: rerankerGatewayConfig(),
        configPresent: true,
        rerankRequest: () => Promise.resolve(successfulRerank([0, 0])),
      }),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer("Duplicate index fallback answer [1] [2]."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    // Fallback selection is the preliminary order, so the connector keeps its pre-rerank marker.
    expect(answer.knowledgeCitations[0]?.marker).toBe("[1]");
    expect(answer.contextPack.reranker).toEqual({
      status: "invalid-response",
      mode: "provider-backed",
      candidateCount: 2,
      documentCount: 2,
      keptCount: 2,
      failureKind: "invalid-response",
      latencyMs: ANY_LATENCY_MS,
    });
  });

  // The empty-pool-and-unconfigured intersection — the ONE state where the two pre-facade
  // implementations disagreed (issue #2567 D5). The shared facade resolves it to the single-scope
  // answer: the configuration check wins, so "not-configured" is reported even with nothing to
  // rerank. This is a deliberate, declared behavior change against the legacy hybrid path, which
  // emitted a bare "disabled" here. See the rationale comment on `rerankSelection`.
  it("reports not-configured with an empty candidate pool on the no-evidence route", async () => {
    const { capsuleId: capA } = await seedReadyCapsule("Empty Pool Rerank A");
    const { capsuleId: capB } = await seedReadyCapsule("Empty Pool Rerank B");
    const chatId = makeHybridChat(
      [],
      [
        { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
      ],
    );
    const connectorRetrieve: ConnectorRetrieve = () =>
      Promise.resolve({ references: [], noEvidence: true, reason: "no-vectors" });

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Anything at all?" })),
      sourceOnlyDeps(hybridDeps()),
      undefined,
      undefined,
      { connectorRetrieve, answer: throwingHybridAnswerer() },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);
    expect(answer.contextPack.reranker).toEqual({
      status: "disabled",
      mode: "none",
      candidateCount: 0,
      documentCount: 0,
      keptCount: 0,
      failureKind: "not-configured",
      latencyMs: 0,
    });
  });
});

// ─── Case 5: RRF anti-dominance — high-rank connector beats low-rank folder ───
//
// A connector ranked 1st among connectors receives the same RRF score as a folder ranked 1st
// among folders: 1/(60+1). Tie-break rule: connector wins. So when both engines produce exactly
// one candidate each, the connector must get marker=1 and the folder must get marker=2.
// Dropping the tiebreak rule would swap them and fail the marker assertions.

describe("RRF anti-dominance — connector selected above folder at equal fused score", () => {
  it("assigns marker=1 to the connector and marker=2 to the folder when both rank 1st in their engine", async () => {
    // Arrange: folder score=0.5 (rank 1 among folders); connector score=0.5 (rank 1 among connectors).
    // Both get RRF score 1/(60+1). Tie-break: connector wins → connector marker=1, folder marker=2.
    const { capsuleId: capId, label: connectorLabel } = await seedReadyCapsule("Tie Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/tie.ts"],
      connectedAtMs: NOW,
      root: tempRoot("tie-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);

    const packMap = new Map([["src/tie.ts", folderPack("src/tie.ts", 0.5, "tie-atom")]]);
    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(packMap),
      connectorRetrieve: singleConnectorRetrieve(capId),
      answer: sentinelAnswerer(),
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Tie question?" })),
      hybridDeps(),
      undefined,
      undefined,
      hybrid,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);

    // Connector citation uses marker [1] (wins the tiebreak)
    // mutation: swapping connector/folder tiebreak → connector gets [2] and this fails
    expect(answer.knowledgeCitations.length).toBeGreaterThan(0);
    expect(answer.knowledgeCitations[0]?.marker).toBe("[1]");

    // Folder citation uses marker 2 (loses the tiebreak)
    // mutation: swapping connector/folder tiebreak → folder gets marker=1 and this fails
    expect(answer.citations.length).toBeGreaterThan(0);
    expect(answer.citations[0]?.marker).toBe(2);

    // Both citation arrays still non-empty and source-tagged — the shared budget keeps both
    expect(answer.citations[0]?.source).toBe("tie-repo");
    expect(answer.knowledgeCitations[0]?.source?.startsWith(`${connectorLabel} / `)).toBe(true);
  });
});

// ─── Case 6: Shared byte budget excludes oversized evidence ───────────────────
//
// When hybridMaxExcerptBytes is smaller than every candidate's redacted excerpt, every candidate is
// excluded and the route returns a deterministic no-evidence answer without calling the model. This
// proves the shared byte budget governs BOTH engines and has no single-candidate floor.

describe("shared byte budget — oversized evidence fails closed", () => {
  it("returns no evidence when every candidate exceeds the shared byte budget", async () => {
    // Arrange: folder excerpt = "evidence for src/big.ts" (23 bytes).
    // Set hybridMaxExcerptBytes=10 via config.grounding so neither the folder excerpt nor the
    // connector excerpt fits. hybridMaxCandidates=2 so the byte budget alone gates both out.
    const { capsuleId: capId } = await seedReadyCapsule("Budget Docs");
    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/big.ts"],
      connectedAtMs: NOW,
      root: tempRoot("budget-repo"),
    };
    const connectorScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: capId,
      connectedAtMs: NOW,
    };
    const chatId = makeHybridChat([folderScope], [connectorScope]);

    const packMap = new Map([["src/big.ts", folderPack("src/big.ts", 0.5, "big-atom")]]);
    // Config with a tight byte budget: connector (0 bytes) fits; folder (23 bytes) does not.
    const budgetDeps = hybridDeps({
      config: {
        providers: [],
        groundedAnswers: { ownAssessment: "disabled" },
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        grounding: {
          maxConnectedSources: 16,
          maxLocalKnowledgeSources: 16,
          maxPromptReferences: 8,
          maxExcerptChars: 900,
          referenceBudget: 10,
          hybridMaxCandidates: 2,
          hybridMaxExcerptBytes: 10,
        },
      },
      configPresent: true,
    });
    const answererCalls = { count: 0 };
    const hybrid: HybridSeam = {
      folderRetriever: folderRetrieverFor(packMap),
      connectorRetrieve: singleConnectorRetrieve(capId),
      answer: sentinelAnswerer(undefined, answererCalls),
    };

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Budget question?" })),
      budgetDeps,
      undefined,
      undefined,
      hybrid,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = asHybrid(result.body as GroundedAnswer);

    expect(answer.content).toBe("No matching evidence was found for this search.");
    expect(answer.citations).toHaveLength(0);
    expect(answer.knowledgeCitations).toHaveLength(0);
    expect(answer.uncertainty.some((u) => u.kind === "no-evidence")).toBe(true);
    expect(answererCalls.count).toBe(0);

    // referencesUsed ≤ referenceBudget invariant holds even under a tight budget
    expect(answer.contextPack.knowledge.referencesUsed).toBeLessThanOrEqual(
      answer.contextPack.knowledge.referenceBudget,
    );
  });
});

// ─── Case 7: Ask-path source cap (defense-in-depth, #963) ────────────────────
//
// A chat row with more sources than maxConnectedSources / maxLocalKnowledgeSources (e.g. legacy
// Altbestand after operator lowered the limit, or a direct DB edit) must be capped in the ask path
// before any retrieval loop. These tests verify:
//   (a) Folder scopes beyond maxConnectedSources are never explored.
//   (b) Connector scopes beyond maxLocalKnowledgeSources are never retrieved.
//   (c) At-limit counts pass through unmodified (no regression for normal chats).
//   (d) Over-cap sources produce "source-skipped" uncertainty entries.

describe("ask-path source cap — folders capped at maxConnectedSources", () => {
  it("explores only limit-many folder scopes when the chat carries more than maxConnectedSources", async () => {
    // Arrange: limit=2 folders; chat carries 3. Only the first 2 should be retrieved.
    const { capsuleId: capId } = await seedReadyCapsule("Cap Folder Connector");

    const folderA: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/a.ts"],
      connectedAtMs: NOW,
      root: tempRoot("cap-a"),
    };
    const folderB: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/b.ts"],
      connectedAtMs: NOW,
      root: tempRoot("cap-b"),
    };
    const folderC: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/c.ts"],
      connectedAtMs: NOW,
      root: tempRoot("cap-c"),
    };
    const chatId = makeHybridChat(
      [folderA, folderB, folderC],
      [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
    );

    // Track which pack keys the retriever was asked for
    const retrievedKeys: string[] = [];
    const packMap = new Map([
      ["src/a.ts", folderPack("src/a.ts", 0.9, "a-atom")],
      ["src/b.ts", folderPack("src/b.ts", 0.8, "b-atom")],
      ["src/c.ts", folderPack("src/c.ts", 0.7, "c-atom")],
    ]);
    const trackingRetriever: GroundedRetriever = (input: OrchestratorInput) => {
      const key = input.scope.relativePaths[0] ?? "";
      retrievedKeys.push(key);
      const pack = packMap.get(key);
      if (pack === undefined) throw new Error(`No fixture pack for path: ${key}`);
      return Promise.resolve({ pack, elapsedMs: 5, plan: { state: "ready" } as never });
    };

    // Set maxConnectedSources=2 via config.grounding
    const capDeps = hybridDeps({
      config: {
        providers: [],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        grounding: {
          maxConnectedSources: 2,
          maxLocalKnowledgeSources: 16,
          maxPromptReferences: 8,
          maxExcerptChars: 900,
          referenceBudget: 10,
          hybridMaxCandidates: 20,
          hybridMaxExcerptBytes: 100_000,
        },
      },
      configPresent: true,
    });

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What are a, b, c?" })),
      capDeps,
      undefined,
      undefined,
      {
        folderRetriever: trackingRetriever,
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer(),
      },
    );

    // Assert
    expect(result.status, JSON.stringify(result.body)).toBe(200);

    // Only folder A and B were explored — folder C is beyond the cap of 2
    // mutation: removing the slice → retrievedKeys would contain "src/c.ts"
    expect(retrievedKeys).toEqual(["src/a.ts", "src/b.ts"]);
    expect(retrievedKeys).not.toContain("src/c.ts");

    // The over-cap folder must appear as a "source-skipped" uncertainty entry
    // mutation: removing overCapFolderSkipped merging → no source-skipped entry for cap-c
    const answer = result.body as { uncertainty?: readonly { kind: string }[] };
    const skipped = (answer.uncertainty ?? []).filter((u) => u.kind === "source-skipped");
    expect(skipped.length).toBeGreaterThanOrEqual(1);
  });

  it("passes through exactly limit-many folder scopes unmodified (no regression at limit)", async () => {
    // Arrange: limit=2 folders; chat carries exactly 2. Both should be retrieved.
    const { capsuleId: capId } = await seedReadyCapsule("At Limit Connector");

    const folderA: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/at-a.ts"],
      connectedAtMs: NOW,
      root: tempRoot("at-limit-a"),
    };
    const folderB: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/at-b.ts"],
      connectedAtMs: NOW,
      root: tempRoot("at-limit-b"),
    };
    const chatId = makeHybridChat(
      [folderA, folderB],
      [{ kind: "capsule", capsuleId: capId, connectedAtMs: NOW }],
    );

    const retrievedKeys: string[] = [];
    const packMap = new Map([
      ["src/at-a.ts", folderPack("src/at-a.ts", 0.9, "at-a-atom")],
      ["src/at-b.ts", folderPack("src/at-b.ts", 0.8, "at-b-atom")],
    ]);
    const trackingRetriever: GroundedRetriever = (input: OrchestratorInput) => {
      const key = input.scope.relativePaths[0] ?? "";
      retrievedKeys.push(key);
      const pack = packMap.get(key);
      if (pack === undefined) throw new Error(`No fixture pack for path: ${key}`);
      return Promise.resolve({ pack, elapsedMs: 5, plan: { state: "ready" } as never });
    };

    const capDeps = hybridDeps({
      config: {
        providers: [],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        grounding: {
          maxConnectedSources: 2,
          maxLocalKnowledgeSources: 16,
          maxPromptReferences: 8,
          maxExcerptChars: 900,
          referenceBudget: 10,
          hybridMaxCandidates: 20,
          hybridMaxExcerptBytes: 100_000,
        },
      },
      configPresent: true,
    });

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "At limit?" })),
      capDeps,
      undefined,
      undefined,
      {
        folderRetriever: trackingRetriever,
        connectorRetrieve: singleConnectorRetrieve(capId),
        answer: sentinelAnswerer(),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);

    // Both folders retrieved — no over-cap pruning at exactly the limit
    // mutation: off-by-one in the slice → one folder would be dropped
    expect(retrievedKeys).toEqual(["src/at-a.ts", "src/at-b.ts"]);
  });
});

describe("ask-path source cap — connectors capped at maxLocalKnowledgeSources", () => {
  it("retrieves only limit-many connectors when the chat carries more than maxLocalKnowledgeSources", async () => {
    // Arrange: limit=2 connectors; chat carries 3. Only the first 2 should be retrieved.
    const { capsuleId: capA, label: labelA } = await seedReadyCapsule("Cap Con A");
    const { capsuleId: capB, label: labelB } = await seedReadyCapsule("Cap Con B");
    const { capsuleId: capC } = await seedReadyCapsule("Cap Con C");

    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/cap-con.ts"],
      connectedAtMs: NOW,
      root: tempRoot("cap-con-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [
        { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capC, connectedAtMs: NOW },
      ],
    );

    const packMap = new Map([
      ["src/cap-con.ts", folderPack("src/cap-con.ts", 0.5, "cap-con-atom")],
    ]);

    // Track which capsules were retrieved
    const retrievedCapsules: string[] = [];
    const trackingConnectorRetrieve: ConnectorRetrieve = (
      _store,
      scope,
    ): Promise<RetrievalResult> => {
      const cid = scope.kind === "capsule" ? String(scope.capsuleId) : "?";
      retrievedCapsules.push(cid);
      return Promise.resolve({
        references: [
          connectorReference(
            scope.kind === "capsule" ? scope.capsuleId : capA,
            1,
            `doc-from-${cid}`,
          ),
        ],
        noEvidence: false,
      });
    };

    const capDeps = hybridDeps({
      config: {
        providers: [],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        grounding: {
          maxConnectedSources: 16,
          maxLocalKnowledgeSources: 2,
          maxPromptReferences: 8,
          maxExcerptChars: 900,
          referenceBudget: 10,
          hybridMaxCandidates: 20,
          hybridMaxExcerptBytes: 100_000,
        },
      },
      configPresent: true,
    });

    // Act
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "What do A, B, C say?" })),
      capDeps,
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: trackingConnectorRetrieve,
        answer: sentinelAnswerer("Capped connector answer [1] [2] [3]."),
      },
    );

    // Assert
    expect(result.status, JSON.stringify(result.body)).toBe(200);

    // Capsule C must NOT have been retrieved — it is beyond the connector cap of 2
    // mutation: removing the connector slice → capC would appear in retrievedCapsules
    expect(retrievedCapsules).not.toContain(String(capC));
    expect(retrievedCapsules).toHaveLength(2);

    // Both A and B citations present; C must not appear
    const answer = result.body as HybridGroundedAnswer;
    const kciLabels = answer.knowledgeCitations.map((kc) => kc.source ?? "");
    expect(kciLabels.some((l) => l.startsWith(`${labelA} / `))).toBe(true);
    expect(kciLabels.some((l) => l.startsWith(`${labelB} / `))).toBe(true);
    expect(kciLabels.some((l) => l.includes("Cap Con C"))).toBe(false);

    // Over-cap connector must appear as a "source-skipped" uncertainty entry
    // mutation: removing overCapConnectorSkipped merging → no source-skipped entry for connector-2
    const skipped = answer.uncertainty.filter((u) => u.kind === "source-skipped");
    expect(skipped.length).toBeGreaterThanOrEqual(1);
  });

  it("passes through exactly limit-many connectors unmodified (no regression at limit)", async () => {
    // Arrange: limit=2 connectors; chat carries exactly 2. Both should be retrieved.
    const { capsuleId: capA, label: labelA } = await seedReadyCapsule("At Lim Con A");
    const { capsuleId: capB, label: labelB } = await seedReadyCapsule("At Lim Con B");

    const folderScope: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/at-lim.ts"],
      connectedAtMs: NOW,
      root: tempRoot("at-lim-repo"),
    };
    const chatId = makeHybridChat(
      [folderScope],
      [
        { kind: "capsule", capsuleId: capA, connectedAtMs: NOW },
        { kind: "capsule", capsuleId: capB, connectedAtMs: NOW },
      ],
    );

    const packMap = new Map([["src/at-lim.ts", folderPack("src/at-lim.ts", 0.5, "at-lim-atom")]]);
    const retrievedCapsules: string[] = [];
    const trackingConnectorRetrieve: ConnectorRetrieve = (
      _store,
      scope,
    ): Promise<RetrievalResult> => {
      const cid = scope.kind === "capsule" ? String(scope.capsuleId) : "?";
      retrievedCapsules.push(cid);
      return Promise.resolve({
        references: [
          connectorReference(
            scope.kind === "capsule" ? scope.capsuleId : capA,
            1,
            `doc-from-${cid}`,
          ),
        ],
        noEvidence: false,
      });
    };

    const capDeps = hybridDeps({
      config: {
        providers: [],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        grounding: {
          maxConnectedSources: 16,
          maxLocalKnowledgeSources: 2,
          maxPromptReferences: 8,
          maxExcerptChars: 900,
          referenceBudget: 10,
          hybridMaxCandidates: 20,
          hybridMaxExcerptBytes: 100_000,
        },
      },
      configPresent: true,
    });

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "At connector limit?" })),
      capDeps,
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: trackingConnectorRetrieve,
        answer: sentinelAnswerer("At-limit connector answer [1] [2] [3]."),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);

    // Both connectors retrieved — no over-cap pruning at exactly the limit
    // mutation: off-by-one in the slice → one connector dropped
    expect(retrievedCapsules).toHaveLength(2);
    const answer = result.body as HybridGroundedAnswer;
    const kciLabels = answer.knowledgeCitations.map((kc) => kc.source ?? "");
    expect(kciLabels.some((l) => l.startsWith(`${labelA} / `))).toBe(true);
    expect(kciLabels.some((l) => l.startsWith(`${labelB} / `))).toBe(true);
  });
});

describe("ask-path source cap — combined folder and connector total", () => {
  it("retrieves only the combined cap when a persisted chat carries 10 folders and 10 connectors", async () => {
    const seededCapsules: { readonly capsuleId: KnowledgeCapsuleId; readonly label: string }[] = [];
    for (let index = 0; index < 10; index += 1) {
      seededCapsules.push(await seedReadyCapsule(`Combined Cap ${String(index)}`));
    }
    const folders: ChatConnectedScope[] = Array.from({ length: 10 }, (_unused, index) => ({
      kind: "directory",
      relativePaths: [`src/combined-${String(index)}.ts`],
      connectedAtMs: NOW + index,
      root: tempRoot(`combined-folder-${String(index)}`),
    }));
    const connectors: ChatLocalKnowledgeScope[] = seededCapsules.map((seeded, index) => ({
      kind: "capsule",
      capsuleId: seeded.capsuleId,
      connectedAtMs: NOW + 10 + index,
    }));
    const project = store.createProject(tmp, "combined-cap-legacy");
    const chat = store.createChat(project.path, "Combined cap legacy", CHAT_MODEL);
    const legacyLimits = { maxConnectedSources: 20, maxLocalKnowledgeSources: 20 };
    store.updateChat(chat.id, { connectedScopes: folders }, legacyLimits);
    store.updateChat(chat.id, { localKnowledgeScopes: connectors }, legacyLimits);
    const chatId = chat.id;

    const retrievedFolders: string[] = [];
    const packMap = new Map(
      folders.map((folder, index) => [
        folder.relativePaths[0] ?? "",
        folderPack(folder.relativePaths[0] ?? "", 0.9 - index / 100, `combined-${String(index)}`),
      ]),
    );
    const trackingRetriever: GroundedRetriever = (input: OrchestratorInput) => {
      const key = input.scope.relativePaths[0] ?? "";
      retrievedFolders.push(key);
      const pack = packMap.get(key);
      if (pack === undefined) throw new Error(`No fixture pack for path: ${key}`);
      return Promise.resolve({ pack, elapsedMs: 5, plan: { state: "ready" } as never });
    };

    const retrievedConnectors: string[] = [];
    const trackingConnectorRetrieve: ConnectorRetrieve = (
      _store,
      scope,
    ): Promise<RetrievalResult> => {
      if (scope.kind !== "capsule") {
        return Promise.resolve({ references: [], noEvidence: true, reason: "no-scope" });
      }
      retrievedConnectors.push(String(scope.capsuleId));
      return Promise.resolve({
        references: [connectorReference(scope.capsuleId, 1, `doc-${String(scope.capsuleId)}`)],
        noEvidence: false,
      });
    };

    const capDeps = hybridDeps({
      config: {
        providers: [],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        grounding: {
          maxConnectedSources: 16,
          maxLocalKnowledgeSources: 16,
          maxPromptReferences: 8,
          maxExcerptChars: 900,
          referenceBudget: 10,
          hybridMaxCandidates: 24,
          hybridMaxExcerptBytes: 100_000,
        },
      },
      configPresent: true,
    });

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "Combined cap?" })),
      capDeps,
      undefined,
      undefined,
      {
        folderRetriever: trackingRetriever,
        connectorRetrieve: trackingConnectorRetrieve,
        answer: sentinelAnswerer(),
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(retrievedFolders).toHaveLength(10);
    expect(retrievedConnectors).toHaveLength(6);
    expect(retrievedFolders.length + retrievedConnectors.length).toBe(16);
    expect(retrievedConnectors).not.toContain(String(seededCapsules[6]?.capsuleId));

    const answer = asHybrid(result.body as GroundedAnswer);
    const skipped = answer.uncertainty.filter((u) => u.kind === "source-skipped");
    expect(skipped).toHaveLength(4);
    expect(answer.contextPack.folderSourceCount).toBe(10);
    expect(answer.contextPack.connectorSourceCount).toBe(10);
  });
});

// ─── Pure helpers — connector candidate budget (perf follow-up to #2147) ──────
//
// connectorRetrievalTopK/connectorQuery: per-connector topK must shrink as connector count grows,
// mirroring splitExplorationBudget on the folder side, so raw candidate volume no longer scales as
// numConnectors * a fixed topK (previously up to maxLocalKnowledgeSources * 100). Before this fix,
// connectorQuery always returned LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES regardless of connector count.
//
// estimateConnectorExcerptBytes: a cheap, DB-free length proxy so rerankAndSelect's byte-budget
// truncation runs BEFORE any excerpt is decrypted — the second, independent latency contributor
// flagged alongside #2147's folder-concurrency fix (PR #2162).

describe("connectorRetrievalTopK", () => {
  it("returns the full candidate budget for 0 or 1 connector (no split needed)", () => {
    expect(connectorRetrievalTopK(0)).toBe(100);
    expect(connectorRetrievalTopK(1)).toBe(100);
  });

  it("divides the shared candidate budget evenly across connectors", () => {
    // mutation: returning a fixed topK regardless of connectorScopeCount
    expect(connectorRetrievalTopK(2)).toBe(50);
    expect(connectorRetrievalTopK(4)).toBe(25);
    expect(connectorRetrievalTopK(5)).toBe(20);
  });

  it("never drops below the floor even with a large connector count", () => {
    // mutation: removing Math.max(floor, share) → 100/16=6, well below a useful per-source minimum
    expect(connectorRetrievalTopK(16)).toBe(15);
    expect(connectorRetrievalTopK(100)).toBe(15);
  });
});

describe("connectorQuery", () => {
  const capsuleScope: ChatLocalKnowledgeScope = {
    kind: "capsule",
    capsuleId: "cap-x" as KnowledgeCapsuleId,
    connectedAtMs: NOW,
  };

  it("plumbs connectorRetrievalTopK(connectorScopeCount) into topK", () => {
    // mutation: hardcoding topK to LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES regardless of count
    expect(connectorQuery(capsuleScope, "q", 1).topK).toBe(100);
    expect(connectorQuery(capsuleScope, "q", 5).topK).toBe(20);
    expect(connectorQuery(capsuleScope, "q", 16).topK).toBe(15);
  });

  it("passes the question text through unmodified and tags the capsule scope", () => {
    const query = connectorQuery(capsuleScope, "What changed?", 3);
    expect(query.text).toBe("What changed?");
    expect(query).toMatchObject({ capsuleId: "cap-x" });
  });
});

describe("estimateConnectorExcerptBytes", () => {
  function referenceWithOffsets(
    characterStart: number | undefined,
    characterEnd: number | undefined,
  ): RetrievalReference {
    return {
      chunkId: "chunk-1" as ChunkId,
      capsuleId: "cap-x" as KnowledgeCapsuleId,
      score: 0.5,
      citation: {
        documentId: "doc-1" as DocumentId,
        capsuleId: "cap-x" as KnowledgeCapsuleId,
        sourceId: "src-1" as KnowledgeSourceId,
        chunkId: "chunk-1" as ChunkId,
        safeDisplayName: "doc-1",
        ...(characterStart === undefined ? {} : { characterStart }),
        ...(characterEnd === undefined ? {} : { characterEnd }),
      },
    };
  }

  it("estimates the char span length, capped at maxExcerptChars — with NO store parameter at all", () => {
    // The absence of a `store` parameter on this function's signature IS the guarantee: it is
    // structurally impossible for this estimate to reach the database.
    expect(estimateConnectorExcerptBytes(referenceWithOffsets(100, 150), 900)).toBe(50);
  });

  it("caps the estimate at maxExcerptChars for a span longer than the excerpt cap", () => {
    expect(estimateConnectorExcerptBytes(referenceWithOffsets(0, 5000), 900)).toBe(900);
  });

  it("returns undefined when the citation carries no character span", () => {
    // mutation: falling back to maxExcerptChars here would silently misestimate the no-offset case
    // (e.g. table/JSON-pointer citations) that connectorRerankInput falls back to eager hydration for
    expect(
      estimateConnectorExcerptBytes(referenceWithOffsets(undefined, undefined), 900),
    ).toBeUndefined();
    expect(estimateConnectorExcerptBytes(referenceWithOffsets(10, undefined), 900)).toBeUndefined();
  });

  it("never returns a negative estimate for a malformed (end < start) span", () => {
    expect(estimateConnectorExcerptBytes(referenceWithOffsets(500, 100), 900)).toBe(0);
  });
});

// ─── KEIKO-0174 + KEIKO-0237 (#2901) ─────────────────────────────────────────
//
// Two integration-level assertions the hybrid path was missing:
//
// - KEIKO-0174: retrieveFolderPacks called `splitExplorationBudget(base, n)` (singular), which
//   returned the FIRST slice of an equal split and reused it for every folder — every folder got
//   the same rich share, breaking the documented "sum of every budget dimension equals the base
//   cap" invariant. The fix uses the plural, per-folder form.
//
// - KEIKO-0237: hybrid entailment forwards folder packs to the judge. The wiring test covers the
//   helper in isolation; that says nothing about which packs the real hybrid call site hands over.
//   The entailmentStageFactory seam lets a test capture the actual argument.

describe("hybrid folder budgets stay within the base cap (KEIKO-0174)", () => {
  it("sums each dimension across folders to at most DEFAULT_EXPLORATION_BUDGET", async () => {
    const { capsuleId } = await seedReadyCapsule("Budget-Sum Connector");
    const folders: ChatConnectedScope[] = Array.from({ length: 3 }, (_unused, i) => ({
      kind: "directory" as const,
      relativePaths: [`src/budget-${String(i)}.ts`],
      connectedAtMs: NOW,
      root: tempRoot(`budget-folder-${String(i)}`),
    }));
    const chatId = makeHybridChat(folders, [{ kind: "capsule", capsuleId, connectedAtMs: NOW }]);

    const observedBudgets: ExplorationBudget[] = [];
    const retriever: GroundedRetriever = (input): Promise<RetrievalOnlyOutput> => {
      if (input.budget !== undefined) observedBudgets.push(input.budget);
      const key = input.scope.relativePaths[0] ?? "";
      return Promise.resolve({
        pack: folderPack(key, 0.5, `atom-${key}`),
        elapsedMs: 5,
        plan: { state: "ready" } as never,
      });
    };

    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "answer within cap" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: retriever,
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer(),
      },
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(observedBudgets).toHaveLength(3);
    const publicBudget = buildGroundedAnswerContextPackSummary(
      folderPack("budget-resource-projection", 0.5, "budget-resource-projection"),
      0,
      0,
    ).budget;
    for (const key of Object.keys(publicBudget) as (keyof typeof publicBudget)[]) {
      const cap = DEFAULT_EXPLORATION_BUDGET[key];
      if (cap === undefined) continue;
      if (cap === null) {
        expect(observedBudgets.map((budget) => budget[key])).toEqual([null, null, null]);
        continue;
      }
      const sum = observedBudgets.reduce((total, budget) => total + (budget[key] ?? 0), 0);
      expect(
        sum,
        `dimension ${key} exceeded cap ${String(cap)} (sum=${String(sum)})`,
      ).toBeLessThanOrEqual(cap);
    }
  });
});

describe("hybrid entailment forwards the retrieved folder packs (KEIKO-0237)", () => {
  it("hands the judge exactly the folder packs the retriever returned", async () => {
    const { capsuleId } = await seedReadyCapsule("Entailment Forwarding Connector");
    const folderA: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/pack-a.ts"],
      connectedAtMs: NOW,
      root: tempRoot("entail-a"),
    };
    const folderB: ChatConnectedScope = {
      kind: "directory",
      relativePaths: ["src/pack-b.ts"],
      connectedAtMs: NOW,
      root: tempRoot("entail-b"),
    };
    const packMap = new Map<string, ConnectedContextPack>([
      ["src/pack-a.ts", folderPack("src/pack-a.ts", 0.6, "atom-a")],
      ["src/pack-b.ts", folderPack("src/pack-b.ts", 0.6, "atom-b")],
    ]);
    const chatId = makeHybridChat(
      [folderA, folderB],
      [{ kind: "capsule", capsuleId, connectedAtMs: NOW }],
    );

    const observedPacksPerCall: (readonly ConnectedContextPack[])[] = [];
    const observedNumericEvidence: { readonly marker: number; readonly excerptText: string }[] = [];
    const observedCapsulesPerCall: number[] = [];
    const stage: EntailmentStage = {
      evaluate: (_answer, packs, _now) => {
        observedPacksPerCall.push(packs);
        return Promise.resolve([]);
      },
      evaluateNumeric: (_answer, evidence, _now) => {
        observedNumericEvidence.push(...evidence);
        return Promise.resolve([]);
      },
    };
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: "trace the packs" })),
      hybridDeps(),
      undefined,
      undefined,
      {
        folderRetriever: folderRetrieverFor(packMap),
        connectorRetrieve: singleConnectorRetrieve(capsuleId),
        answer: sentinelAnswerer(),
        entailmentStageFactory: (input): EntailmentStage => {
          observedCapsulesPerCall.push(input.capsules.length);
          return stage;
        },
      },
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(observedPacksPerCall).toHaveLength(1);
    const forwardedIds = (observedPacksPerCall[0] ?? []).map((pack) => pack.stableId).sort();
    expect(forwardedIds).toEqual(["pack-atom-a", "pack-atom-b"]);
    // A hybrid ask with one connector capsule enters createEntailmentStage with its capsule list;
    // capsule policy is evaluated inside the factory. Pin the count so ADD-01's connector-pack
    // forwarding stays visible if it changes.
    expect(observedCapsulesPerCall).toEqual([1]);
    expect(observedNumericEvidence.map((evidence) => evidence.marker).sort()).toEqual([1, 2, 3]);
    expect(
      observedNumericEvidence.some((evidence) =>
        evidence.excerptText.includes("### Connector source:"),
      ),
    ).toBe(true);
    expect(
      observedNumericEvidence.some((evidence) =>
        evidence.excerptText.includes("### Folder source:"),
      ),
    ).toBe(true);
  });
});

// ─── Correlation threading (ADR-0173 D5) ──────────────────────────────────────
//
// Every hybrid dispatch test above injects `HybridSeam.answer` (a bare (system, user) => string
// function), which never touches the real Gateway-backed answerer this file's production code
// builds via `resolveHybridAnswerer` -> `createHybridAnswerer`. That builder is the actual
// model.call site fixed here, so it is unit-tested directly against a fake ModelPort that records
// the request it receives.
describe("createHybridAnswerer correlation threading", () => {
  it("refuses a numeric repair deadline that expires immediately before actual dispatch", async () => {
    const call = vi.fn((): Promise<NormalizedResponse> =>
      Promise.resolve({
        modelId: CHAT_MODEL,
        content: "The implementation works.",
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "hybrid-deadline-race",
          promptTokens: 10,
          completionTokens: 4,
          latencyMs: 1,
          costClass: "medium",
        },
      }),
    );
    const answerer = createHybridAnswerer(
      { call },
      CHAT_MODEL,
      new AbortController().signal,
      "hybrid-repair-deadline",
    );
    const main = normalizeGroundedAnswerPayload(
      await answerer("System prompt", "Evidence [1]: sentinel73."),
    );
    const repair = answerer.repair;
    if (repair === undefined) throw new TypeError("Missing repair callback");
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(99).mockReturnValue(100);
    try {
      const result = normalizeGroundedAnswerPayload(
        await repair(main.content, {
          modelInputTokensMax: DEFAULT_EXPLORATION_BUDGET.modelInputTokensMax,
          modelOutputTokensMax: DEFAULT_EXPLORATION_BUDGET.modelOutputTokensMax,
          deadlineAtMs: 100,
        }),
      );
      expect(call).toHaveBeenCalledTimes(1);
      expect(result.modelInvoked).toBe(false);
    } finally {
      now.mockRestore();
    }
  });
  it("stamps the caller's correlation id into the Gateway double's GatewayCallRequest.logContext", async () => {
    const seenRequests: GatewayCallRequest[] = [];
    const recordingModel: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        seenRequests.push(request);
        return Promise.resolve({
          modelId: request.modelId,
          content: "hybrid answer",
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "hybrid-answerer-test",
            promptTokens: 3,
            completionTokens: 2,
            latencyMs: 1,
            costClass: "medium",
          },
        });
      },
    };

    const answerer = createHybridAnswerer(
      recordingModel,
      CHAT_MODEL,
      new AbortController().signal,
      "cid-hybrid-answerer-000001",
    );
    // `HybridAnswerer`'s declared return type is `Promise<GroundedAnswerPayload>` (a
    // `string | GroundedAnswerResult` union), even though `createHybridAnswerer`'s own
    // implementation always resolves the object branch — `normalizeGroundedAnswerPayload` is the
    // SAME narrowing every production caller already applies to a `HybridAnswerer` result
    // (grounded-qa-hybrid.ts, grounded-orchestrator.ts), not a test-only cast.
    const result = normalizeGroundedAnswerPayload(await answerer("system prompt", "user prompt"));

    expect(result.content).toBe("hybrid answer");
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.logContext?.correlationId).toBe("cid-hybrid-answerer-000001");
  });
});

// A Pod passage joins a hybrid prompt whole; a window too small for it says so.
describe("hybrid grounded ask — a long Pod passage", () => {
  const VALUE = "QX-7731-HALDE";
  const PASSAGE = `Betriebsanweisung. ${"Die Anlage wird von der Schicht geprueft und notiert. ".repeat(30)}Der Code lautet ${VALUE}.`;
  const REFUSAL = "No evidence found in the selected knowledge scope.";

  interface LongPassageReply {
    readonly system: string;
    readonly user: string;
    readonly answer: string;
    readonly kinds: readonly string[];
    readonly claims: string;
    readonly instructionTokens: number;
    readonly activityReasons: readonly string[];
    readonly declarations: HybridGroundedAnswer["insufficiencyDeclarations"];
  }

  function declarationFolder(declaredPath: string | undefined): {
    readonly scopes: readonly ChatConnectedScope[];
    readonly retrieval: Pick<HybridSeam, "folderRetriever">;
  } {
    if (declaredPath === undefined) return { scopes: [], retrieval: {} };
    const root = tempRoot("declaration");
    mkdirSync(join(root, "src"), { recursive: true });
    return {
      scopes: [{ kind: "directory", root, relativePaths: ["src"], connectedAtMs: NOW }],
      retrieval: {
        folderRetriever: (): Promise<RetrievalOnlyOutput> =>
          Promise.resolve({
            pack: folderPack("src/read.ts", 0.6, "declaration"),
            elapsedMs: 1,
            plan: { state: "ready" } as never,
            declarationScopeIndexFor: (
              paths: readonly string[],
            ): ReadonlyMap<string, "unread-in-scope"> =>
              new Map(paths.includes(declaredPath) ? [[declaredPath, "unread-in-scope"]] : []),
          }),
      },
    };
  }

  function passageReply(
    result: Awaited<ReturnType<typeof handleGroundedAsk>>,
    sent: Pick<LongPassageReply, "system" | "user">,
  ): LongPassageReply {
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const wire = result.body as GroundedAnswer;
    const answer = asHybrid(wire);
    return {
      ...sent,
      answer: answer.content,
      kinds: answer.uncertainty.map((marker) => marker.kind),
      claims: answer.uncertainty.map((marker) => marker.claim).join("\n"),
      instructionTokens: wire.promptContext?.instructionTokens ?? 0,
      activityReasons: answer.retrievalActivity?.pods.flatMap((pod) => pod.reasonCodes) ?? [],
      declarations: answer.insufficiencyDeclarations,
    };
  }

  async function ask(
    contextWindow: number,
    {
      passage = PASSAGE,
      chatToolTurn,
      reply = REFUSAL,
      question = "What is the code?",
      maxExcerptChars,
      declaredPath,
    }: {
      passage?: string;
      chatToolTurn?: object;
      reply?: string;
      question?: string;
      maxExcerptChars?: number;
      declaredPath?: string;
    } = {},
  ): Promise<LongPassageReply> {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const name = `Long Passage ${String(contextWindow)} ${String(passage.length)}`;
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: name,
      ...seedIds(name),
      documentId: `doc-long-${String(contextWindow)}-${String(passage.length)}`,
      text: passage,
      chunkingOptions: { maxTokens: 512, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();
    const reference = connectorReference(seeded.capsuleId, 1, "anweisung.md");
    // Two Pods make the hybrid path; only the long one returns a passage.
    const other = await seedReadyCapsule(`${name} other`);
    const folder = declarationFolder(declaredPath);
    const chatId = makeHybridChat(folder.scopes, [
      { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: NOW },
      { kind: "capsule", capsuleId: other.capsuleId, connectedAtMs: NOW },
    ]);
    const sent = { system: "", user: "" };
    const result = await handleGroundedAsk(
      routeCtx(JSON.stringify({ chatId, content: question })),
      hybridDeps({
        config: parseGatewayConfig({
          ...(maxExcerptChars === undefined ? {} : { grounding: { maxExcerptChars } }),
          providers: [
            {
              modelId: CHAT_MODEL,
              baseUrl: "https://provider.example/v1",
              apiKey: "test-key",
              capability: {
                kind: "chat",
                contextWindow,
                maxOutputTokens: 256,
                toolCalling: false,
                structuredOutput: true,
                streaming: true,
              },
            },
          ],
        }),
        configPresent: true,
        ...(chatToolTurn === undefined ? {} : { chatToolTurn: chatToolTurn as never }),
      }),
      undefined,
      undefined,
      {
        ...folder.retrieval,
        connectorRetrieve: (_store, scope) =>
          Promise.resolve({
            references:
              scope.kind === "capsule" && scope.capsuleId !== seeded.capsuleId
                ? []
                : [
                    {
                      ...reference,
                      chunkId: seeded.chunkIds[0] ?? reference.chunkId,
                      citation: {
                        ...reference.citation,
                        documentId: seeded.documentId,
                        sourceId: seeded.sourceId,
                        characterStart: 0,
                        characterEnd: passage.length,
                      },
                    },
                  ],
            noEvidence: false,
          }),
        answer: (system, user) => {
          sent.system = system;
          sent.user = user;
          return Promise.resolve(reply);
        },
      },
    );
    return passageReply(result, sent);
  }

  it("sends the whole passage and keeps the plain refusal", async () => {
    const sent = await ask(64_000);
    expect(sent.user).toContain(VALUE);
    expect(sent.system).not.toContain("cut short");
    expect(sent.answer).toBe(REFUSAL);
  });

  it("marks a passage cut for a small window and says so instead of the refusal", async () => {
    const sent = await ask(1_850);
    expect(sent.user).not.toContain(VALUE);
    expect(sent.system).toContain("cut short");
    expect(sent.answer).toContain("shortened passages");
    expect(sent.kinds).toContain("passages-shortened");
    expect(sent.kinds).not.toContain("no-evidence");
    // The context meter counts the prompt that was sent, the shortening rule included.
    const whole = await ask(64_000);
    expect(sent.instructionTokens).toBeGreaterThan(whole.instructionTokens);
  });

  it("keeps a German refusal in the question's language", async () => {
    const sent = await ask(64_000, {
      question: "Was steht im Vertrag zur Kündigung?",
      reply: "Keine Belege in den gelieferten Dokumenten gefunden.",
      maxExcerptChars: 900,
    });
    expect(sent.answer).toContain("gekürzten Textstellen");
    expect(sent.kinds).toContain("passages-shortened");
  });

  it("records a qualified refusal even when the configured cut fits the window without a refit", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const sent = await ask(64_000, { maxExcerptChars: 900 });
    expect(sink.events.some((event) => event.op === "search.prompt.window-fitted")).toBe(false);
    expect(sent.activityReasons).toContain("passages-shortened");
    const reconciliation = sink.events.find((event) => event.op === "search.citations.reconciled");
    const record = expectActivityLogProof(
      "search.citations.reconciled.line",
      formatActivityLogProofLine(reconciliation ?? {}),
    );
    expect(record).toHaveProperty("correlationId", expect.any(String));
    expect(record).toMatchObject({ passagesShortened: true, shortenedRefusal: true });
    expect(JSON.stringify(record)).not.toContain(REFUSAL);
  });

  it("retains an in-scope evidence declaration in the shortened answer", async () => {
    const declaredPath = "src/a.ts";
    const reply = `No evidence found in the excerpts.\nMissing evidence: [${declaredPath}]`;
    const sent = await ask(64_000, { reply, maxExcerptChars: 900, declaredPath });
    expect(sent.answer).toBe(reply);
    expect(sent.declarations).toEqual([{ scopePath: declaredPath, state: "unread-in-scope" }]);
    expect(sent.kinds).toContain("passages-shortened");
  });

  it.each([
    "No evidence found for the payment date. However, the contract runs through December.",
    "No evidence found for the payment date. The contract runs through December.",
  ])("retains the partial answer %s", async (reply) => {
    const sent = await ask(64_000, { reply, maxExcerptChars: 900 });
    expect(sent.answer).toBe(reply);
    expect(sent.kinds).toContain("passages-shortened");
  });

  it("keeps the model's own assessment beside the qualified refusal", async () => {
    const reply = `${REFUSAL}\n\n<assessment>\nLikely 1234.\n</assessment>`;
    const sent = await ask(1_850, { reply });
    expect(sent.answer).toContain("shortened passages");
    expect(sent.answer).toContain("Likely 1234.");
  });

  it("keeps the plain refusal for an ellipsis the document wrote itself", async () => {
    const sent = await ask(64_000, { passage: `${PASSAGE} Weiteres folgt…` });
    expect(sent.system).not.toContain("cut short");
    expect(sent.answer).toBe(REFUSAL);
  });

  it("qualifies the refusal when a follow-up search of the turn was shortened", async () => {
    const chatToolTurn = {
      knowledgeCitations: {
        open: (): void => undefined,
        base: (): undefined => undefined,
        passages: (): readonly [] => [],
        shortened: (): boolean => true,
      },
      bindEvidenceSources: (): void => undefined,
      call: (model: ModelPort, request: unknown, signal: AbortSignal): unknown =>
        model.call(request as never, signal),
      endedEarly: false,
      reportsToolAction: false,
      hasUsableObservation: (): boolean => false,
    };
    const sent = await ask(64_000, { chatToolTurn });
    expect(sent.answer).toContain("shortened passages");
  });

  it("never copies the model's assessment, and with it a secret, into the marker", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const reply = `${REFUSAL}\n\n<assessment>\nUse Authorization: Bearer ${secret} now.\n</assessment>`;
    const sent = await ask(1_850, { reply });
    expect(sent.kinds).toContain("passages-shortened");
    expect(sent.claims).not.toContain(secret);
  });

  it("leaves the short report of a tool action as it is", async () => {
    const reply = "Report created. No evidence found for requirement 3.";
    const chatToolTurn = {
      knowledgeCitations: {
        open: (): void => undefined,
        base: (): undefined => undefined,
        passages: (): readonly [] => [],
        shortened: (): boolean => true,
      },
      endedEarly: false,
      reportsToolAction: true,
      hasUsableObservation: (): boolean => false,
    };
    const sent = await ask(64_000, { chatToolTurn, reply });
    expect(sent.answer).toBe(reply);
  });
});
