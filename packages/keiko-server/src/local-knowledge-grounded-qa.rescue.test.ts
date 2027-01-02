// #189 citation attachment: a connector answer is cited only when the model emitted markers.
// Missing markers are not treated as "no evidence", but the server must not claim that every
// prompt reference was cited after the fact.
import { transcriptReportsToolAction } from "./chat-tool-turn.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "@oscharko-dev/keiko-security";
import type { FinishReason } from "@oscharko-dev/keiko-contracts";
import type { RetrievalEmbeddingLaneStatus } from "@oscharko-dev/keiko-local-knowledge";
import type {
  ChunkId,
  CapsuleSetId,
  DocumentId,
  KnowledgeCapsule,
  KnowledgeCapsuleId,
  KnowledgePodModelUsePolicy,
  KnowledgeSourceId,
  RetrievalReference,
} from "@oscharko-dev/keiko-contracts";
import {
  KNOWLEDGE_POD_MODEL_USE_POLICY_SCHEMA_VERSION,
  sealedLocalPodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  createCapsuleSet,
  getCapsule,
  openKnowledgeStore,
  persistHtmlManualSourceMetadata,
  resolveKnowledgeStorePath,
  updateCapsuleState,
} from "@oscharko-dev/keiko-local-knowledge";
import {
  scriptedAdapter,
  seedCapsuleWithVectors,
} from "@oscharko-dev/keiko-local-knowledge/testing";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";
import {
  AuthenticationError,
  CallerAttemptAdmissionError,
  CancelledError,
  ConfigInvalidError,
  EMBEDDING_NORMALIZATION,
  TransportError,
  type NormalizedResponse,
  ContextOverflowError,
} from "@oscharko-dev/keiko-model-gateway";
import type { GroundedAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import { DEFAULT_GROUNDING_LIMITS } from "@oscharko-dev/keiko-contracts/bff-wire";
import { OWN_ASSESSMENT_PROMPT_RULE } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import { isKnowledgePodRetrievalActivitySafeText } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-retrieval-activity";
import {
  applyReferenceRerankResults,
  buildKnowledgePodRetrievalActivity,
  buildLocalKnowledgeCitations,
  createEmbeddingAdapter,
  enforcedNoEvidenceReason,
  fallbackReferenceSelection,
  gatewayErrorStatus,
  handleLocalKnowledgeGroundedAsk,
  LOCAL_KNOWLEDGE_NO_EVIDENCE_ANSWER,
  localKnowledgeNoEvidenceAnswer,
  mapGroundedAskError,
  renderCitationLabel,
  retrievalActivityResultFromScoped,
  tryBuildKnowledgePodRetrievalActivity,
  type KnowledgePodRetrievalActivityResultInput,
  type KnowledgePodRetrievalActivitySourceInput,
  type SelectedLocalKnowledgeScope,
} from "./local-knowledge-grounded-qa.js";
import type { UiHandlerDeps } from "./deps.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { ApiError } from "./routes.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";

type GroundedResult = Parameters<typeof buildLocalKnowledgeCitations>[0];
type TestGatewayConfig = NonNullable<UiHandlerDeps["config"]>;
type TestGatewayProvider = TestGatewayConfig["providers"][number];
type TestModelCapability = NonNullable<TestGatewayConfig["capabilities"]>[number];

function ref(
  n: number,
  citationOverrides: Partial<RetrievalReference["citation"]> = {},
): RetrievalReference {
  const chunkId = `chunk-${String(n)}` as ChunkId;
  return {
    chunkId,
    capsuleId: "cap-1" as KnowledgeCapsuleId,
    score: 1 - n * 0.1,
    citation: {
      documentId: `doc-${String(n)}` as DocumentId,
      capsuleId: "cap-1" as KnowledgeCapsuleId,
      sourceId: "src-1" as KnowledgeSourceId,
      chunkId,
      safeDisplayName: `manual-${String(n)}.md`,
      ...citationOverrides,
    },
  };
}

function result(over: Partial<GroundedResult>): GroundedResult {
  return {
    answer: "The activation code is ZX-LIVE-4471.",
    references: [],
    citations: [],
    pack: undefined as never,
    noEvidence: false,
    ...over,
  };
}

function externalRerankingDeniedPolicy(): KnowledgePodModelUsePolicy {
  return {
    schemaVersion: KNOWLEDGE_POD_MODEL_USE_POLICY_SCHEMA_VERSION,
    mode: "custom",
    operations: {
      ...standardPodModelUsePolicy().operations,
      externalReranking: "deny",
    },
  };
}

function testProvider(modelId: string): TestGatewayProvider {
  return {
    modelId,
    baseUrl: "https://provider.example/v1",
    apiKey: "test-api-key-1234567890",
    timeoutMs: 30_000,
    maxRetries: 0,
    retryBaseDelayMs: 500,
  };
}

function chatCapability(modelId: string): TestModelCapability {
  return {
    id: modelId,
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
  };
}

function embeddingCapability(modelId: string): TestModelCapability {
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
    throughputHint: "test",
    preferredUseCases: [],
    knownLimitations: [],
  };
}

function answerModel(content: string, requestId: string): ModelPort {
  return {
    call: () =>
      Promise.resolve({
        modelId: "chat-model",
        content,
        finishReason: "stop" as const,
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId,
          promptTokens: 5,
          completionTokens: 12,
          latencyMs: 1,
          costClass: "medium" as const,
        },
      }),
  };
}

function retrievalActivityReference(
  capsuleId: KnowledgeCapsuleId,
  sourceId: KnowledgeSourceId,
): RetrievalReference {
  const chunkId = "chunk-activity-state" as ChunkId;
  return {
    chunkId,
    capsuleId,
    score: 0.7,
    citation: {
      documentId: "doc-activity-state" as DocumentId,
      capsuleId,
      sourceId,
      chunkId,
      safeDisplayName: "activity-state.md",
    },
  };
}

function requireCapsule(
  store: ReturnType<typeof openKnowledgeStore>,
  capsuleId: KnowledgeCapsuleId,
): KnowledgeCapsule {
  const found = getCapsule(store, capsuleId);
  if (found === undefined) throw new Error(`missing capsule ${String(capsuleId)}`);
  return found;
}

function selectedActivityScope(capsuleValue: KnowledgeCapsule): SelectedLocalKnowledgeScope {
  return {
    capsules: [capsuleValue],
    scopeKind: "capsule",
    scopeLabel: capsuleValue.displayName,
  };
}

type KnowledgeDb = ReturnType<typeof openKnowledgeStore>["_internal"]["db"];
type ActivityDiagnostics = NonNullable<
  KnowledgePodRetrievalActivityResultInput["retrievalDiagnostics"]
>;

function countPrepareCalls(db: KnowledgeDb, onPrepare: () => void): () => void {
  const originalPrepare: KnowledgeDb["prepare"] = db.prepare.bind(db);
  const patchedPrepare: KnowledgeDb["prepare"] = (sql: string) => {
    onPrepare();
    return originalPrepare(sql);
  };
  db.prepare = patchedPrepare;
  return (): void => {
    db.prepare = originalPrepare;
  };
}

function activityDiagnostics(mode: ActivityDiagnostics["mode"]): ActivityDiagnostics {
  return {
    mode,
    strategy: "balanced",
    denseCandidateCount: 4,
    lexicalCandidateCount: 3,
    fusedCandidateCount: 5,
    denseCandidateBudget: 40,
    lexicalCandidateBudget: 50,
    fusedCandidateBudget: 50,
    queryVariantCount: 1,
    lexicalOrFallbackUsed: false,
    lexicalPartialCoverageCount: 0,
    denseLeaderLiftCount: 0,
    denseIndex: "available",
    lexicalIndex: "available",
    vectorIndex: { provider: "brute-force", status: "available" },
  };
}

describe("local-knowledge citation rescue (#189)", () => {
  it("does not flag no-evidence when references exist but the model emitted no [n] markers", () => {
    expect(
      enforcedNoEvidenceReason(result({ references: [ref(1), ref(2)], citations: [] })),
    ).toBeUndefined();
  });

  it("does not attach citations when the model answered without [n] markers", () => {
    const citations = buildLocalKnowledgeCitations(
      result({ references: [ref(1), ref(2)], citations: [] }),
      undefined,
      () => "Alpha Capsule / Product Manual",
    );
    expect(citations).toEqual([]);
  });

  it("honours the model's explicit [n] citations when it did mark them", () => {
    const citations = buildLocalKnowledgeCitations(
      result({
        references: [ref(1), ref(2)],
        citations: [{ reference: ref(1), marker: "[1]", index: 1, citation: ref(1).citation }],
      }),
      undefined,
      () => "Alpha Capsule / Product Manual",
    );
    expect(citations).toHaveLength(1);
    expect(citations[0]?.marker).toBe("[1]");
    expect(citations[0]?.label).toBe("manual-1.md");
    expect(citations[0]?.source).toBe("Alpha Capsule / Product Manual");
    expect(citations[0]?.label.includes("chunk")).toBe(false);
  });

  it("redacts citation metadata labels before prompt and wire projection", () => {
    const secret = "TOKEN-12345";
    const redactor = (value: string): string => value.replaceAll(secret, "[REDACTED]");
    const reference = ref(1, {
      safeDisplayName: `manual-${secret}.md`,
      pageLabel: secret,
      sectionPath: [`Section ${secret}`],
      jsonPointer: `/policy/${secret}`,
      tableName: `table-${secret}`,
      rowIndex: 2,
    });

    expect(renderCitationLabel(reference.citation, redactor)).not.toContain(secret);
    const citations = buildLocalKnowledgeCitations(
      result({
        references: [reference],
        citations: [{ reference, marker: "[1]", index: 1, citation: reference.citation }],
      }),
      undefined,
      () => `Alpha ${secret}`,
      redactor,
    );

    expect(citations[0]?.label).not.toContain(secret);
    expect(citations[0]?.source).not.toContain(secret);
    expect(citations[0]?.label).toContain("[REDACTED]");
    expect(citations[0]?.lineage.chunkId).toBe("chunk-1");
  });

  it("AUDIT-E1816-007: drops citation.source when it is path-shaped/PII-shaped instead of leaking it verbatim", () => {
    // The generic redactor only strips known secret shapes (e.g. tokens matching a configured
    // pattern); it does not reject a raw filesystem path or an email-shaped source label. Those
    // must be caught by the same activity-safe-text allowlist already enforced on the
    // retrieval-activity object for this answer, not leaked verbatim on the citation.
    const reference = ref(1);
    const unsafeSourceLabel = "/Users/oscharko/secret-projects/customer-acme/manual.md";

    const citations = buildLocalKnowledgeCitations(
      result({
        references: [reference],
        citations: [{ reference, marker: "[1]", index: 1, citation: reference.citation }],
      }),
      undefined,
      () => unsafeSourceLabel,
    );

    expect(citations).toHaveLength(1);
    expect(citations[0]?.source).toBeUndefined();
  });

  it("projects HTML manual citation metadata as safe labels plus an opaque citation reference", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        capsuleId: "cap-manual-citation",
        sourceId: "src-manual-citation",
        documentId: "doc-manual-citation",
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
        sourceFingerprint: "fp-manual-citation",
        proposedPodName: "Device Handbook",
      });
      const chunkId = seeded.chunkIds[0];
      if (chunkId === undefined) throw new Error("seeded manual citation has no chunk");
      const reference: RetrievalReference = {
        chunkId,
        capsuleId: seeded.capsuleId,
        score: 0.99,
        citation: {
          documentId: seeded.documentId,
          capsuleId: seeded.capsuleId,
          sourceId: seeded.sourceId,
          chunkId,
          parsedUnitId: `unit-${String(seeded.capsuleId)}`,
          safeDisplayName: "device-handbook.html",
          sectionPath: ["Troubleshooting", "Timeouts"],
          anchorId: "timeouts",
        },
      };

      const citations = buildLocalKnowledgeCitations(
        result({
          references: [reference],
          citations: [{ reference, marker: "[1]", index: 1, citation: reference.citation }],
        }),
        undefined,
        () => "Device Handbook",
        undefined,
        knowledgeStore,
      );

      expect(citations[0]?.htmlManual).toMatchObject({
        sourceKind: "html-manual-http",
        pageTitle: "device-handbook.html",
        sectionPath: ["Troubleshooting", "Timeouts"],
        anchorId: "timeouts",
        open: { state: "available" },
      });
      const target = citations[0]?.htmlManual?.open;
      expect(target?.state === "available" ? target.target : "").toMatch(
        /^keiko-html-manual-citation:/u,
      );
      const serialized = JSON.stringify(citations);
      expect(serialized).not.toContain("https://manual.internal/private");
      expect(serialized).not.toContain("session=");
      expect(serialized).not.toContain("keiko-html-manual/");
      expect(serialized).not.toContain("API_KEY");
      expect(serialized).not.toContain("provider");
    } finally {
      knowledgeStore.close();
    }
  });

  it("still returns no evidence for a genuinely empty retrieval", () => {
    const r = result({ references: [], citations: [], noEvidence: true, reason: "no-scope" });
    expect(enforcedNoEvidenceReason(r)).toBe("no-scope");
    expect(buildLocalKnowledgeCitations(r, "no-scope")).toEqual([]);
  });

  it("flags empty-answer when the model produced nothing even with references", () => {
    expect(enforcedNoEvidenceReason(result({ answer: "   ", references: [ref(1)] }))).toBe(
      "empty-answer",
    );
  });

  it("flags the canonical no-evidence sentence even when the runner did not set noEvidence", () => {
    expect(
      enforcedNoEvidenceReason(
        result({
          answer: LOCAL_KNOWLEDGE_NO_EVIDENCE_ANSWER,
          references: [ref(1)],
        }),
      ),
    ).toBe("no-evidence");
  });

  it("still recognizes the legacy German no-evidence sentence", () => {
    expect(
      enforcedNoEvidenceReason(
        result({
          answer: "Keine Evidenz im ausgewählten Wissensumfang gefunden.",
          references: [ref(1)],
        }),
      ),
    ).toBe("no-evidence");
  });

  it("recognizes a short English refusal pattern without exact string equality", () => {
    expect(
      enforcedNoEvidenceReason(
        result({
          answer: "Insufficient evidence in the selected sources.",
          references: [ref(1)],
        }),
      ),
    ).toBe("no-evidence");
  });

  it("phrases incompatible embedding identity as an actionable re-index state", () => {
    const answer = localKnowledgeNoEvidenceAnswer("incompatible-embedding-identity");
    expect(answer).toContain("Knowledge Pod");
    expect(answer).toContain("Re-index it for the current embedding model");
    expect(answer).not.toContain("connector");
  });

  it("mirrors German questions for server-generated no-evidence states", () => {
    expect(
      localKnowledgeNoEvidenceAnswer(
        "incompatible-embedding-identity",
        "Warum findet der Connector keine Evidenz?",
      ),
    ).toContain("Dieser Knowledge Pod wurde");
    expect(localKnowledgeNoEvidenceAnswer(undefined, "Welche Belege gibt es?")).toContain(
      "Keine Evidenz",
    );
  });

  it.each([
    "Bitte zeige die Quellen.",
    "Erkläre den Befund.",
    "Ist Evidenz verfügbar?",
    "Prüfe den Knowledge Pod.",
  ])("recognizes German query vocabulary across the supported word families: %s", (question) => {
    expect(localKnowledgeNoEvidenceAnswer(undefined, question)).toContain("Keine Evidenz");
  });

  it("does not classify an English question as German from a substring match", () => {
    expect(localKnowledgeNoEvidenceAnswer(undefined, "Is the evidence available?")).toBe(
      LOCAL_KNOWLEDGE_NO_EVIDENCE_ANSWER,
    );
  });
});

// ─── redactText fallback ──────────────────────────────────────────────────────
// redactText is private, but it is called on both user content and assistant content before
// they are persisted via persistGroundedExchange. We drive it through handleLocalKnowledgeGroundedAsk
// so that a bidi char in the question content reaches the fallback path (redactor returns non-string)
// and we observe the persisted message in the UiStore to confirm the char was stripped, not kept.

// `expect.any` is typed `any`; pinning it to the field type keeps the full-object diagnostics
// literals below type-safe while tolerating real elapsed time on provider-backed paths.
const ANY_LATENCY_MS = expect.any(Number) as unknown as number;

let rescueStore: UiStore;
let rescueTmp: string;

beforeEach(() => {
  rescueStore = createInMemoryUiStore();
  rescueTmp = mkdtempSync(join(tmpdir(), "keiko-lk-redact-"));
});

afterEach(() => {
  rescueStore.close();
  rmSync(rescueTmp, { recursive: true, force: true });
});

describe("local-knowledge answer-only memory boundary", () => {
  const broadQuestion = "compare and summarize alpha across all of the available sources";
  it.each([undefined, "alpha", broadQuestion])(
    "keeps memory out of retrieval and consumes the resolved query %s",
    async (retrievalContent) => {
      const embeddingModelId = "text-embedding-3-small";
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
      });
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Memory Boundary Capsule",
        capsuleId: "cap-memory-boundary",
        sourceId: "src-memory-boundary",
        text: "alpha is the grounded answer",
      });
      updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
      knowledgeStore.close();

      const project = rescueStore.createProject(rescueTmp, "memory-boundary-project");
      const created = rescueStore.createChat(project.path, "Memory boundary", "chat-model");
      const chat = rescueStore.updateChat(created.id, {
        localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
      });
      const memoryMarker = "MEMORY_ONLY_PREFERENCE_9f41";
      const modelPrompts: string[] = [];
      const fakeModel: ModelPort = {
        call: (request) => {
          modelPrompts.push(request.messages.map((message) => message.content).join("\n"));
          const isQueryTransform = request.messages[0]?.content.includes("Rewrite broad") === true;
          return Promise.resolve({
            modelId: "chat-model",
            content: isQueryTransform ? '{"queries":["alpha"]}' : "You prefer pnpm.",
            finishReason: "stop" as const,
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: isQueryTransform ? "memory-query-transform" : "memory-answer",
              promptTokens: 5,
              completionTokens: 12,
              latencyMs: 1,
              costClass: "medium" as const,
            },
          });
        },
      };
      const embeddingInputs: string[] = [];
      const adapter = scriptedAdapter();
      const deps: UiHandlerDeps = {
        config: {
          providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
          circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
          capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
        },
        configPresent: true,
        evidenceStore: {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        env: {},
        redactor: (value: unknown): unknown => value,
        registry: createRunRegistry(),
        modelPortFactory: () => fakeModel,
        store: rescueStore,
        uiDbPath: join(rescueTmp, "keiko-ui.db"),
        localKnowledgeEmbeddingRequest: (request) => {
          embeddingInputs.push(request.input);
          return adapter.request(request);
        },
      };

      const result = await handleLocalKnowledgeGroundedAsk(
        chat,
        {
          chatId: chat.id,
          content: "   ",
          retrievalContent,
          answerContent: `User question:\nWhat package manager do I prefer?\n\nIncluded memory context:\nUse pnpm. ${memoryMarker}`,
          answerOnlyContextAvailable: true,
          modelId: "chat-model",
        },
        deps,
        new AbortController().signal,
      );

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(embeddingInputs.join("\n")).not.toContain(memoryMarker);
      if (retrievalContent !== undefined) expect(embeddingInputs).toContain(retrievalContent);
      if (retrievalContent === broadQuestion) expect(embeddingInputs).toContain("alpha");
      const answerPrompts = modelPrompts.filter((prompt) =>
        prompt.includes("Indexed knowledge scope:"),
      );
      const retrievalPrompts = modelPrompts.filter(
        (prompt) => !prompt.includes("Indexed knowledge scope:"),
      );
      expect(retrievalPrompts.join("\n")).not.toContain(memoryMarker);
      expect(answerPrompts.length).toBeGreaterThan(0);
      expect(answerPrompts.every((prompt) => prompt.includes(memoryMarker))).toBe(true);
      const answer = result.body as Extract<
        GroundedAnswer,
        { readonly groundingKind: "local-knowledge" }
      >;
      if (retrievalContent === undefined) {
        expect(answer.content).toBe("You prefer pnpm.");
        expect(answer.noEvidence).toBe(true);
        expect(answer.noEvidenceReason).toBe("answer-only-memory");
        expect(answer.citations).toEqual([]);
        expect(answer.contextPack.citationCount).toBe(0);
      }
    },
  );
});

describe("grounded prompt context evidence", () => {
  it("persists the provider-measured request size beside Keiko's own estimate", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Prompt Context Capsule",
      capsuleId: "cap-prompt-context",
      sourceId: "src-prompt-context",
      text: "alpha is the grounded answer",
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();
    const project = rescueStore.createProject(rescueTmp, "prompt-context-project");
    const created = rescueStore.createChat(project.path, "Prompt context", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const fakeModel: ModelPort = {
      call: (request) => {
        const isQueryTransform = request.messages[0]?.content.includes("Rewrite broad") === true;
        return Promise.resolve({
          modelId: "chat-model",
          content: isQueryTransform ? '{"queries":["alpha"]}' : "Alpha is the grounded answer [1].",
          finishReason: "stop" as const,
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "prompt-context",
            promptTokens: 321,
            completionTokens: 12,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        });
      },
    };
    const adapter = scriptedAdapter();
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "What is alpha?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const persisted = rescueStore
      .listMessages(chat.id)
      .find((message) => message.role === "assistant")?.groundedAnswer;
    const promptContext = persisted?.promptContext;
    expect(promptContext).toMatchObject({
      promptTokens: 321,
      promptTokensMeasured: true,
      sentReferenceCount: 5,
      availableReferenceCount: 5,
    });
    expect(promptContext?.estimatedPromptTokens).toBeGreaterThan(0);
    expect(promptContext?.sourceTokens).toBeGreaterThan(0);
    expect(promptContext?.instructionTokens).toBeGreaterThan(0);
  });
});

// #4371: a turn whose scope names a Knowledge Pod (or Pod Set) that no longer exists is refused with
// a readable conflict before any model call, so a pod that vanished after it was bound can never
// reach the provider.
describe("a credential across the excerpt limit", () => {
  it("reaches neither the reranker nor the model, not even in part (#4885)", async () => {
    // Built at run time, so no scanner takes the source for a credential.
    const key = ["sk", "proj", "Zq7Lm2Vx9".repeat(4)].join("-");
    const lead = "alpha beta deployment key ";
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Edge Capsule",
      capsuleId: "cap-edge",
      sourceId: "src-edge",
      text: `${lead}${key} rotates monthly.`,
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();
    const project = rescueStore.createProject(rescueTmp, "edge-project");
    const created = rescueStore.createChat(project.path, "Edge", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const sent: string[] = [];
    const answer = answerModel("Alpha beta [1].", "edge");
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
        // The limit falls inside the credential.
        grounding: { maxExcerptChars: lead.length + 8 },
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://reranker.example/v1",
          apiKey: "reranker-test-key",
          timeoutMs: 30_000,
        },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => (typeof value === "string" ? redact(value) : value),
      registry: createRunRegistry(),
      modelPortFactory: () => ({
        ...answer,
        call: (request, signal): ReturnType<ModelPort["call"]> => {
          sent.push(JSON.stringify(request.messages));
          return answer.call(request, signal);
        },
      }),
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: scriptedAdapter().request,
      rerankRequest: (request) => {
        sent.push(...request.documents);
        return Promise.resolve({
          ok: true,
          value: { modelId: "qwen3-reranker", results: [{ index: 0, relevanceScore: 1 }] },
        });
      },
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const provided = sent.join("\n");
    expect(provided).toContain("alpha beta deployment key [REDAC");
    expect(provided).not.toContain("sk-pr");
    expect(JSON.stringify(result.body)).not.toContain("sk-pr");
  });
});

describe("a turn whose scope names a vanished Knowledge Pod", () => {
  it.each([
    {
      scope: { kind: "capsule", capsuleId: "cap-vanished" as KnowledgeCapsuleId, connectedAtMs: 1 },
      message: "The selected Knowledge Pod no longer exists.",
    },
    {
      scope: {
        kind: "capsule-set",
        capsuleSetId: "set-vanished" as CapsuleSetId,
        connectedAtMs: 1,
      },
      message: "The selected Knowledge Pod Set no longer exists.",
    },
  ] as const)("is refused before any model call: $message", async ({ scope, message }) => {
    openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    }).close();
    const project = rescueStore.createProject(rescueTmp, "vanished-pod-project");
    const created = rescueStore.createChat(project.path, "Vanished", "chat-model");
    const chat = rescueStore.updateChat(created.id, { localKnowledgeScope: scope });
    let modelCalls = 0;
    const fakeModel: ModelPort = {
      call: () => {
        modelCalls += 1;
        return Promise.reject(new Error("the model must not be called"));
      },
    };
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model")],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model")],
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "What is alpha?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result).toMatchObject({ status: 409, body: { error: { message } } });
    expect(modelCalls).toBe(0);
  });
});

// PR #3678 review: a model window too small for every retrieved reference trims the prompt. The
// prompt then names only the references it carries, and the answer and its evidence report the
// fitted count — never the retrieved total the model did not see.
describe("window-fitted Knowledge Pod prompt", () => {
  it("reports the fitted reference count to the model, the evidence panel and the meter", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Kontoführung",
      capsuleId: "cap-fitted-window",
      sourceId: "src-fitted-window",
      text: Array.from(
        { length: 40 },
        (_, index) => `Abschnitt ${String(index)}: alpha beta ${"Kontoführung Regel ".repeat(30)}`,
      ).join(" "),
      chunkingOptions: { maxTokens: 120, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();
    const project = rescueStore.createProject(rescueTmp, "fitted-window");
    const created = rescueStore.createChat(project.path, "Fitted window", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const answerPrompts: string[] = [];
    const fakeModel: ModelPort = {
      call: (request) => {
        const prompt = request.messages.map((message) => message.content).join("\n");
        const isQueryTransform = request.messages[0]?.content.includes("Rewrite broad") === true;
        if (!isQueryTransform) answerPrompts.push(prompt);
        return Promise.resolve({
          modelId: "chat-model",
          content: isQueryTransform ? '{"queries":["alpha"]}' : "Die Regel steht in [1].",
          finishReason: "stop" as const,
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "fitted-window",
            promptTokens: 0,
            completionTokens: 8,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        });
      },
    };
    const adapter = scriptedAdapter();
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          { ...chatCapability("chat-model"), contextWindow: 3_000, maxOutputTokens: 512 },
          embeddingCapability(embeddingModelId),
        ],
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
    };
    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "Was sagt die Regel zu alpha?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    const context = answer.promptContext;
    if (context === undefined) throw new Error("expected a prompt context");
    expect(context.sentReferenceCount).toBeGreaterThan(0);
    expect(context.sentReferenceCount).toBeLessThan(context.availableReferenceCount);
    expect(answer.contextPack.referencesUsed).toBe(context.sentReferenceCount);
    expect(answerPrompts.at(-1)).toContain(
      `${String(context.sentReferenceCount)} retrieved reference(s)`,
    );
  });
});

// PR #3678 review (the SOC2 pin): an in-range marker whose claim shares no wording with its excerpt
// stays attached for navigation, but the answer must not present it as confirmed support.
function firstLexicalSupport(answer: GroundedAnswer): "weak" | undefined {
  if (answer.groundingKind !== "local-knowledge")
    throw new TypeError("expected a Knowledge Pod answer");
  return answer.citations[0]?.lexicalSupport;
}

type WeakSupportCallKind = "query-transform" | "judge" | "answer";

function weakSupportCallKind(
  request: Parameters<ModelPort["call"]>[0],
  judgeVerdict: "supported" | "unsupported" | undefined,
): WeakSupportCallKind {
  if (request.messages[0]?.content.includes("Rewrite broad") === true) return "query-transform";
  return judgeVerdict !== undefined && request.responseFormat !== undefined ? "judge" : "answer";
}

// The fake model's reply: a query rewrite, the judge's verdict, or the answer (a citation repair
// answers with `repair` when one is configured).
function weakSupportReply(
  kind: WeakSupportCallKind,
  input: {
    readonly answerText: string;
    readonly judgeVerdict: "supported" | "unsupported" | undefined;
    readonly repair: AskOptions["repair"];
  },
): { readonly content: string; readonly finishReason: FinishReason } {
  if (kind === "query-transform")
    return { content: '{"queries":["release"]}', finishReason: "stop" };
  if (kind === "judge")
    return { content: JSON.stringify({ verdict: input.judgeVerdict }), finishReason: "stop" };
  return input.repair ?? { content: input.answerText, finishReason: "stop" };
}

interface AskOptions {
  readonly maxExcerptChars?: number;
  readonly groundedAnswers?: { readonly ownAssessment?: "allowed" | "disabled" };
  // Receives the system prompt of every answer-generation call.
  readonly systemPrompts?: string[];
  readonly chatToolTurn?: UiHandlerDeps["chatToolTurn"];
  // What the model answers a citation repair with; absent repeats the first answer.
  readonly repair?: { readonly content: string; readonly finishReason: FinishReason };
  // How the first answer ended; absent is a natural stop.
  readonly finishReason?: FinishReason;
}

function lexicalSupports(answer: GroundedAnswer): readonly ("weak" | undefined)[] {
  if (answer.groundingKind !== "local-knowledge")
    throw new TypeError("expected a Knowledge Pod answer");
  return answer.citations.map((citation) => citation.lexicalSupport);
}

function repairToolTurn(
  loops: Parameters<ModelPort["call"]>[0][],
  atDeadlineRead: () => void = (): void => undefined,
  ended: () => boolean = (): boolean => false,
): NonNullable<UiHandlerDeps["chatToolTurn"]> {
  return {
    onTranscript: (): void => undefined,
    hasUsableObservation: (): boolean => true,
    reportEvidence: [],
    reportsToolAction: false,
    readOnlySynthesisRequest: (request): Parameters<ModelPort["call"]>[0] => request,
    meter: (model): ModelPort => model,
    stream: (): never => {
      throw new TypeError("Streaming was not requested");
    },
    call: (model, request, signal): ReturnType<ModelPort["call"]> => {
      loops.push(request);
      return model.call(request, signal);
    },
    signal: new AbortController().signal,
    get deadlineAtMs(): number {
      atDeadlineRead();
      return Date.now() + 60_000;
    },
    answersAtDeadline: false,
    answersAfterScopeChange: false,
    get endedEarly(): boolean {
      return ended();
    },
    settleRetryFailure: (): undefined => undefined,
    bindEvidenceSources: (): void => undefined,
  };
}

describe("weakly supported citations", () => {
  // `judgeVerdict` configures a structured-output chat model, so the numeric entailment stage runs
  // and its judge answers every claim with that verdict.
  async function askWith(
    answerText: string,
    capsuleSuffix: string,
    judgeVerdict?: "supported" | "unsupported",
    correlationId?: string,
    options: AskOptions = {},
  ): Promise<GroundedAnswer> {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Release Checklist",
      capsuleId: `cap-weak-${capsuleSuffix}`,
      sourceId: `src-weak-${capsuleSuffix}`,
      text:
        options.maxExcerptChars === undefined
          ? "The release checklist covers signing, notarization and upload."
          : "The release checklist covers signing, notarization and upload. ".repeat(24),
      // One chunk, so reference [1] is the whole source the claims are compared with.
      chunkingOptions: { maxTokens: 512, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();
    const project = rescueStore.createProject(rescueTmp, `weak-${capsuleSuffix}`);
    const created = rescueStore.createChat(project.path, "Weak support", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    let answerCalls = 0;
    const fakeModel: ModelPort = {
      call: (request) => {
        const kind = weakSupportCallKind(request, judgeVerdict);
        if (kind === "answer") {
          options.systemPrompts?.push(request.messages[0]?.content ?? "");
          answerCalls += 1;
        }
        const reply = weakSupportReply(kind, {
          answerText,
          judgeVerdict,
          repair: answerCalls > 1 ? options.repair : undefined,
        });
        const cut = kind === "answer" && answerCalls === 1 ? options.finishReason : undefined;
        return Promise.resolve({
          modelId: "chat-model",
          ...reply,
          ...(cut === undefined ? {} : { finishReason: cut }),
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "weak-support",
            promptTokens: 40,
            completionTokens: 12,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        });
      },
    };
    const adapter = scriptedAdapter();
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            ...chatCapability("chat-model"),
            ...(judgeVerdict === undefined ? {} : { supportsResponseFormat: true }),
          },
          embeddingCapability(embeddingModelId),
        ],
        ...(options.groundedAnswers === undefined
          ? {}
          : { groundedAnswers: options.groundedAnswers }),
        ...(options.maxExcerptChars === undefined
          ? {}
          : { grounding: { maxExcerptChars: options.maxExcerptChars } }),
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
      ...(options.chatToolTurn === undefined ? {} : { chatToolTurn: options.chatToolTurn }),
    };
    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "What does the release checklist cover?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
      undefined,
      correlationId,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body as GroundedAnswer;
  }

  it.each([undefined, "not-dispatched", "unknown", "succeeded"] as const)(
    "reports recorded tool status without accepting a model claim (outcome: %s)",
    async (outcome) => {
      const content =
        "I submitted the release request. The documents do not say anything about this.";
      const correlationId = `action-report-${String(outcome)}`;
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        const reportsToolAction = transcriptReportsToolAction([
          {
            call: { id: "call-1", name: "fixture.change", arguments: {} },
            ...(outcome === undefined ? {} : { mutationOutcome: outcome }),
          },
        ]);
        const answer = await askWith(content, correlationId, undefined, correlationId, {
          chatToolTurn: answeringToolTurn({ reportsToolAction }),
        });
        expect(answer).toMatchObject({
          content: reportsToolAction
            ? "No evidence found in the selected knowledge scope. See the tool result for the recorded outcome."
            : "No evidence found in the selected knowledge scope.",
          noEvidence: true,
          noEvidenceReason: "no-evidence",
          citations: [],
        });
        const line = sink.events.find((event) => event.op === "search.citations.reconciled");
        expect(line?.correlationId).toBe(correlationId);
        expect(line?.extra?.retainedToolAction).toBe(reportsToolAction ? true : undefined);
        expect(JSON.stringify(line)).not.toContain("submitted the release request");
      } finally {
        resetServerLogger();
      }
    },
  );

  it("counts a follow-up passage cited with its source's name", async () => {
    const followUp = ref(2);
    const answer = await askWith(
      "The release checklist covers signing, notarization and upload [1] [2, manual-2.md].",
      "named-follow-up",
      undefined,
      undefined,
      {
        chatToolTurn: answeringToolTurn({
          knowledgeCitations: {
            open: (): void => undefined,
            base: (): number => 1,
            passages: () => [
              { reference: followUp, excerpt: "Upload the build.", shortened: false },
            ],
          },
        }),
      },
    );
    expect(answer.content).toContain("[1] [2].");
    expect(answer.content).not.toContain("manual-2.md");
  });

  it("reports a recorded tool action even when the answer prompt had a shortened passage", async () => {
    const correlationId = "shortened-action-report";
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const systemPrompts: string[] = [];
      const answer = await askWith(
        "I submitted the release request. The documents do not say anything about this.",
        correlationId,
        undefined,
        correlationId,
        {
          maxExcerptChars: 500,
          systemPrompts,
          chatToolTurn: answeringToolTurn({ reportsToolAction: true }),
        },
      );
      expect(systemPrompts[0]).toContain("cut short");
      expect(answer).toMatchObject({ noEvidence: true, noEvidenceReason: "no-evidence" });
      expect(answer.content).not.toContain("shortened passages");
      expect(answer.content).toContain("See the tool result for the recorded outcome.");
      expect(answer.content).not.toContain("I submitted the release request");
      const line = sink.events.find((event) => event.op === "search.citations.reconciled");
      expect(line).toMatchObject({
        correlationId,
        extra: { retainedToolAction: true },
      });
      expect(line?.extra).not.toHaveProperty("passagesShortened");
    } finally {
      resetServerLogger();
    }
  });

  it("keeps the unrelated-evidence citation navigable but marks its support unverified", async () => {
    const answer = await askWith("The SOC2 control requires quarterly access reviews [1].", "soc2");
    expect(answer.citations).toHaveLength(1);
    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("entailment-unavailable");
    // The citation itself says which source the caveat is about.
    expect(firstLexicalSupport(answer)).toBe("weak");
  });

  it("leaves the verdict to the entailment judge when it ran", async () => {
    // The judge read the weak claim against its excerpt: its verdict replaces the caveat.
    const supported = await askWith(
      "The SOC2 control requires quarterly access reviews [1].",
      "judged-supported",
      "supported",
    );
    const unsupported = await askWith(
      "The SOC2 control requires quarterly access reviews [1].",
      "judged-unsupported",
      "unsupported",
    );

    expect(supported.uncertainty.map((marker) => marker.kind)).toEqual([]);
    expect(unsupported.uncertainty.map((marker) => marker.kind)).toEqual(["unsupported-claim"]);
  });

  // PR #3678 review (P1): a stage that ran is no verdict on a weak citation whose claim it could
  // not read — the claim stripper leaves nothing of a bracketed claim, so no judge call covers [1].
  it("keeps the caveat for a weak citation whose claim the judge never read", async () => {
    const answer = await askWith("[The repository enforces MFA] [1]", "judged-unread", "supported");

    expect(answer.citations).toHaveLength(1);
    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("entailment-unavailable");
  });

  // PR #3678 review (P1): a judged claim that reuses the weak citation's marker is no verdict on the
  // weak occurrence the judge never read.
  it("keeps the caveat when a judged claim only reuses the weak citation's marker", async () => {
    const answer = await askWith(
      "The release checklist covers signing, notarization and upload [1]. [The repository enforces MFA] [1]",
      "judged-reused",
      "supported",
    );

    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("entailment-unavailable");
  });

  // PR #3678 review (P1): equal marker totals do not prove the weak claim was judged. The stripper
  // removes the bracketed MFA assertion, so the judge reads the checklist claim twice and supports
  // both while the visible assertion goes unread.
  it("keeps the caveat when a judged claim hides a bracketed assertion from the judge", async () => {
    const answer = await askWith(
      "The release checklist covers signing, notarization and upload [1]. The checklist covers signing [The repository enforces mandatory MFA and denies all anonymous requests] [1]",
      "judged-hidden",
      "supported",
    );

    expect(lexicalSupports(answer)).toEqual([undefined, "weak"]);
    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("entailment-unavailable");
  });

  // PR #3678 review (P1): hidden claim text is undecidable at the entailment layer whatever the
  // lexical overlap. The TLS half shares the excerpt's wording, so [1] is not weak, yet the judge
  // would read only that half; the bracketed MFA assertion keeps the answer unverified. The settled
  // reason and the hidden-claim count are on the log (PR #3678 review, P2).
  it("keeps an answer unverified when a strongly cited claim hides bracketed prose", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const answer = await askWith(
        "The release checklist covers signing, notarization and upload [MFA is mandatory for every release] [1].",
        "judged-hidden-strong",
        "supported",
        "corr-hidden-prose",
      );

      expect(lexicalSupports(answer)).toEqual([undefined]);
      expect(answer.uncertainty.map((marker) => marker.kind)).toContain("entailment-unavailable");
      const judged = sink.events.find((event) => event.op === "search.entailment.judged");
      expect(judged?.extra).toMatchObject({ judgedClaimCount: 0, hiddenProseClaimCount: 1 });
      const settled = sink.events.find((event) => event.op === "search.citations.support-settled");
      expect(settled?.extra).toMatchObject({
        supportCaveat: "judge-undecided",
        weakCitationCount: 0,
        hiddenProseClaimCount: 1,
      });
      expect(judged?.correlationId).toBe("corr-hidden-prose");
      expect(settled?.correlationId).toBe("corr-hidden-prose");
    } finally {
      resetServerLogger();
    }
  });

  // PR #3678 review (P1): without any judge a claim hiding bracketed prose is still unverified,
  // however well its visible half matches the excerpt.
  it("keeps a hidden-prose claim unverified when no judge is available", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const answer = await askWith(
        "The release checklist covers signing, notarization and upload [MFA is mandatory for every release] [1].",
        "no-judge-hidden",
      );

      expect(lexicalSupports(answer)).toEqual([undefined]);
      expect(answer.uncertainty.map((marker) => marker.kind)).toContain("entailment-unavailable");
      const settled = sink.events.find((event) => event.op === "search.citations.support-settled");
      expect(settled?.extra).toMatchObject({ supportCaveat: "no-judge", hiddenProseClaimCount: 1 });
    } finally {
      resetServerLogger();
    }
  });

  it("records a supported answer as settled without a caveat", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      await askWith(
        "The release checklist covers signing, notarization and upload [1].",
        "judged-clean",
        "supported",
      );

      const settled = sink.events.find((event) => event.op === "search.citations.support-settled");
      expect(settled?.extra).toMatchObject({ supportCaveat: "none", hiddenProseClaimCount: 0 });
    } finally {
      resetServerLogger();
    }
  });

  // PR #3678 (ADR-0144): Keiko's own, labelled assessment beside the source-backed part.
  it("lets the model add its own assessment by default and not when the operator disables it", async () => {
    const allowedPrompts: string[] = [];
    const disabledPrompts: string[] = [];
    const answer = "The release checklist covers signing, notarization and upload [1].";
    await askWith(answer, "assess-prompt-a", undefined, undefined, {
      systemPrompts: allowedPrompts,
    });
    await askWith(answer, "assess-prompt-b", undefined, undefined, {
      groundedAnswers: { ownAssessment: "disabled" },
      systemPrompts: disabledPrompts,
    });

    expect(allowedPrompts.length).toBeGreaterThan(0);
    expect(allowedPrompts.every((prompt) => prompt.includes(OWN_ASSESSMENT_PROMPT_RULE))).toBe(
      true,
    );
    expect(disabledPrompts.length).toBeGreaterThan(0);
    expect(disabledPrompts.some((prompt) => prompt.includes("<assessment>"))).toBe(false);
  });

  it("stores Keiko's assessment beside the model's own no-evidence statement", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const answer = await askWith(
        "The documents do not specify a Java version.\n\n<assessment>My own assessment, not from the sources: use Java 21.</assessment>",
        "assess-content",
        undefined,
        "corr-own-assessment",
      );

      expect(answer.content).toBe(
        "The documents do not specify a Java version.\n\n<assessment>\nMy own assessment, not from the sources: use Java 21.\n</assessment>",
      );
      expect(answer.groundingKind === "local-knowledge" && answer.noEvidence).toBe(true);
      const line = sink.events.find((event) => event.op === "search.answer.assessed");
      expect(line?.correlationId).toBe("corr-own-assessment");
      expect(line?.extra).toMatchObject({
        policy: "allowed",
        outcome: "assessment",
        sourceBackedChars: 44,
        assessmentChars: 53,
      });
    } finally {
      resetServerLogger();
    }
  });

  it("drops an assessment the operator disables", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const answer = await askWith(
        "The release checklist covers signing, notarization and upload [1]. <assessment>Use Java 21.</assessment>",
        "assess-disabled",
        undefined,
        undefined,
        { groundedAnswers: { ownAssessment: "disabled" } },
      );

      expect(answer.content).toBe(
        "The release checklist covers signing, notarization and upload [1].",
      );
      const line = sink.events.find((event) => event.op === "search.answer.assessed");
      expect(line?.extra).toMatchObject({ policy: "disabled", outcome: "neutralized" });
    } finally {
      resetServerLogger();
    }
  });

  // S12 of epic #4173 (Gemma): the citation repair regenerates the whole answer with the output
  // grant that is left. Cut at that limit, it must not replace the complete first answer, and the
  // log says why the answer kept no citation.
  it.each([false, true])(
    "keeps Pod citation repair at the late admission boundary (ended: %s)",
    async (endAtRepair) => {
      const prompts: string[] = [];
      const loops: Parameters<ModelPort["call"]>[0][] = [];
      let ended = false;
      const turn = repairToolTurn(
        loops,
        () => {
          // Simulate the turn ending after repair planning, while the final grant is captured.
          if (endAtRepair && prompts.length > 0) ended = true;
        },
        () => ended,
      );
      const complete =
        "The release checklist covers signing, notarization and upload, each step in order.";
      const answer = await askWith(
        complete,
        `repair-late-${String(endAtRepair)}`,
        undefined,
        undefined,
        {
          systemPrompts: prompts,
          chatToolTurn: turn,
          repair: { content: `${complete} [1]`, finishReason: "stop" },
        },
      );
      expect(answer.content).toContain(complete);
      expect(prompts).toHaveLength(endAtRepair ? 1 : 2);
      expect(loops).toHaveLength(1);
    },
  );

  it("keeps the complete answer when the citation repair is cut at its output limit", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const complete =
        "The release checklist covers signing, notarization and upload, each step in order.";
      const answer = await askWith(complete, "repair-cut", undefined, "corr-repair-cut", {
        repair: { content: "The release checklist covers signing [1", finishReason: "length" },
      });

      expect(answer.content).toBe(complete);
      const reconciled = sink.events.find((event) => event.op === "search.citations.reconciled");
      expect(reconciled?.correlationId).toBe("corr-repair-cut");
      expect(reconciled?.extra).toMatchObject({
        citationRepairDisposition: "rejected-truncated",
        attachedCount: 0,
      });
    } finally {
      resetServerLogger();
    }
  });

  it.each(["content_filter", "error", "cancelled"] as const)(
    "keeps the complete answer when the citation repair ended with finish reason %s",
    async (finishReason) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        const complete =
          "The release checklist covers signing, notarization and upload, each step in order.";
        const answer = await askWith(complete, `repair-${finishReason}`, undefined, undefined, {
          repair: { content: "The release checklist covers signing [1].", finishReason },
        });

        expect(answer.content).toBe(complete);
        const reconciled = sink.events.find((event) => event.op === "search.citations.reconciled");
        expect(reconciled?.extra).toMatchObject({
          citationRepairDisposition: "rejected-truncated",
          attachedCount: 0,
        });
      } finally {
        resetServerLogger();
      }
    },
  );

  it("records an applied citation repair on the reconciliation line", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const answer = await askWith(
        "The release checklist covers signing, notarization and upload, each step in order.",
        "repair-applied",
        undefined,
        "corr-repair-applied",
        {
          repair: {
            content: "The release checklist covers signing, notarization and upload [1].",
            finishReason: "stop",
          },
        },
      );

      expect(answer.citations).toHaveLength(1);
      const reconciled = sink.events.find((event) => event.op === "search.citations.reconciled");
      expect(reconciled?.extra).toMatchObject({ citationRepairDisposition: "applied" });
    } finally {
      resetServerLogger();
    }
  });

  it("marks a Pod answer the model cut at its length limit as cut off", async () => {
    const answer = await askWith(
      "The release checklist covers signing, notarization and",
      "length-cut",
      undefined,
      undefined,
      {
        finishReason: "length",
        // The citation repair ran out of tokens as well, so nothing finished replaces the answer.
        repair: {
          content: "The release checklist covers signing, notarization and",
          finishReason: "length",
        },
      },
    );
    expect(answer.content).toContain("notarization and");
    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("incomplete-answer");
  });

  it("adds no cut mark to a Pod answer kept complete over a cut citation repair", async () => {
    const answer = await askWith(
      "The release checklist covers signing, notarization and upload, each step in order.",
      "repair-cut-unmarked",
      undefined,
      undefined,
      { repair: { content: "The release checklist [1", finishReason: "length" } },
    );
    expect(answer.uncertainty.map((marker) => marker.kind)).not.toContain("incomplete-answer");
  });

  it("adds no cut mark when a finished citation repair replaces a cut answer", async () => {
    const answer = await askWith(
      "The release checklist covers signing, notarization and",
      "cut-then-repaired",
      undefined,
      undefined,
      {
        finishReason: "length",
        repair: {
          content: "The release checklist covers signing, notarization and upload [1].",
          finishReason: "stop",
        },
      },
    );
    expect(answer.content).toContain("upload");
    expect(answer.uncertainty.map((marker) => marker.kind)).not.toContain("incomplete-answer");
  });

  // A tool turn keeps its first answer when the finished repair changed more than the citations.
  it("keeps the cut mark when a mixed repair is refused and the cut answer stands", async () => {
    const first = "The release checklist covers signing, notarization and";
    const answer = await askWith(first, "cut-kept", undefined, undefined, {
      finishReason: "length",
      chatToolTurn: repairToolTurn([]),
      repair: { content: "Nothing of this was in the first answer [1].", finishReason: "stop" },
    });
    expect(answer.content).toContain("notarization and");
    expect(answer.content).not.toContain("Nothing of this");
    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("incomplete-answer");
  });

  it("keeps the cut mark when a mixed repair only adds markers to the cut answer", async () => {
    const first = "The release checklist covers signing, notarization and upload";
    const answer = await askWith(first, "cut-marked", undefined, undefined, {
      finishReason: "length",
      chatToolTurn: repairToolTurn([]),
      repair: { content: `${first} [1]`, finishReason: "stop" },
    });
    expect(answer.uncertainty.map((marker) => marker.kind)).toContain("incomplete-answer");
  });

  it("adds no caveat when the claim shares its wording with the cited excerpt", async () => {
    const answer = await askWith(
      "The release checklist covers signing, notarization and upload [1].",
      "aligned",
    );
    expect(answer.citations).toHaveLength(1);
    expect(answer.uncertainty.map((marker) => marker.kind)).not.toContain("entailment-unavailable");
    expect(firstLexicalSupport(answer)).toBeUndefined();
  });
});

describe("redactText fallback — non-string redactor output strips unsafe chars instead of returning raw", () => {
  it("persists stripped (not raw) content when the redactor returns a non-string", async () => {
    // Arrange: seed a ready capsule so embedding + retrieval succeed and persistGroundedExchange
    // is unconditionally reached. Using scriptedAdapter (deterministic vectors) so the embedding
    // step does not fail before redactText is called.
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Redact Fallback Capsule",
      capsuleId: "cap-redact-fallback",
      sourceId: "src-redact-fallback",
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "redact-fallback-project");
    const created = rescueStore.createChat(project.path, "Redact fallback", "chat-model");
    // Capture the UPDATED chat — createChat returns it WITHOUT the scope, and the handler reads
    // chat.localKnowledgeScope, so passing the stale pre-update object 400s ("no local knowledge scope").
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });

    // The bidi char that must be stripped by the fallback.
    const RLO = String.fromCodePoint(0x202e); // RIGHT-TO-LEFT OVERRIDE — unsafe format char
    const questionWithBidi = `What is${RLO}alpha?`;

    // Model returns the canonical no-evidence sentence so persistGroundedExchange is called.
    const fakeModel: ModelPort = {
      call: () =>
        Promise.resolve({
          modelId: "chat-model",
          content: LOCAL_KNOWLEDGE_NO_EVIDENCE_ANSWER,
          finishReason: "stop" as const,
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "redact-test",
            promptTokens: 5,
            completionTokens: 12,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        }),
    };

    // The non-string redactor: returns undefined cast as string to trigger the fallback branch.
    // Before the fix: redactText returned the raw original (containing RLO).
    // After the fix: redactText returns stripUnsafeFormatChars(value) — RLO is removed.
    // Redactor is (value: unknown) => unknown; this stub deliberately returns a NON-string so the
    // redactText fallback (return stripUnsafeFormatChars(value)) is exercised instead of the redacted path.
    const nonStringRedactor = (_v: unknown): unknown => undefined;

    // scriptedAdapter produces deterministic vectors so embedding succeeds end-to-end.
    const adapter = scriptedAdapter();

    const deps: UiHandlerDeps = {
      config: {
        providers: [
          {
            modelId: "chat-model",
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
          {
            modelId: embeddingModelId,
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: "chat-model",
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
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: nonStringRedactor,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
    };

    // Act
    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: questionWithBidi, modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    // persistGroundedExchange is reached via the no-evidence path → two messages persisted.
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const messages = rescueStore.listMessages(chat.id);
    const userMessage = messages.find((m) => m.role === "user");

    // The persisted user message must exist (confirms persistGroundedExchange was reached).
    // mutation: removing the persistGroundedExchange call → userMessage would be undefined
    expect(userMessage).toBeDefined();

    // The persisted content must NOT contain the RLO char — the fallback stripped it.
    // mutation: reverting the fallback from stripUnsafeFormatChars(value) to value →
    //   userMessage.content contains RLO and this assertion fails
    expect(userMessage?.content).not.toContain(RLO);
  });
});

describe("local-knowledge preview metadata persistence", () => {
  it("does not persist preview citation metadata when the assistant omitted markers", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Preview Metadata Capsule",
      capsuleId: "cap-preview-metadata",
      sourceId: "src-preview-metadata",
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "preview-metadata-project");
    const created = rescueStore.createChat(project.path, "Preview metadata", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });

    const fakeModel: ModelPort = {
      call: () =>
        Promise.resolve({
          modelId: "chat-model",
          content: "The answer is grounded in the capsule.",
          finishReason: "stop" as const,
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "preview-metadata",
            promptTokens: 5,
            completionTokens: 12,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        }),
    };

    const adapter = scriptedAdapter();
    const deps: UiHandlerDeps = {
      config: {
        providers: [
          {
            modelId: "chat-model",
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
          {
            modelId: embeddingModelId,
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: "chat-model",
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
          {
            id: embeddingModelId,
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
            throughputHint: "test",
            preferredUseCases: [],
            knownLimitations: [],
          },
        ],
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "What is in the capsule?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(answer.citations).toEqual([]);
    expect(rescueStore.findGroundedPreviewCitations(answer.assistantMessageId)).toEqual([]);
  });
});

type LocalKnowledgeAnswer = Extract<GroundedAnswer, { readonly groundingKind: "local-knowledge" }>;

function expectProviderScoreNotProjected(
  citation: LocalKnowledgeAnswer["citations"][number] | undefined,
): void {
  expect(citation?.score).not.toBe(42);
  expect(citation?.score).toBeGreaterThanOrEqual(0);
  expect(citation?.score).toBeLessThanOrEqual(1);
}

function expectAppliedRerankerDiagnostics(
  answer: LocalKnowledgeAnswer,
  capsuleId: KnowledgeCapsuleId,
): void {
  const reranker = answer.contextPack.reranker;
  const indexLifecycle = answer.contextPack.indexLifecycle;
  const indexedCapsule = indexLifecycle?.capsules[0];
  const citation = answer.citations[0];
  // Byte-diff pin (issue #2567 D5): the FULL emitted diagnostics object, so an added field fails.
  expect(reranker).toEqual({
    status: "applied",
    mode: "provider-backed",
    candidateCount: 1,
    documentCount: 1,
    keptCount: 1,
    latencyMs: ANY_LATENCY_MS,
  });
  expect(answer.contextPack.referencesUsed).toBe(1);
  expect(indexLifecycle).toMatchObject({
    schemaVersion: "local-knowledge-index-lifecycle-v1",
    stale: false,
  });
  expect(indexLifecycle?.capsules).toHaveLength(1);
  expect(indexedCapsule?.capsuleId).toBe(capsuleId);
  expect(typeof indexedCapsule?.updatedAt).toBe("number");
  expectProviderScoreNotProjected(citation);
}

function expectRerankedRetrievalActivity(
  answer: LocalKnowledgeAnswer,
  capsuleId: KnowledgeCapsuleId,
): void {
  const activity = answer.retrievalActivity;
  const activityPod = activity?.pods[0];
  expect(activity).toMatchObject({
    schemaVersion: "1",
    privacy: {
      localFirst: true,
      rawContentExposed: false,
      rawQueryExposed: false,
      privatePathsExposed: false,
      directVectorScoreComparison: false,
    },
  });
  expect(activity?.summary.referenceCount).toBe(1);
  expect(activity?.summary.citationCount).toBe(1);
  expect(activityPod).toMatchObject({
    podId: capsuleId,
    displayName: "Reranker Diagnostics Capsule",
    state: "searched",
    reasonCodes: ["searched"],
    counts: { referenceCount: 1, citationCount: 1 },
  });
  expect(activityPod?.modes).toContain("local-only");
  expect(activityPod?.modes).toContain("reranked");
  expect(JSON.stringify(activity)).not.toContain("alpha beta reranked citation evidence");
}

describe("local-knowledge reranker diagnostics", () => {
  it("surfaces applied reranker diagnostics on the single-connector grounded answer", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Reranker Diagnostics Capsule",
      capsuleId: "cap-reranker-diagnostics",
      sourceId: "src-reranker-diagnostics",
      text: "alpha beta reranked citation evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "reranker-diagnostics-project");
    const created = rescueStore.createChat(project.path, "Reranker diagnostics", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });

    const fakeModel: ModelPort = {
      call: () =>
        Promise.resolve({
          modelId: "chat-model",
          content: "The alpha beta reranked citation is sufficient [1].",
          finishReason: "stop" as const,
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "reranker-diagnostics",
            promptTokens: 5,
            completionTokens: 12,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        }),
    };

    const adapter = scriptedAdapter();
    let rerankCalls = 0;
    const deps: UiHandlerDeps = {
      config: {
        providers: [
          {
            modelId: "chat-model",
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
          {
            modelId: embeddingModelId,
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: "chat-model",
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
          {
            id: embeddingModelId,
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
            throughputHint: "test",
            preferredUseCases: [],
            knownLimitations: [],
          },
        ],
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://reranker.example/v1",
          apiKey: "reranker-test-key",
          timeoutMs: 30_000,
        },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
      rerankRequest: (request) => {
        rerankCalls += 1;
        expect(request.endpoint).toBe("https://reranker.example/v1");
        expect(request.modelId).toBe("qwen3-reranker");
        expect(request.topN).toBe(16);
        expect(request.query).toBe("alpha beta");
        expect(request.documents.length).toBeGreaterThan(0);
        return Promise.resolve({
          ok: true,
          value: {
            modelId: "qwen3-reranker",
            results: [{ index: 0, relevanceScore: 42 }],
          },
        });
      },
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(rerankCalls).toBe(1);
    expectAppliedRerankerDiagnostics(answer, seeded.capsuleId);
    expectRerankedRetrievalActivity(answer, seeded.capsuleId);
  });

  it("caps reranker candidates and preserves retrieval scores on cited references", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Reranker Budget Capsule",
      capsuleId: "cap-reranker-budget",
      sourceId: "src-reranker-budget",
      text: "alpha beta first reference. alpha beta second reference. alpha beta third reference.",
      chunkingOptions: { maxTokens: 4, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "reranker-budget-project");
    const created = rescueStore.createChat(project.path, "Reranker budget", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const adapter = scriptedAdapter();
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
        grounding: { maxPromptReferences: 2, maxRerankCandidates: 3 },
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://reranker.example/v1",
          apiKey: "reranker-test-key",
          timeoutMs: 30_000,
        },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => answerModel("Alpha beta [1]. Alpha beta [2].", "reranker-budget"),
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
      rerankRequest: (request) => {
        // The reranker judges the configured pool (3), wider than the answer keeps (2) (#4821).
        expect(request.topN).toBe(2);
        expect(request.documents).toHaveLength(3);
        return Promise.resolve({
          ok: true,
          value: {
            modelId: "qwen3-reranker",
            // The third passage, outside the two the answer keeps by fused order, ranks first.
            results: [
              { index: 2, relevanceScore: 42 },
              { index: 0, relevanceScore: 41 },
            ],
          },
        });
      },
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]", "[2]"]);
    // The reranker's first pick (the third fused passage, judged only because the pool is wider
    // than the answer) leads although its fused score is lower.
    const [first, second] = answer.citations.map((citation) => citation.score);
    expect(first).toBeLessThan(second ?? 0);
    expect(answer.citations.map((citation) => citation.score)).not.toContain(42);
    expect(answer.citations.map((citation) => citation.score)).not.toContain(41);
    expect(answer.citations.every((citation) => citation.score >= 0 && citation.score <= 1)).toBe(
      true,
    );
    expect(answer.contextPack).toMatchObject({
      referenceBudget: 2,
      referencesUsed: 2,
      reranker: {
        status: "applied",
        candidateCount: 3,
        documentCount: 3,
        keptCount: 2,
      },
    });
  });

  it("does not prepare external reranker requests when policy denies external reranking", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Reranker Policy Capsule",
      capsuleId: "cap-reranker-policy",
      sourceId: "src-reranker-policy",
      text: "alpha beta policy reranker evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
      modelUsePolicy: externalRerankingDeniedPolicy(),
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "reranker-policy-project");
    const created = rescueStore.createChat(project.path, "Reranker policy", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const fakeModel: ModelPort = {
      call: () =>
        Promise.resolve({
          modelId: "chat-model",
          content: "The alpha beta policy evidence is sufficient [1].",
          finishReason: "stop" as const,
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "reranker-policy",
            promptTokens: 5,
            completionTokens: 12,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        }),
    };
    const adapter = scriptedAdapter();
    let rerankCalls = 0;
    const deps: UiHandlerDeps = {
      config: {
        providers: [
          {
            modelId: "chat-model",
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
          {
            modelId: embeddingModelId,
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: "chat-model",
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
          {
            id: embeddingModelId,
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
            throughputHint: "test",
            preferredUseCases: [],
            knownLimitations: [],
          },
        ],
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://reranker.example/v1",
          apiKey: "reranker-test-key",
          timeoutMs: 30_000,
        },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
      rerankRequest: () => {
        rerankCalls += 1;
        throw new Error("reranker must not be called when policy denies external reranking");
      },
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(rerankCalls).toBe(0);
    expect(answer.contextPack.reranker).toEqual({
      status: "denied",
      mode: "local-only",
      candidateCount: 1,
      documentCount: 0,
      keptCount: 1,
      failureKind: "policy-denied",
      latencyMs: 0,
    });
    expect(answer.retrievalActivity?.pods[0]).toMatchObject({
      state: "degraded",
      reasonCodes: ["searched", "policy-denied"],
    });
    expect(answer.retrievalActivity?.pods[0]?.modes).toContain("sealed");
  });

  it("denies external reranking across a mixed capsule-set while synthesis proceeds (deny-wins)", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const setId = "set-mixed-external-rerank-deny" as CapsuleSetId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const open = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Open Rerank Member",
      capsuleId: "cap-open-rerank-member",
      sourceId: "src-open-rerank-member",
      text: "alpha beta open member evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
      modelUsePolicy: standardPodModelUsePolicy(),
    });
    const restricted = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Rerank-Restricted Member",
      capsuleId: "cap-rerank-restricted-member",
      sourceId: "src-rerank-restricted-member",
      text: "alpha beta restricted member evidence",
      chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
      modelUsePolicy: externalRerankingDeniedPolicy(),
    });
    updateCapsuleState(knowledgeStore, open.capsuleId, "ready");
    updateCapsuleState(knowledgeStore, restricted.capsuleId, "ready");
    createCapsuleSet(knowledgeStore, {
      id: setId,
      displayName: "Mixed External Rerank Deny Set",
      tags: [],
      capsuleIds: [open.capsuleId, restricted.capsuleId],
    });
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "mixed-external-rerank-deny-project");
    const created = rescueStore.createChat(
      project.path,
      "Mixed external rerank deny",
      "chat-model",
    );
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule-set", capsuleSetId: setId, connectedAtMs: 1 },
    });
    const adapter = scriptedAdapter();
    let rerankCalls = 0;
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://reranker.example/v1",
          apiKey: "reranker-test-key",
          timeoutMs: 30_000,
        },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => answerModel("Alpha beta evidence [1].", "mixed-external-rerank-deny"),
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: adapter.request,
      rerankRequest: () => {
        rerankCalls += 1;
        throw new Error(
          "reranker must not be called when any set member denies external reranking",
        );
      },
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    // Deny-wins: a single member that denies external reranking vetoes the provider call for the whole
    // fused candidate set, yet synthesis still proceeds over the preserved order (#1923 / #1924).
    expect(rerankCalls).toBe(0);
    expect(answer.contextPack.reranker).toEqual({
      status: "denied",
      mode: "local-only",
      candidateCount: 1,
      documentCount: 0,
      keptCount: 1,
      failureKind: "policy-denied",
      latencyMs: 0,
    });
  });

  it("preserves fused order without preparing reranker documents when no reranker is configured", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "No Reranker Capsule",
      capsuleId: "cap-no-reranker",
      sourceId: "src-no-reranker",
      text: "alpha beta no reranker first. alpha beta no reranker second. alpha beta third.",
      chunkingOptions: { maxTokens: 4, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "no-reranker-project");
    const created = rescueStore.createChat(project.path, "No reranker", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
        grounding: { maxPromptReferences: 2 },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => answerModel("Alpha beta [1]. Alpha beta [2].", "no-reranker"),
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: scriptedAdapter().request,
      rerankRequest: () => {
        throw new Error("reranker must not be called without a configured reranker");
      },
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    // Byte-diff pin (issue #2567 D5). `candidateCount` is the FULL fused reference pool (8), not
    // the provider subset capped at maxPromptReferences — the unconfigured reranker never had a
    // provider subset. This matches the pre-facade single-scope contract exactly.
    expect(answer.contextPack.reranker).toEqual({
      status: "disabled",
      mode: "none",
      candidateCount: 8,
      documentCount: 0,
      keptCount: 2,
      failureKind: "not-configured",
      latencyMs: 0,
    });
    // A reranker that was simply never configured is a fully-supported install state — it
    // must NOT degrade the Knowledge Pod activity row (#1922 regression: the single-scope path now
    // matches the hybrid path, which already suppresses not-configured). The redacted diagnostics
    // still surface on the context pack for observability, but the activity pod stays "searched".
    expect(answer.retrievalActivity?.summary.degradedCount).toBe(0);
    expect(answer.retrievalActivity?.pods[0]).toMatchObject({
      state: "searched",
      reasonCodes: ["searched"],
    });
    expect(answer.retrievalActivity?.pods[0]?.reasonCodes).not.toContain("reranker-unavailable");
    expect(answer.contextPack).toMatchObject({
      referenceBudget: 2,
      referencesUsed: 2,
    });
    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]", "[2]"]);
  });

  it.each([
    {
      kind: "timeout" as const,
      status: "unavailable" as const,
      reasonCode: "reranker-unavailable",
    },
    {
      kind: "cancelled" as const,
      status: "unavailable" as const,
      reasonCode: "reranker-unavailable",
    },
    {
      kind: "invalid-response" as const,
      status: "invalid-response" as const,
      reasonCode: "reranker-invalid-response",
    },
  ])(
    "preserves fused order and degrades activity when the configured reranker returns $kind",
    async ({ kind, status, reasonCode }) => {
      const embeddingModelId = "text-embedding-3-small";
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
      });
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Failed Reranker Capsule",
        capsuleId: `cap-reranker-${kind}` as KnowledgeCapsuleId,
        sourceId: `src-reranker-${kind}` as KnowledgeSourceId,
        text: "alpha beta failed reranker first. alpha beta failed reranker second.",
        chunkingOptions: { maxTokens: 4, minTokens: 0, overlapTokens: 0 },
      });
      updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
      knowledgeStore.close();

      const project = rescueStore.createProject(rescueTmp, `reranker-${kind}-project`);
      const created = rescueStore.createChat(project.path, `Reranker ${kind}`, "chat-model");
      const chat = rescueStore.updateChat(created.id, {
        localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
      });
      let rerankCalls = 0;
      const deps: UiHandlerDeps = {
        config: {
          providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
          circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
          capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
          grounding: { maxPromptReferences: 2, maxRerankCandidates: 2 },
          reranker: {
            modelId: "qwen3-reranker",
            baseUrl: "https://reranker.example/v1",
            apiKey: "reranker-test-key",
            timeoutMs: 30_000,
          },
        },
        configPresent: true,
        evidenceStore: {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        env: {},
        redactor: (value: unknown): unknown => value,
        registry: createRunRegistry(),
        modelPortFactory: () => answerModel("Alpha beta [1]. Alpha beta [2].", `reranker-${kind}`),
        store: rescueStore,
        uiDbPath: join(rescueTmp, "keiko-ui.db"),
        localKnowledgeEmbeddingRequest: scriptedAdapter().request,
        rerankRequest: (request) => {
          rerankCalls += 1;
          expect(request.documents).toHaveLength(2);
          return Promise.resolve({ ok: false, kind });
        },
      };

      const result = await handleLocalKnowledgeGroundedAsk(
        chat,
        { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
        deps,
        new AbortController().signal,
      );

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const answer = result.body as Extract<
        GroundedAnswer,
        { readonly groundingKind: "local-knowledge" }
      >;
      expect(rerankCalls).toBe(1);
      expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]", "[2]"]);
      // Byte-diff pin (issue #2567 D5): toEqual, NOT toMatchObject — an ADDED diagnostics field is a
      // wire change on the grounded-answer contract and must fail here rather than pass silently.
      expect(answer.contextPack.reranker).toEqual({
        status,
        mode: "provider-backed",
        candidateCount: 2,
        documentCount: 2,
        keptCount: 2,
        failureKind: kind,
        latencyMs: ANY_LATENCY_MS,
      });
      expect(JSON.stringify(answer.contextPack.reranker)).not.toContain("reranker.example");
      expect(JSON.stringify(answer.contextPack.reranker)).not.toContain("reranker-test-key");
      expect(answer.retrievalActivity?.pods[0]).toMatchObject({
        state: "degraded",
        reasonCodes: ["searched", reasonCode],
      });
    },
  );

  // The "invalid-response" case above is a TRANSPORT-level outcome, so it short-circuits before
  // applyRerankMapping ever runs. This journey instead returns a transport-SUCCESSFUL response whose
  // indices are unusable (duplicate index 0) — the only route by which the mapping guard itself can
  // produce the caller-visible "invalid-response" status.
  it("degrades to fused order for a transport-successful duplicate-index response", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Duplicate Index Capsule",
      capsuleId: "cap-reranker-duplicate",
      sourceId: "src-reranker-duplicate",
      text: "alpha beta duplicate index first. alpha beta duplicate index second.",
      chunkingOptions: { maxTokens: 4, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "reranker-duplicate-project");
    const created = rescueStore.createChat(project.path, "Reranker duplicate", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    let rerankCalls = 0;
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
        grounding: { maxPromptReferences: 2, maxRerankCandidates: 2 },
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://reranker.example/v1",
          apiKey: "reranker-test-key",
          timeoutMs: 30_000,
        },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => answerModel("Alpha beta [1]. Alpha beta [2].", "reranker-duplicate"),
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: scriptedAdapter().request,
      rerankRequest: () => {
        rerankCalls += 1;
        return Promise.resolve({
          ok: true,
          value: { modelId: "qwen3-reranker", results: [{ index: 0 }, { index: 0 }] },
        });
      },
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(rerankCalls).toBe(1);
    // Fallback is the preserved fused order, not the unusable provider ordering.
    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]", "[2]"]);
    expect(answer.contextPack.reranker).toEqual({
      status: "invalid-response",
      mode: "provider-backed",
      candidateCount: 2,
      documentCount: 2,
      keptCount: 2,
      failureKind: "invalid-response",
      latencyMs: ANY_LATENCY_MS,
    });
    expect(answer.retrievalActivity?.pods[0]).toMatchObject({
      state: "degraded",
      reasonCodes: ["searched", "reranker-invalid-response"],
    });
  });
});

describe("reranker reference selection helpers (#1922 / #1925 / #1926)", () => {
  const limits = { ...DEFAULT_GROUNDING_LIMITS, maxPromptReferences: 4 };

  it("no-op fallback preserves fused reference order and caps at the budget", () => {
    const references = [ref(1), ref(2), ref(3), ref(4), ref(5)];
    // A reverse / shuffle / dedupe mutation of the no-op path would fail this exact-order assertion.
    expect(fallbackReferenceSelection(references, limits).map((r) => String(r.chunkId))).toEqual([
      "chunk-1",
      "chunk-2",
      "chunk-3",
      "chunk-4",
    ]);
  });

  it("applies a valid provider reordering strictly by returned index", () => {
    const references = [ref(1), ref(2), ref(3)];
    const reranked = applyReferenceRerankResults(
      references,
      [{ index: 2 }, { index: 0 }, { index: 1 }],
      limits,
    );
    expect(reranked?.map((r) => String(r.chunkId))).toEqual(["chunk-3", "chunk-1", "chunk-2"]);
  });

  it("rejects malformed provider index mappings so the caller falls back to fused order", () => {
    const references = [ref(1), ref(2)];
    // Duplicate, out-of-range, and non-integer indices must all reject to undefined (→ invalid-response).
    expect(
      applyReferenceRerankResults(references, [{ index: 0 }, { index: 0 }], limits),
    ).toBeUndefined();
    expect(applyReferenceRerankResults(references, [{ index: 5 }], limits)).toBeUndefined();
    expect(applyReferenceRerankResults(references, [{ index: 1.5 }], limits)).toBeUndefined();
  });

  it("returns undefined for empty provider results but an empty selection for empty references", () => {
    expect(applyReferenceRerankResults([ref(1)], [], limits)).toBeUndefined();
    expect(applyReferenceRerankResults([], [{ index: 0 }], limits)).toEqual([]);
  });
});

describe("local-knowledge retrieval activity", () => {
  it("short-circuits answer synthesis before resolving a model when policy denies it", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Sealed Synthesis Capsule",
      capsuleId: "cap-policy-denied-synthesis",
      sourceId: "src-policy-denied-synthesis",
      modelUsePolicy: sealedLocalPodModelUsePolicy(),
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "policy-denied-synthesis-project");
    const created = rescueStore.createChat(project.path, "Policy denied", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => {
        throw new Error("model must not be resolved for policy-denied synthesis");
      },
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(answer.noEvidence).toBe(true);
    expect(answer.noEvidenceReason).toBe("policy-denied");
    expect(answer.retrievalActivity?.pods[0]).toMatchObject({
      state: "denied",
      modes: ["local-only", "sealed"],
      reasonCodes: ["policy-denied"],
    });
  });

  it("redacts unsafe pod metadata without dropping retrieval activity", async () => {
    const unsafeCapsuleId = "owner@example.com" as KnowledgeCapsuleId;
    const unsafeSourceId = "source@example.com" as KnowledgeSourceId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "owner@example.com",
        capsuleId: unsafeCapsuleId,
        sourceId: unsafeSourceId,
      });
      const capsuleValue = requireCapsule(knowledgeStore, unsafeCapsuleId);
      const input = {
        store: knowledgeStore,
        sources: [
          {
            selected: selectedActivityScope(capsuleValue),
            result: {
              references: [retrievalActivityReference(unsafeCapsuleId, unsafeSourceId)],
              citationCounts: new Map([[String(unsafeCapsuleId), 1]]),
              noEvidence: false,
            },
          },
        ],
      } as const;

      const activity = buildKnowledgePodRetrievalActivity(input);
      expect(activity.pods[0]).toMatchObject({
        displayName: "Knowledge Pod",
        counts: { referenceCount: 1, citationCount: 1 },
      });
      expect(activity.pods[0]?.podId).toMatch(/^pod-[a-f0-9]{16}$/u);
      expect(activity.pods[0]?.sourceIds[0]).toMatch(/^source-[a-f0-9]{16}$/u);
      expect(JSON.stringify(activity)).not.toContain("owner@example.com");
      expect(JSON.stringify(activity)).not.toContain("source@example.com");
      expect(tryBuildKnowledgePodRetrievalActivity(input)).toEqual(activity);
    } finally {
      knowledgeStore.close();
    }
  });

  it("redacts an unsafe scope label in the context pack on the real-evidence path, not only no-evidence", async () => {
    // buildNoEvidenceAnswer already gated its scopeLabel through the evidence-safe-text predicate;
    // buildLocalKnowledgeContextPack (the real-evidence/happy path) only whitespace-collapsed and
    // ran the audit/secret redactor, so a pod display name containing a filesystem path or PII
    // (not a known secret shape) reached this client-facing field verbatim.
    const unsafeDisplayName = "owner@example.com /Users/alice/private/plan.pdf";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: unsafeDisplayName,
      capsuleId: "cap-unsafe-scope-label",
      sourceId: "src-unsafe-scope-label",
      text: "alpha beta unsafe scope label evidence",
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "unsafe-scope-label-project");
    const created = rescueStore.createChat(project.path, "Unsafe scope label", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const embeddingModelId = "text-embedding-3-small";
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () =>
        answerModel("Alpha beta unsafe scope label [1].", "unsafe-scope-label"),
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: scriptedAdapter().request,
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(answer.noEvidence).toBe(false);
    expect(answer.contextPack.scopeLabel).toBe("Knowledge Pod");
    const serialized = JSON.stringify(answer);
    expect(serialized).not.toContain("owner@example.com");
    expect(serialized).not.toContain("/Users/alice/private");
  });

  it("returns redacted not-ready activity when unsafe state-failure metadata is present", async () => {
    const unsafeCapsuleId = "state-owner@example.com" as KnowledgeCapsuleId;
    const unsafeSourceId = "state-source@example.com" as KnowledgeSourceId;
    const unsafeDisplayName =
      "state-owner@example.com /Users/alice/private/pod.md https://reranker.example/v1 sk-rerank-secret";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    await seedCapsuleWithVectors(knowledgeStore, {
      displayName: unsafeDisplayName,
      capsuleId: unsafeCapsuleId,
      sourceId: unsafeSourceId,
    });
    updateCapsuleState(knowledgeStore, unsafeCapsuleId, "indexing");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "unsafe-activity-project");
    const created = rescueStore.createChat(project.path, "Unsafe activity", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: unsafeCapsuleId, connectedAtMs: 1 },
    });
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => {
        throw new Error("model must not be called for state-failure activity");
      },
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "What is indexed?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(answer.noEvidence).toBe(true);
    expect(answer.retrievalActivity?.pods[0]).toMatchObject({
      displayName: "Knowledge Pod",
      state: "unavailable",
      reasonCodes: ["indexing-in-progress"],
    });
    expect(answer.retrievalActivity?.pods[0]?.podId).toMatch(/^pod-[a-f0-9]{16}$/u);
    expect(answer.contextPack.scopeLabel).toBe("Knowledge Pod");
    const serialized = JSON.stringify(answer);
    expect(serialized).not.toContain("state-owner@example.com");
    expect(serialized).not.toContain("state-source@example.com");
    expect(serialized).not.toContain("/Users/alice/private");
    expect(serialized).not.toContain("reranker.example");
    expect(serialized).not.toContain("sk-rerank-secret");
  });

  it("maps retrieval diagnostics modes to activity modes", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Activity Mode Capsule",
        capsuleId: "cap-activity-modes",
        sourceId: "src-activity-modes",
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const selected = selectedActivityScope(capsuleValue);
      const cases = [
        ["hybrid", ["local-only", "hybrid", "lexical", "vector"]],
        ["dense-only", ["local-only", "vector"]],
        ["lexical-only", ["local-only", "lexical"]],
        ["lexical-degraded", ["local-only", "lexical"]],
      ] as const;

      for (const [mode, expectedModes] of cases) {
        const activity = buildKnowledgePodRetrievalActivity({
          store: knowledgeStore,
          sources: [
            {
              selected,
              result: {
                references: [],
                citationCounts: new Map(),
                noEvidence: false,
                retrievalDiagnostics: activityDiagnostics(mode),
              },
            },
          ],
        });
        expect(activity.pods[0]?.modes).toEqual(expectedModes);
      }
    } finally {
      knowledgeStore.close();
    }
  });

  it("AUDIT-E1817-003: maps a resolved retrieval strategy to an activity mode", async () => {
    // retrievalDiagnostics.strategy ("balanced" | "exact" | "broad") was computed and
    // unit-tested at the retrieval layer but never reached the operator-facing Knowledge Pod
    // retrieval-activity summary. "balanced" is the default and carries no extra signal.
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Activity Strategy Capsule",
        capsuleId: "cap-activity-strategy",
        sourceId: "src-activity-strategy",
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const selected = selectedActivityScope(capsuleValue);
      const cases = [
        ["balanced", ["local-only", "hybrid", "lexical", "vector"]],
        ["exact", ["local-only", "hybrid", "lexical", "vector", "exact"]],
        ["broad", ["local-only", "hybrid", "lexical", "vector", "broad"]],
      ] as const;

      for (const [strategy, expectedModes] of cases) {
        const activity = buildKnowledgePodRetrievalActivity({
          store: knowledgeStore,
          sources: [
            {
              selected,
              result: {
                references: [],
                citationCounts: new Map(),
                noEvidence: false,
                retrievalDiagnostics: { ...activityDiagnostics("hybrid"), strategy },
              },
            },
          ],
        });
        expect(activity.pods[0]?.modes).toEqual(expectedModes);
      }
    } finally {
      knowledgeStore.close();
    }
  });

  it("uses enforced no-evidence reasons in retrieval activity", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Empty Answer Activity Capsule",
        capsuleId: "cap-empty-answer-activity",
        sourceId: "src-empty-answer-activity",
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const selected = selectedActivityScope(capsuleValue);
      const reference = retrievalActivityReference(seeded.capsuleId, seeded.sourceId);
      const grounded = result({ answer: "   ", references: [reference] });
      const activity = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected,
            result: retrievalActivityResultFromScoped(
              grounded,
              [],
              enforcedNoEvidenceReason(grounded),
            ),
          },
        ],
      });

      expect(activity.pods[0]).toMatchObject({
        state: "searched",
        reasonCodes: ["searched", "empty-answer"],
        counts: { referenceCount: 1, citationCount: 0 },
      });
    } finally {
      knowledgeStore.close();
    }
  });

  it("marks selected pods without retrieved references as not selected", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const first = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Selected Pod",
        capsuleId: "cap-selected-activity",
        sourceId: "src-selected-activity",
      });
      const second = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Filtered Pod",
        capsuleId: "cap-filtered-activity",
        sourceId: "src-filtered-activity",
      });
      const selected: SelectedLocalKnowledgeScope = {
        capsules: [
          requireCapsule(knowledgeStore, first.capsuleId),
          requireCapsule(knowledgeStore, second.capsuleId),
        ],
        scopeKind: "capsule-set",
        scopeLabel: "Activity Set",
      };
      const activity = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected,
            result: {
              references: [retrievalActivityReference(first.capsuleId, first.sourceId)],
              citationCounts: new Map([[String(first.capsuleId), 1]]),
              noEvidence: false,
            },
          },
        ],
      });

      expect(activity.summary.notSelectedCount).toBe(1);
      expect(activity.pods.find((pod) => pod.podId === second.capsuleId)).toMatchObject({
        state: "not-selected",
        reasonCodes: ["not-selected"],
        counts: { referenceCount: 0, citationCount: 0 },
      });
    } finally {
      knowledgeStore.close();
    }
  });

  it.each([true, false])(
    "attributes a cut only to its own Pod (initial passage: %s)",
    async (initial) => {
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
      });
      try {
        const shortened = await seedCapsuleWithVectors(knowledgeStore, {
          displayName: "Shortened Member",
          capsuleId: "cap-shortened-member",
          sourceId: "src-shortened-member",
        });
        const whole = await seedCapsuleWithVectors(knowledgeStore, {
          displayName: "Whole Member",
          capsuleId: "cap-whole-member",
          sourceId: "src-whole-member",
        });
        const selected: SelectedLocalKnowledgeScope = {
          capsules: [
            requireCapsule(knowledgeStore, shortened.capsuleId),
            requireCapsule(knowledgeStore, whole.capsuleId),
          ],
          scopeKind: "capsule-set",
          scopeLabel: "Activity Set",
        };
        const references = [
          ...(initial ? [retrievalActivityReference(shortened.capsuleId, shortened.sourceId)] : []),
          retrievalActivityReference(whole.capsuleId, whole.sourceId),
        ];
        const grounded = {
          ...result({ answer: "No evidence found in the selected scope.", references }),
          passagesShortened: true,
          shortenedCapsuleIds: new Set([shortened.capsuleId]),
        };
        const activity = buildKnowledgePodRetrievalActivity({
          store: knowledgeStore,
          sources: [
            {
              selected,
              result: retrievalActivityResultFromScoped(grounded, [], "passages-shortened"),
            },
          ],
        });
        const [shortenedPod, wholePod] = [shortened, whole].map(({ capsuleId }) =>
          activity.pods.find(({ podId }) => podId === capsuleId),
        );
        expect(shortenedPod).toMatchObject({
          state: "searched",
          reasonCodes: ["searched", "passages-shortened"],
        });
        expect(wholePod).toMatchObject({ state: "searched", reasonCodes: ["searched"] });
      } finally {
        knowledgeStore.close();
      }
    },
  );

  it("keeps mixed-readiness set activity reasons on the affected members", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const ready = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Ready Set Member",
        capsuleId: "cap-ready-set-member",
        sourceId: "src-ready-set-member",
      });
      const indexing = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Indexing Set Member",
        capsuleId: "cap-indexing-set-member",
        sourceId: "src-indexing-set-member",
      });
      const sealed = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Sealed During Indexing Member",
        capsuleId: "cap-sealed-during-indexing-member",
        sourceId: "src-sealed-during-indexing-member",
        modelUsePolicy: sealedLocalPodModelUsePolicy(),
      });
      updateCapsuleState(knowledgeStore, ready.capsuleId, "ready");
      updateCapsuleState(knowledgeStore, indexing.capsuleId, "indexing");
      updateCapsuleState(knowledgeStore, sealed.capsuleId, "ready");
      const selected: SelectedLocalKnowledgeScope = {
        capsules: [
          requireCapsule(knowledgeStore, ready.capsuleId),
          requireCapsule(knowledgeStore, indexing.capsuleId),
          requireCapsule(knowledgeStore, sealed.capsuleId),
        ],
        scopeKind: "capsule-set",
        scopeLabel: "Mixed Readiness Set",
      };

      const activity = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [],
        skipped: [{ selected, reason: "indexing-in-progress" }],
      });

      expect(activity.pods.find((pod) => pod.podId === ready.capsuleId)).toMatchObject({
        state: "skipped",
        reasonCodes: ["source-skipped"],
      });
      expect(activity.pods.find((pod) => pod.podId === indexing.capsuleId)).toMatchObject({
        state: "unavailable",
        reasonCodes: ["indexing-in-progress"],
      });
      expect(activity.pods.find((pod) => pod.podId === sealed.capsuleId)).toMatchObject({
        state: "denied",
        reasonCodes: ["policy-denied"],
      });
    } finally {
      knowledgeStore.close();
    }
  });

  it("preserves distinct member skip reasons for real capsule-set grounded asks", async () => {
    const setId = "set-mixed-grounded-activity" as CapsuleSetId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const ready = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Ready Grounded Set Member",
      capsuleId: "cap-ready-grounded-set-member",
      sourceId: "src-ready-grounded-set-member",
    });
    const indexing = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Indexing Grounded Set Member",
      capsuleId: "cap-indexing-grounded-set-member",
      sourceId: "src-indexing-grounded-set-member",
    });
    const sealed = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Sealed Grounded Set Member",
      capsuleId: "cap-sealed-grounded-set-member",
      sourceId: "src-sealed-grounded-set-member",
      modelUsePolicy: sealedLocalPodModelUsePolicy(),
    });
    updateCapsuleState(knowledgeStore, ready.capsuleId, "ready");
    updateCapsuleState(knowledgeStore, indexing.capsuleId, "indexing");
    updateCapsuleState(knowledgeStore, sealed.capsuleId, "ready");
    createCapsuleSet(knowledgeStore, {
      id: setId,
      displayName: "Mixed Grounded Activity Set",
      tags: [],
      capsuleIds: [ready.capsuleId, indexing.capsuleId, sealed.capsuleId],
    });
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "mixed-grounded-activity-project");
    const created = rescueStore.createChat(project.path, "Mixed grounded activity", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule-set", capsuleSetId: setId, connectedAtMs: 1 },
    });
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => {
        throw new Error("model must not be called for set state-failure activity");
      },
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "Which set members can answer?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    expect(answer.noEvidenceReason).toBe("indexing-in-progress");
    expect(
      answer.retrievalActivity?.pods.find((pod) => pod.podId === ready.capsuleId),
    ).toMatchObject({
      state: "skipped",
      reasonCodes: ["source-skipped"],
    });
    expect(
      answer.retrievalActivity?.pods.find((pod) => pod.podId === indexing.capsuleId),
    ).toMatchObject({
      state: "unavailable",
      reasonCodes: ["indexing-in-progress"],
    });
    expect(
      answer.retrievalActivity?.pods.find((pod) => pod.podId === sealed.capsuleId),
    ).toMatchObject({
      state: "denied",
      reasonCodes: ["policy-denied"],
    });
    expect(JSON.stringify(answer.retrievalActivity)).not.toContain("Which set members can answer?");
  });

  it("keeps set-level policy denial on the sealed member instead of every member", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const standard = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Standard Set Member",
        capsuleId: "cap-standard-set-member",
        sourceId: "src-standard-set-member",
      });
      const sealed = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Sealed Set Member",
        capsuleId: "cap-sealed-set-member",
        sourceId: "src-sealed-set-member",
        modelUsePolicy: sealedLocalPodModelUsePolicy(),
      });
      updateCapsuleState(knowledgeStore, standard.capsuleId, "ready");
      updateCapsuleState(knowledgeStore, sealed.capsuleId, "ready");
      const selected: SelectedLocalKnowledgeScope = {
        capsules: [
          requireCapsule(knowledgeStore, standard.capsuleId),
          requireCapsule(knowledgeStore, sealed.capsuleId),
        ],
        scopeKind: "capsule-set",
        scopeLabel: "Mixed Policy Set",
      };

      const activity = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [],
        skipped: [{ selected, reason: "policy-denied" }],
      });

      expect(activity.pods.find((pod) => pod.podId === standard.capsuleId)).toMatchObject({
        state: "skipped",
        modes: ["local-only"],
        reasonCodes: ["source-skipped"],
      });
      expect(activity.pods.find((pod) => pod.podId === sealed.capsuleId)).toMatchObject({
        state: "denied",
        modes: ["local-only", "sealed"],
        reasonCodes: ["policy-denied"],
      });
    } finally {
      knowledgeStore.close();
    }
  });

  it("caches Knowledge Pod summaries across repeated activity scopes", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const capsules: KnowledgeCapsule[] = [];
      for (let index = 0; index < 16; index += 1) {
        const id = String(index).padStart(2, "0");
        const seeded = await seedCapsuleWithVectors(knowledgeStore, {
          displayName: `Cached Activity Pod ${id}`,
          capsuleId: `cap-cache-${id}`,
          sourceId: `src-cache-${id}`,
          documentId: `doc-cache-${id}`,
          contentHash: id.repeat(32),
        });
        capsules.push(requireCapsule(knowledgeStore, seeded.capsuleId));
      }
      const selected: SelectedLocalKnowledgeScope = {
        capsules,
        scopeKind: "capsule-set",
        scopeLabel: "Cached Activity Set",
      };
      // AUDIT-E1816-002: these 16 capsules are repeated across 16 sources on purpose, to exercise
      // the summary cache — buildKnowledgePodRetrievalActivity now merges the resulting duplicate
      // podId rows into 16 unique pods, so a further 10 genuinely distinct capsules are added below
      // to still exceed MAX_RETRIEVAL_ACTIVITY_PODS and exercise the overflow/collapse path.
      const extraCapsules: KnowledgeCapsule[] = [];
      for (let index = 0; index < 10; index += 1) {
        const id = String(index).padStart(2, "0");
        const seeded = await seedCapsuleWithVectors(knowledgeStore, {
          displayName: `Extra Activity Pod ${id}`,
          capsuleId: `cap-cache-extra-${id}`,
          sourceId: `src-cache-extra-${id}`,
          documentId: `doc-cache-extra-${id}`,
          contentHash: id.repeat(32),
        });
        extraCapsules.push(requireCapsule(knowledgeStore, seeded.capsuleId));
      }
      let prepareCalls = 0;
      const restorePrepare = countPrepareCalls(knowledgeStore._internal.db, () => {
        prepareCalls += 1;
      });
      try {
        const activity = buildKnowledgePodRetrievalActivity({
          store: knowledgeStore,
          sources: [
            ...Array.from({ length: 16 }, () => ({
              selected,
              result: {
                references: [],
                citationCounts: new Map(),
                noEvidence: false,
                retrievalDiagnostics: activityDiagnostics("hybrid"),
              },
            })),
            ...extraCapsules.map((capsule) => ({
              selected: selectedActivityScope(capsule),
              result: {
                references: [],
                citationCounts: new Map(),
                noEvidence: false,
                retrievalDiagnostics: activityDiagnostics("hybrid"),
              },
            })),
          ],
        });
        expect(activity.summary.searchedCount).toBe(26);
        expect(activity.pods).toHaveLength(24);
        expect(activity.pods.at(-1)).toMatchObject({
          podKind: "pod-set",
          displayName: "3 additional Knowledge Pods",
          state: "skipped",
          reasonCodes: ["max-sources-exceeded"],
        });
      } finally {
        restorePrepare();
      }
      expect(prepareCalls).toBeLessThan(128);
    } finally {
      knowledgeStore.close();
    }
  });

  it("AUDIT-E1821-002: collapses overflow pods into one aggregate that sums denied/unavailable evidence", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const capsules: KnowledgeCapsule[] = [];
      const sourceIds: KnowledgeSourceId[] = [];
      for (let index = 0; index < 26; index += 1) {
        const id = String(index).padStart(2, "0");
        const sourceId = `src-overflow-${id}` as KnowledgeSourceId;
        const seeded = await seedCapsuleWithVectors(knowledgeStore, {
          displayName: `Overflow Pod ${id}`,
          capsuleId: `cap-overflow-${id}`,
          sourceId,
          documentId: `doc-overflow-${id}`,
          contentHash: id.repeat(32),
        });
        capsules.push(requireCapsule(knowledgeStore, seeded.capsuleId));
        sourceIds.push(sourceId);
      }
      // The first 23 pods stay visible (MAX_RETRIEVAL_ACTIVITY_PODS - 1); the final 3 are pushed
      // into the collapsed overflow pod. Two of the three carry denied/unavailable evidence so the
      // aggregate must still surface their reference/citation counts instead of silently dropping
      // them under the generic "skipped" collapse state.
      const searchedSource = (
        capsule: KnowledgeCapsule,
        sourceId: KnowledgeSourceId,
      ): KnowledgePodRetrievalActivitySourceInput => ({
        selected: selectedActivityScope(capsule),
        result: {
          references: [retrievalActivityReference(capsule.id, sourceId)],
          citationCounts: new Map([[String(capsule.id), 1]]),
          noEvidence: false,
        },
      });
      const deniedSource = (
        capsule: KnowledgeCapsule,
        sourceId: KnowledgeSourceId,
      ): KnowledgePodRetrievalActivitySourceInput => ({
        selected: selectedActivityScope(capsule),
        result: {
          references: [retrievalActivityReference(capsule.id, sourceId)],
          citationCounts: new Map<string, number>(),
          noEvidence: true,
          reason: "answer-grounding-rejected" as const,
        },
      });
      const unavailableSource = (
        capsule: KnowledgeCapsule,
      ): KnowledgePodRetrievalActivitySourceInput => ({
        selected: selectedActivityScope(capsule),
        result: {
          references: [],
          citationCounts: new Map<string, number>(),
          noEvidence: true,
          reason: "no-vectors" as const,
        },
      });
      const capsuleAt = (index: number): KnowledgeCapsule => {
        const found = capsules.at(index);
        if (found === undefined) throw new Error(`missing capsule at index ${String(index)}`);
        return found;
      };
      const sourceIdAt = (index: number): KnowledgeSourceId => {
        const found = sourceIds.at(index);
        if (found === undefined) throw new Error(`missing source id at index ${String(index)}`);
        return found;
      };
      const visible = capsules
        .slice(0, 23)
        .map((capsule, index) => searchedSource(capsule, sourceIdAt(index)));
      const overflowSearched = searchedSource(capsuleAt(23), sourceIdAt(23));
      const overflowDenied = deniedSource(capsuleAt(24), sourceIdAt(24));
      const overflowUnavailable = unavailableSource(capsuleAt(25));

      const activity = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [...visible, overflowSearched, overflowDenied, overflowUnavailable],
      });

      expect(activity.pods).toHaveLength(24);
      const collapsedPod = activity.pods.at(-1);
      expect(collapsedPod).toMatchObject({
        podKind: "pod-set",
        displayName: "3 additional Knowledge Pods",
        state: "skipped",
        reasonCodes: ["max-sources-exceeded"],
      });
      // The collapsed aggregate's counts must be the sum of the three collapsed pods (one
      // searched with 1 reference/1 citation, one denied with 1 reference/0 citations, one
      // unavailable with 0 references/0 citations) so denied/unavailable evidence is not silently
      // dropped behind the generic "skipped" collapse state.
      expect(collapsedPod?.counts.referenceCount).toBe(2);
      expect(collapsedPod?.counts.citationCount).toBe(1);
    } finally {
      knowledgeStore.close();
    }
  });

  it.each([1, 25])(
    "keeps actionable refusals visible within the activity cap (%s refused)",
    async (refusedCount) => {
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
      });
      try {
        const capsules: KnowledgeCapsule[] = [];
        for (let index = 0; index < 26; index += 1) {
          const id = String(index).padStart(2, "0");
          const seeded = await seedCapsuleWithVectors(knowledgeStore, {
            displayName: `Bounded activity Pod ${id}`,
            capsuleId: `cap-bounded-${id}`,
            sourceId: `src-bounded-${id}`,
            documentId: `doc-bounded-${id}`,
          });
          capsules.push(requireCapsule(knowledgeStore, seeded.capsuleId));
        }
        const refused = capsules.slice(-refusedCount);
        const activity = buildKnowledgePodRetrievalActivity({
          store: knowledgeStore,
          sources: [
            {
              selected: { capsules, scopeKind: "capsule-set", scopeLabel: "Bounded activity" },
              result: {
                references: [],
                citationCounts: new Map(),
                noEvidence: false,
                retrievalDiagnostics: {
                  ...activityDiagnostics("hybrid"),
                  refusedCentralEmbeddingCapsuleIds: refused.map((capsule) => capsule.id),
                },
              },
            },
          ],
        });
        const named = activity.pods.filter((pod) => pod.reasonCodes.includes("reindex-required"));
        expect(activity.pods).toHaveLength(24);
        expect(named.map((pod) => pod.displayName)).toEqual(
          refused.slice(0, 23).map((capsule) => capsule.displayName),
        );
        expect(activity.summary).toMatchObject({
          unavailableCount: refusedCount,
          ...(refusedCount > 23 ? { omittedReindexRequiredCount: refusedCount - 23 } : {}),
        });
        expect(activity.pods.at(-1)).toMatchObject({
          displayName: "3 additional Knowledge Pods",
          reasonCodes: ["max-sources-exceeded"],
          sourceIds: [],
        });
      } finally {
        knowledgeStore.close();
      }
    },
  );

  it("prioritizes denied and degraded activity states over searched references", async () => {
    const sourceId = "src-activity-states" as KnowledgeSourceId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Activity State Capsule",
        capsuleId: "cap-activity-states",
        sourceId,
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const reference = retrievalActivityReference(seeded.capsuleId, sourceId);
      const selected = selectedActivityScope(capsuleValue);

      const denied = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected,
            result: {
              references: [reference],
              citationCounts: new Map(),
              noEvidence: true,
              reason: "answer-grounding-rejected",
            },
          },
        ],
      });
      const degraded = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected,
            result: {
              references: [reference],
              citationCounts: new Map([[String(seeded.capsuleId), 1]]),
              noEvidence: false,
              embeddingDegraded: true,
            },
          },
        ],
      });

      expect(denied.pods[0]).toMatchObject({
        state: "denied",
        reasonCodes: ["searched", "answer-grounding-rejected"],
      });
      expect(degraded.pods[0]).toMatchObject({
        state: "degraded",
        reasonCodes: ["searched", "embedding-failed"],
      });
    } finally {
      knowledgeStore.close();
    }
  });

  it("fails closed by omitting the activity when a projected count breaks the contract", async () => {
    const sourceId = "src-fail-closed" as KnowledgeSourceId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Fail Closed Capsule",
        capsuleId: "cap-fail-closed",
        sourceId,
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      // A negative citation count violates the non-negative-integer contract, so the builder must
      // throw and the wrapper must omit the activity rather than emit an invalid projection.
      const input = {
        store: knowledgeStore,
        sources: [
          {
            selected: selectedActivityScope(capsuleValue),
            result: {
              references: [retrievalActivityReference(seeded.capsuleId, sourceId)],
              citationCounts: new Map([[String(seeded.capsuleId), -1]]),
              noEvidence: false,
            },
          },
        ],
      } as const;
      expect(() => buildKnowledgePodRetrievalActivity(input)).toThrow(
        "Knowledge Pod retrieval activity validation failed.",
      );
      expect(tryBuildKnowledgePodRetrievalActivity(input)).toBeUndefined();
    } finally {
      knowledgeStore.close();
    }
  });

  it("emits an operator diagnostic instead of failing silently when activity assembly fails closed", async () => {
    // AUDIT-E1816-001: the fail-closed catch in tryBuildKnowledgePodRetrievalActivity previously
    // swallowed the projection error with no logging, no diagnostic record, and no correlation id.
    const sourceId = "src-diagnostic-fail-closed" as KnowledgeSourceId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Diagnostic Fail Closed Capsule",
        capsuleId: "cap-diagnostic-fail-closed",
        sourceId,
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const records: ServerDiagnosticRecord[] = [];
      const input = {
        store: knowledgeStore,
        sources: [
          {
            selected: selectedActivityScope(capsuleValue),
            result: {
              references: [retrievalActivityReference(seeded.capsuleId, sourceId)],
              citationCounts: new Map([[String(seeded.capsuleId), -1]]),
              noEvidence: false,
            },
          },
        ],
        diagnostics: {
          record: (record: ServerDiagnosticRecord): void => {
            records.push(record);
          },
        },
      } as const;

      const activity = tryBuildKnowledgePodRetrievalActivity(input);

      expect(activity).toBeUndefined();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        source: "retrieval-activity.tryBuild",
        errorClass: "Error",
        message: "server-operation-failed",
      });
    } finally {
      knowledgeStore.close();
    }
  });

  it("keeps the activity when a UUID pod or source id is PII-shaped and its opaque replacement must stay safe (#4179)", async () => {
    // Real Pod and source ids are UUIDs. About one in four UUIDs carries a digit run the PII scan
    // reads as a phone number, so the builder swaps it for an opaque id; that replacement used to
    // be a bare hash prefix and failed the same scan for roughly one in eleven inputs. These two
    // ids are such cases, so on a large grounded turn the whole activity was dropped.
    const podUuid = "9589a1dd-2370-4853-848c-f2c3e9a43d3e" as KnowledgeCapsuleId;
    const sourceUuid = "93598338-82bb-43aa-81f3-ec7573ab185d" as KnowledgeSourceId;
    expect(isKnowledgePodRetrievalActivitySafeText(podUuid)).toBe(false);
    expect(isKnowledgePodRetrievalActivitySafeText(sourceUuid)).toBe(false);
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Requirements Pod",
        capsuleId: podUuid,
        sourceId: sourceUuid,
      });
      const capsuleValue = requireCapsule(knowledgeStore, podUuid);
      const records: ServerDiagnosticRecord[] = [];
      const input = {
        store: knowledgeStore,
        sources: [
          {
            selected: selectedActivityScope(capsuleValue),
            result: {
              references: [retrievalActivityReference(podUuid, sourceUuid)],
              citationCounts: new Map([[String(podUuid), 1]]),
              noEvidence: false,
            },
          },
        ],
        diagnostics: {
          record: (record: ServerDiagnosticRecord): void => {
            records.push(record);
          },
        },
      } as const;

      const activity = tryBuildKnowledgePodRetrievalActivity(input);

      expect(records).toEqual([]);
      expect(activity?.pods[0]?.podId).toMatch(/^pod-[a-f0-9]{16}$/u);
      expect(activity?.pods[0]?.sourceIds[0]).toMatch(/^source-[a-f0-9]{16}$/u);
      expect(isKnowledgePodRetrievalActivitySafeText(activity?.pods[0]?.podId)).toBe(true);
      expect(isKnowledgePodRetrievalActivitySafeText(activity?.pods[0]?.sourceIds[0])).toBe(true);
      expect(JSON.stringify(activity)).not.toContain(podUuid);
      expect(JSON.stringify(activity)).not.toContain(sourceUuid);
    } finally {
      knowledgeStore.close();
    }
  });

  it("joins the fail-closed diagnostic to the request correlation id when one is available", async () => {
    const sourceId = "src-diagnostic-correlated" as KnowledgeSourceId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Correlated Capsule",
        capsuleId: "cap-diagnostic-correlated",
        sourceId,
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const records: ServerDiagnosticRecord[] = [];
      const activity = tryBuildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected: selectedActivityScope(capsuleValue),
            result: {
              references: [retrievalActivityReference(seeded.capsuleId, sourceId)],
              citationCounts: new Map([[String(seeded.capsuleId), -1]]),
              noEvidence: false,
            },
          },
        ],
        diagnostics: {
          record: (record: ServerDiagnosticRecord): void => {
            records.push(record);
          },
        },
        correlationId: "req-4179-correlated",
      });

      expect(activity).toBeUndefined();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ correlationId: "req-4179-correlated" });
    } finally {
      knowledgeStore.close();
    }
  });

  it("merges duplicate pod rows when two sources resolve the same Knowledge Pod", async () => {
    // AUDIT-E1816-002: two connector scopes that both resolve the same capsule previously emitted
    // two activity rows sharing the identical podId, which collide on the client's list key and
    // silently hide one source's contribution.
    const sourceIdA = "src-dup-pod-a" as KnowledgeSourceId;
    const sourceIdB = "src-dup-pod-b" as KnowledgeSourceId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Shared Capsule",
        capsuleId: "cap-shared-across-sources",
        sourceId: sourceIdA,
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const selected = selectedActivityScope(capsuleValue);
      const referenceA = retrievalActivityReference(seeded.capsuleId, sourceIdA);
      const referenceB = retrievalActivityReference(seeded.capsuleId, sourceIdB);

      const activity = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected,
            result: {
              references: [referenceA],
              citationCounts: new Map([[String(seeded.capsuleId), 1]]),
              noEvidence: false,
            },
          },
          {
            selected,
            result: {
              references: [referenceB],
              citationCounts: new Map([[String(seeded.capsuleId), 1]]),
              noEvidence: false,
            },
          },
        ],
      });

      const podIds = activity.pods.map((pod) => pod.podId);
      expect(podIds).toHaveLength(1);
      expect(new Set(podIds).size).toBe(1);
      expect(activity.pods[0]).toMatchObject({
        state: "searched",
        counts: { referenceCount: 2, citationCount: 2 },
      });
    } finally {
      knowledgeStore.close();
    }
  });

  it("degrades pods and records reranker reason codes on reranker failures", async () => {
    const sourceId = "src-reranker" as KnowledgeSourceId;
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seeded = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Reranker Capsule",
        capsuleId: "cap-reranker",
        sourceId,
      });
      const capsuleValue = requireCapsule(knowledgeStore, seeded.capsuleId);
      const selected = selectedActivityScope(capsuleValue);
      const reference = retrievalActivityReference(seeded.capsuleId, sourceId);
      const citationCounts = new Map([[String(seeded.capsuleId), 1]]);

      const invalidResponse = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected,
            result: {
              references: [reference],
              citationCounts,
              noEvidence: false,
              reranker: {
                status: "invalid-response",
                candidateCount: 3,
                documentCount: 3,
                keptCount: 0,
              },
            },
          },
        ],
      });
      const policyDenied = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected,
            result: {
              references: [reference],
              citationCounts,
              noEvidence: false,
              reranker: {
                status: "unavailable",
                candidateCount: 3,
                documentCount: 3,
                keptCount: 0,
                failureKind: "policy-denied",
              },
            },
          },
        ],
      });

      expect(invalidResponse.pods[0]?.state).toBe("degraded");
      expect(invalidResponse.pods[0]?.reasonCodes).toContain("reranker-invalid-response");
      expect(policyDenied.pods[0]?.state).toBe("degraded");
      expect(policyDenied.pods[0]?.reasonCodes).toContain("policy-denied");
    } finally {
      knowledgeStore.close();
    }
  });

  it("maps embedding lane diagnostics to the affected pod only", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    try {
      const seededA = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Lane Healthy Capsule",
        capsuleId: "cap-lane-healthy",
        sourceId: "src-lane-healthy",
        documentId: "doc-lane-healthy",
      });
      const seededB = await seedCapsuleWithVectors(knowledgeStore, {
        displayName: "Lane Incompatible Capsule",
        capsuleId: "cap-lane-incompatible",
        sourceId: "src-lane-incompatible",
        documentId: "doc-lane-incompatible",
      });
      const capA = requireCapsule(knowledgeStore, seededA.capsuleId);
      const capB = requireCapsule(knowledgeStore, seededB.capsuleId);
      const activity = buildKnowledgePodRetrievalActivity({
        store: knowledgeStore,
        sources: [
          {
            selected: {
              capsules: [capA, capB],
              scopeKind: "capsule-set",
              scopeLabel: "Lane Set",
            },
            result: {
              references: [retrievalActivityReference(seededA.capsuleId, seededA.sourceId)],
              citationCounts: new Map([[String(seededA.capsuleId), 1]]),
              noEvidence: false,
              embeddingDegraded: true,
              retrievalDiagnostics: {
                ...activityDiagnostics("lexical-degraded"),
                embeddingLaneCount: 2,
                embeddingLanes: [
                  {
                    laneId: "embedding-lane-healthy",
                    capsuleIds: [seededA.capsuleId],
                    status: "searched",
                    queryEmbeddingRequested: true,
                    vectorCount: 1,
                    denseCandidateCount: 1,
                  },
                  {
                    laneId: "embedding-lane-incompatible",
                    capsuleIds: [seededB.capsuleId],
                    status: "identity-incompatible",
                    queryEmbeddingRequested: true,
                    vectorCount: 1,
                    denseCandidateCount: 0,
                  },
                ],
              },
            },
          },
        ],
      });

      const healthy = activity.pods.find((pod) => String(pod.podId) === String(seededA.capsuleId));
      const incompatible = activity.pods.find(
        (pod) => String(pod.podId) === String(seededB.capsuleId),
      );
      expect(healthy).toMatchObject({ state: "searched", reasonCodes: ["searched"] });
      expect(incompatible).toMatchObject({
        state: "unavailable",
        reasonCodes: ["not-selected", "incompatible-embedding-identity"],
      });
    } finally {
      knowledgeStore.close();
    }
  });

  // #4963: only a lane whose query got no vector was searched by keywords alone. A degraded lane
  // carries the same reason code although the search model answered it.
  it.each([
    ["embedding-failed", true],
    ["degraded", undefined],
  ] as const)(
    "marks a pod of a %s lane as searched by keywords only: %s",
    async (status, marked) => {
      const knowledgeStore = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
      });
      try {
        const seeded = await seedCapsuleWithVectors(knowledgeStore, {
          displayName: "Lane Capsule",
          capsuleId: "cap-lane-keyword",
          sourceId: "src-lane-keyword",
          documentId: "doc-lane-keyword",
        });
        const searched = (
          lane: RetrievalEmbeddingLaneStatus,
        ): Parameters<typeof buildKnowledgePodRetrievalActivity>[0]["sources"][number] => ({
          selected: {
            capsules: [requireCapsule(knowledgeStore, seeded.capsuleId)],
            scopeKind: "capsule" as const,
            scopeLabel: "Lane Capsule",
          },
          result: {
            references: [],
            citationCounts: new Map<string, number>(),
            noEvidence: true,
            retrievalDiagnostics: {
              ...activityDiagnostics("lexical-degraded"),
              embeddingLaneCount: 1,
              embeddingLanes: [
                {
                  laneId: "embedding-lane",
                  capsuleIds: [seeded.capsuleId],
                  status: lane,
                  queryEmbeddingRequested: true,
                  vectorCount: 1,
                  denseCandidateCount: 0,
                },
              ],
            },
          },
        });
        // The same pod reached through a second source that was searched normally stays marked.
        const activity = buildKnowledgePodRetrievalActivity({
          store: knowledgeStore,
          sources: [searched(status), searched("searched")],
        });

        expect(activity.pods[0]?.reasonCodes).toContain("embedding-failed");
        expect(activity.pods[0]?.keywordOnly).toBe(marked);
      } finally {
        knowledgeStore.close();
      }
    },
  );

  it("surfaces not-ready Knowledge Pods without retrieving or leaking raw content", async () => {
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Indexing Activity Capsule",
      capsuleId: "cap-indexing-activity",
      sourceId: "src-indexing-activity",
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "indexing");
    knowledgeStore.close();

    const project = rescueStore.createProject(rescueTmp, "retrieval-activity-project");
    const created = rescueStore.createChat(project.path, "Retrieval activity", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => {
        throw new Error("model must not be called for state-failure activity");
      },
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
    };

    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      { chatId: chat.id, content: "What is indexed?", modelId: "chat-model" },
      deps,
      new AbortController().signal,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const answer = result.body as Extract<
      GroundedAnswer,
      { readonly groundingKind: "local-knowledge" }
    >;
    const activity = answer.retrievalActivity;
    expect(activity?.summary.unavailableCount).toBe(1);
    expect(activity?.summary.referenceCount).toBe(0);
    expect(activity?.summary.citationCount).toBe(0);
    expect(activity?.pods[0]).toMatchObject({
      podId: seeded.capsuleId,
      displayName: "Indexing Activity Capsule",
      state: "unavailable",
      reasonCodes: ["indexing-in-progress"],
      counts: { referenceCount: 0, citationCount: 0 },
    });
    expect(activity?.privacy.rawContentExposed).toBe(false);
    expect(activity?.privacy.rawQueryExposed).toBe(false);
    expect(JSON.stringify(activity)).not.toContain("What is indexed?");
  });
});

describe("local-knowledge embedding capability gate", () => {
  it("degrades a provider whose configured capability is not embedding at request time", async () => {
    let embeddingRequests = 0;
    const deps = {
      config: {
        providers: [
          {
            modelId: "text-embedding-3-small",
            baseUrl: "https://provider.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: "text-embedding-3-small",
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
      localKnowledgeEmbeddingRequest: () => {
        embeddingRequests += 1;
        return Promise.resolve({ ok: false, kind: "unsupported-model" });
      },
    } as unknown as UiHandlerDeps;

    const adapter = createEmbeddingAdapter(deps);

    expect("status" in adapter).toBe(false);
    if ("status" in adapter) throw new Error("expected embedding adapter");
    await expect(
      adapter.request({
        endpoint: adapter.endpoint,
        apiKey: adapter.apiKey,
        modelId: "text-embedding-3-small",
        input: "query",
      }),
    ).resolves.toEqual({ ok: false, kind: "unsupported-model" });
    expect(embeddingRequests).toBe(0);
  });

  it("lets fingerprinted gateway drift degrade in the affected retrieval lane", async () => {
    let embeddingRequests = 0;
    const deps = {
      config: {
        providers: [
          {
            modelId: "text-embedding-3-small",
            baseUrl: "https://provider-b.example/v1",
            apiKey: "test-api-key-1234567890",
            timeoutMs: 30_000,
            maxRetries: 0,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      },
      localKnowledgeEmbeddingRequest: () => {
        embeddingRequests += 1;
        return Promise.resolve({
          ok: true,
          value: {
            vector: new Float32Array(1536),
            modelId: "text-embedding-3-small",
          },
        });
      },
    } as unknown as UiHandlerDeps;

    const adapter = createEmbeddingAdapter(deps);

    expect("status" in adapter).toBe(false);
    if ("status" in adapter) throw new Error("expected embedding adapter");
    await expect(
      adapter.request({
        endpoint: adapter.endpoint,
        apiKey: adapter.apiKey,
        modelId: "text-embedding-3-small",
        input: "query",
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(embeddingRequests).toBe(1);
  });
});

// ─── AC6 fail-closed: uncited source-backed answers (#2670) ───────────────────
// The folder, multi-source, and hybrid grounded paths fail closed via the shared
// grounded-faithfulness markers when a source-backed answer carries no supported citation
// (missingCitationMarker) or cites [n] markers outside the evidence set
// (unsupportedNumericCitationMarker). The single-connector local-knowledge path must mirror that
// mechanism: the #189 rescue mechanics (noEvidence stays false, citations stay empty) are
// strengthened with an uncertainty marker, never relaxed.

type FailClosedChat = ReturnType<UiStore["updateChat"]>;

async function seedFailClosedChat(slug: string): Promise<FailClosedChat> {
  const knowledgeStore = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
  });
  const seeded = await seedCapsuleWithVectors(knowledgeStore, {
    displayName: `Fail Closed Capsule ${slug}`,
    capsuleId: `cap-fail-closed-${slug}`,
    sourceId: `src-fail-closed-${slug}`,
    text: "alpha beta grounded evidence",
    chunkingOptions: { maxTokens: 400, minTokens: 0, overlapTokens: 0 },
  });
  updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
  knowledgeStore.close();
  const project = rescueStore.createProject(rescueTmp, `fail-closed-${slug}`);
  const created = rescueStore.createChat(project.path, `Fail closed ${slug}`, "chat-model");
  return rescueStore.updateChat(created.id, {
    localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
  });
}

function failClosedDeps(model: ModelPort, chatModels = ["chat-model"]): UiHandlerDeps {
  const embeddingModelId = "text-embedding-3-small";
  const adapter = scriptedAdapter();
  return {
    config: {
      providers: [...chatModels.map(testProvider), testProvider(embeddingModelId)],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      capabilities: [...chatModels.map(chatCapability), embeddingCapability(embeddingModelId)],
    },
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: (value: unknown): unknown => value,
    registry: createRunRegistry(),
    modelPortFactory: () => model,
    store: rescueStore,
    uiDbPath: join(rescueTmp, "keiko-ui.db"),
    localKnowledgeEmbeddingRequest: adapter.request,
  };
}

async function askFailClosedChat(
  chat: FailClosedChat,
  assistantAnswer: string,
  requestId: string,
): Promise<LocalKnowledgeAnswer> {
  const deps = failClosedDeps(answerModel(assistantAnswer, requestId));
  const result = await handleLocalKnowledgeGroundedAsk(
    chat,
    { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
    deps,
    new AbortController().signal,
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body as LocalKnowledgeAnswer;
}

describe("broad query rewrite", () => {
  async function ask(
    chat: FailClosedChat,
    deps: UiHandlerDeps,
    id: string,
    modelId = "chat-model",
  ): Promise<void> {
    const result = await handleLocalKnowledgeGroundedAsk(
      chat,
      {
        chatId: chat.id,
        content: "compare and summarize alpha across all of the available sources",
        modelId,
      },
      deps,
      new AbortController().signal,
      undefined,
      id,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetServerLogger();
  });

  it("searches directly after a rewrite deadline and retries after a minute", async () => {
    const chat = await seedFailClosedChat("rewrite");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deadline = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 750 && !deadline.signal.aborted ? deadline.signal : nativeTimeout(ms),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    const answer = answerModel("Alpha beta grounded evidence [1].", "rewrite-answer");
    const fast = answerModel('{"queries":["grounded evidence"]}', "rewrite-fast");
    let attempts = 0;
    const deps = failClosedDeps(
      {
        call: (request, signal) => {
          if (!request.messages[0]?.content.includes("Rewrite broad")) {
            return answer.call(request, signal);
          }
          attempts += 1;
          if (attempts > 1) return fast.call(request, signal);
          deadline.abort(new DOMException("deadline", "TimeoutError"));
          return Promise.reject(new CancelledError("rewrite deadline"));
        },
      },
      ["chat-model", "fast-model"],
    );
    await ask(chat, deps, "rewrite-deadline");
    expect(attempts).toBe(1);
    await ask(chat, deps, "rewrite-cooldown");
    expect(attempts).toBe(1);
    await ask(chat, deps, "rewrite-isolated", "fast-model");
    expect(attempts).toBe(2);
    vi.advanceTimersByTime(60_000);
    await ask(chat, deps, "rewrite-retry");
    await ask(chat, deps, "rewrite-restored");
    expect(attempts).toBe(4);
    const ranked = sink.events.filter((event) => event.op === "search.knowledge-pod.ranked");
    expect(ranked.map((event) => event.extra?.queryVariantCount)).toEqual([1, 1, 2, 2, 2]);
    expect(ranked[1]?.correlationId).toBe("rewrite-cooldown");
    expect(JSON.stringify(ranked)).not.toContain("alpha");
  });

  it("tries again immediately after a failure before the deadline", async () => {
    const chat = await seedFailClosedChat("rewrite-error");
    const fast = answerModel('{"queries":["grounded evidence"]}', "rewrite-fast");
    const answer = answerModel("Alpha beta grounded evidence [1].", "rewrite-answer");
    let attempts = 0;
    const deps = failClosedDeps({
      call: (request, signal) => {
        if (!request.messages[0]?.content.includes("Rewrite broad")) {
          return answer.call(request, signal);
        }
        attempts += 1;
        if (attempts === 1) return Promise.reject(new CancelledError("cancelled"));
        return fast.call(request, signal);
      },
    });
    await ask(chat, deps, "rewrite-cancelled");
    await ask(chat, deps, "rewrite-immediate");
    expect(attempts).toBe(2);
  });
});

async function seedCentralGuardChat(
  displayName: string,
  scopeKind: "capsule" | "capsule-set",
): Promise<FailClosedChat> {
  const store = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
  });
  try {
    const foreign = await seedCapsuleWithVectors(store, {
      capsuleId: "foreign-model-pod",
      sourceId: "foreign-model-source",
      displayName,
      text: "Alpha beta withheld foreign evidence",
      identity: {
        provider: "openai",
        modelId: "retired-embedding",
        normalization: EMBEDDING_NORMALIZATION,
        vectorDimensions: 8,
        vectorMetric: "cosine",
      },
    });
    updateCapsuleState(store, foreign.capsuleId, "ready");
    const project = rescueStore.createProject(rescueTmp, "central-guard-project");
    const chat = rescueStore.createChat(project.path, "Central guard", "chat-model");
    if (scopeKind === "capsule") {
      return rescueStore.updateChat(chat.id, {
        localKnowledgeScope: { kind: "capsule", capsuleId: foreign.capsuleId, connectedAtMs: 1 },
      });
    }
    const current = await seedCapsuleWithVectors(store, {
      capsuleId: "current-model-pod",
      sourceId: "current-model-source",
      documentId: "current-model-document",
      displayName: "Current Pod",
      text: "Alpha beta current evidence",
    });
    updateCapsuleState(store, current.capsuleId, "ready");
    const set = createCapsuleSet(store, {
      id: "central-guard-set" as CapsuleSetId,
      displayName: "Two source set",
      tags: [],
      capsuleIds: [foreign.capsuleId, current.capsuleId],
    });
    return rescueStore.updateChat(chat.id, {
      localKnowledgeScope: { kind: "capsule-set", capsuleSetId: set.id, connectedAtMs: 1 },
    });
  } finally {
    store.close();
  }
}

describe("central embedding mismatch on the grounded ask entry (#4821)", () => {
  it("names the refused Pod and reports that it needs re-indexing", async () => {
    const chat = await seedCentralGuardChat("Field Manual", "capsule");
    const answer = await askFailClosedChat(chat, "Unreached answer", "central-guard-all");
    expect(answer.noEvidence).toBe(true);
    expect(answer.citations).toEqual([]);
    expect(answer.content).toContain("Field Manual");
    expect(answer.retrievalActivity?.pods[0]).toMatchObject({
      displayName: "Field Manual",
      state: "unavailable",
      modes: ["local-only"],
      reasonCodes: ["reindex-required"],
      counts: { referenceCount: 0, citationCount: 0 },
    });
  });

  it("does not display an unsafe Pod name in the refusal or activity", async () => {
    const name = "Field Manual qa-reader@example.test";
    const chat = await seedCentralGuardChat(name, "capsule");
    const answer = await askFailClosedChat(chat, "Unreached answer", "central-guard-private");
    expect(answer.content).toContain("Knowledge Pod");
    expect(JSON.stringify(answer)).not.toContain("qa-reader@example.test");
    expect(answer.retrievalActivity?.pods[0]).toMatchObject({
      displayName: "Knowledge Pod",
      reasonCodes: ["reindex-required"],
    });
  });

  it("reports the refused Pod when a collection answers from its compatible member", async () => {
    const chat = await seedCentralGuardChat("Field Manual", "capsule-set");
    const answer = await askFailClosedChat(
      chat,
      "Alpha beta current evidence [1].",
      "central-guard-mixed",
    );
    expect(answer.noEvidence).toBe(false);
    expect(answer.citations.map((citation) => citation.lineage.capsuleId)).toEqual([
      "current-model-pod",
    ]);
    expect(
      answer.retrievalActivity?.pods.find((pod) => pod.displayName === "Field Manual"),
    ).toMatchObject({
      state: "unavailable",
      modes: ["local-only"],
      reasonCodes: ["reindex-required"],
      counts: { referenceCount: 0, citationCount: 0 },
    });
  });
});

async function askWithNumericEntailmentJudge(
  chat: FailClosedChat,
  assistantAnswer: string,
  passage = "prompt-time grounded evidence",
): Promise<{
  readonly answer: LocalKnowledgeAnswer;
  readonly judgeCalls: number;
  readonly judgeRequest: string;
}> {
  const embeddingModelId = "text-embedding-3-small";
  const adapter = scriptedAdapter();
  let judgeCalls = 0;
  let judgeRequest = "";
  let excerptRedactions = 0;
  const model: ModelPort = {
    call: (request) => {
      const isEntailment = request.responseFormat !== undefined;
      if (isEntailment) {
        judgeCalls += 1;
        judgeRequest = JSON.stringify(request.messages);
      }
      return Promise.resolve({
        modelId: "chat-model",
        content: isEntailment ? '{"verdict":"unsupported"}' : assistantAnswer,
        finishReason: "stop" as const,
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: isEntailment ? "numeric-entailment" : "numeric-answer",
          promptTokens: 5,
          completionTokens: 12,
          latencyMs: 1,
          costClass: "medium" as const,
        },
      });
    },
  };
  const deps: UiHandlerDeps = {
    config: {
      providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      capabilities: [
        { ...chatCapability("chat-model"), supportsResponseFormat: true },
        embeddingCapability(embeddingModelId),
      ],
      grounding: { maxExcerptChars: 900 },
    },
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: (value: unknown): unknown => {
      if (typeof value !== "string" || !value.includes("alpha beta grounded evidence")) {
        return value;
      }
      excerptRedactions += 1;
      return excerptRedactions === 1
        ? value.replace("alpha beta grounded evidence", passage)
        : value.replace("alpha beta grounded evidence", "later store rendering");
    },
    registry: createRunRegistry(),
    modelPortFactory: () => model,
    store: rescueStore,
    uiDbPath: join(rescueTmp, "keiko-ui.db"),
    localKnowledgeEmbeddingRequest: adapter.request,
  };
  const result = await handleLocalKnowledgeGroundedAsk(
    chat,
    { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
    deps,
    new AbortController().signal,
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return { answer: result.body as LocalKnowledgeAnswer, judgeCalls, judgeRequest };
}

describe("local-knowledge uncited-answer fail-closed (AC6, #2670)", () => {
  it("marks a substantive markerless answer over retrieved references as uncited-answer", async () => {
    const chat = await seedFailClosedChat("markerless");

    const answer = await askFailClosedChat(
      chat,
      "The capsule describes the alpha beta activation flow in detail.",
      "fail-closed-markerless",
    );

    // #189 mechanics stay: not a no-evidence state, and nothing is cited after the fact.
    expect(answer.noEvidence).toBe(false);
    expect(answer.citations).toEqual([]);
    // Fail closed like the sibling grounded paths: the shared missing-citation marker. It is its own
    // kind — nothing was fabricated, so it must never be reported as an unsupported citation.
    expect(answer.uncertainty).toHaveLength(1);
    expect(answer.uncertainty[0]?.kind).toBe("uncited-answer");
    expect(answer.uncertainty[0]?.claim).toContain("without a supported inline citation");
  });

  // Customer defect: a natural German refusal matched none of the stock refusal phrases, so it was
  // reported as an answer with "1 unsupported citation" (and a needless repair call was spent on it).
  it("treats a natural German refusal as no-evidence, never as an unsupported citation", async () => {
    const chat = await seedFailClosedChat("german-refusal");

    const answer = await askFailClosedChat(
      chat,
      "In den bereitgestellten Dokumenten wurden keine Informationen oder Vorgaben zur Java-Version gefunden.",
      "fail-closed-german-refusal",
    );

    expect(answer.noEvidence).toBe(true);
    expect(answer.citations).toEqual([]);
    expect(answer.uncertainty.map((marker) => marker.kind)).toEqual(["no-evidence"]);
  });

  // The lexical claim/excerpt overlap check used to drop an in-range marker whose claim shared no
  // token with the excerpt (every German paraphrase). The marker stayed in the text with no link and
  // was then reported as unsupported. It now stays linked and is never called a fabricated
  // citation, but its support is stated as unverified (PR #3678 review).
  it("keeps an in-range marker attached, never unsupported, but unverified when the claim shares no token with the excerpt", async () => {
    const chat = await seedFailClosedChat("weak-overlap");

    const answer = await askFailClosedChat(
      chat,
      "Ein Nachweis ohne gemeinsame Woerter steht im Dokument [1].",
      "fail-closed-weak-overlap",
    );

    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]"]);
    expect(answer.uncertainty.map((marker) => marker.kind)).toEqual(["entailment-unavailable"]);
  });

  // Customer defect: an answer ending "[1], [5], [6]" showed "0 citations". The claim before the
  // trailing list is all the marker list can be attributed to, and a lone "," used to count as the
  // claim, so the marker was dropped by the lexical gate.
  it("keeps the in-range marker of a trailing marker list and reports the dangling ones", async () => {
    const chat = await seedFailClosedChat("trailing-list");

    const answer = await askFailClosedChat(
      chat,
      "Ein Nachweis ohne gemeinsame Woerter steht im Dokument. [1], [5], [6]",
      "fail-closed-trailing-list",
    );

    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]"]);
    expect(answer.uncertainty.map((marker) => marker.kind)).toEqual([
      "unsupported-citation",
      "entailment-unavailable",
    ]);
    expect(answer.uncertainty[0]?.claim).toContain("[5]");
    expect(answer.uncertainty[0]?.claim).toContain("[6]");
  });

  // Rule 1 (AGENTS.md §8): the counts that decided what the reader sees are on the activity log, so
  // this defect class is reconstructable from the customer's log file alone.
  it("logs the body-free citation reconciliation counts for the answer", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const chat = await seedFailClosedChat("reconcile-log");

      await askFailClosedChat(
        chat,
        "Alpha beta grounded evidence is decisive [1, 7].",
        "fail-closed-reconcile-log",
      );

      const line = sink.events.find((event) => event.op === "search.citations.reconciled");
      expect(line?.extra).toMatchObject({
        outcome: "cited-with-dangling",
        referenceCount: 1,
        attachedCount: 1,
        groupedMarkerCount: 1,
        danglingMarkerCount: 1,
        completeness: "complete",
        loss: "none",
      });
      expect(sink.lines().join("\n")).not.toContain("decisive");
    } finally {
      resetServerLogger();
    }
  });

  it("attaches the in-range index of a grouped marker and reports the out-of-range one", async () => {
    const chat = await seedFailClosedChat("grouped");

    const answer = await askFailClosedChat(
      chat,
      "Alpha beta grounded evidence is decisive [1, 7].",
      "fail-closed-grouped",
    );

    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]"]);
    expect(answer.uncertainty).toHaveLength(1);
    expect(answer.uncertainty[0]?.kind).toBe("unsupported-citation");
    expect(answer.uncertainty[0]?.claim).toContain("[7]");
    expect(answer.uncertainty[0]?.claim).not.toContain("[1]");
  });

  it("marks out-of-range [n] markers as unsupported instead of silently dropping them", async () => {
    const chat = await seedFailClosedChat("out-of-range");

    const answer = await askFailClosedChat(
      chat,
      "Alpha beta grounded evidence is decisive [7].",
      "fail-closed-out-of-range",
    );

    expect(answer.noEvidence).toBe(false);
    expect(answer.citations).toEqual([]);
    expect(answer.uncertainty).toHaveLength(1);
    expect(answer.uncertainty[0]?.kind).toBe("unsupported-citation");
    expect(answer.uncertainty[0]?.claim).toContain("[7]");
    expect(answer.uncertainty[0]?.claim).not.toContain("without a supported inline citation");
  });

  it("reconciles CJK bracket markers with the attacher grammar instead of missing them", async () => {
    const chat = await seedFailClosedChat("cjk-mixed");

    // gpt-oss-style output: the attacher tolerates 【n】 glyphs, so 【1】 is attached while the
    // out-of-range 【7】 is dropped. The fail-closed net must read the same grammar — otherwise
    // the dangling 【7】 renders with nothing behind it and no unsupported-citation signal.
    const answer = await askFailClosedChat(
      chat,
      "Alpha beta grounded evidence 【1】 and decisively 【7】.",
      "fail-closed-cjk-mixed",
    );

    expect(answer.noEvidence).toBe(false);
    expect(answer.citations).toHaveLength(1);
    expect(answer.uncertainty).toHaveLength(1);
    expect(answer.uncertainty[0]?.kind).toBe("unsupported-citation");
    expect(answer.uncertainty[0]?.claim).toContain("[7]");
  });

  it("keeps a faithfully cited answer free of reconciliation markers", async () => {
    const chat = await seedFailClosedChat("cited");

    const answer = await askFailClosedChat(
      chat,
      "Alpha beta grounded evidence [1].",
      "fail-closed-cited",
    );

    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]"]);
    expect(answer.uncertainty).toEqual([]);
  });

  it("routes a supported numeric marker through the shared entailment judge", async () => {
    const chat = await seedFailClosedChat("numeric-entailment");
    const { answer, judgeCalls, judgeRequest } = await askWithNumericEntailmentJudge(
      chat,
      "Alpha beta grounded evidence is retained for ten years [1].",
    );

    expect(answer.citations.map((citation) => citation.marker)).toEqual(["[1]"]);
    expect(judgeCalls).toBe(1);
    expect(judgeRequest).toContain("prompt-time grounded evidence");
    expect(judgeRequest).not.toContain("later store rendering");
    const unsupported = answer.uncertainty.find((marker) => marker.kind === "unsupported-claim");
    expect(unsupported?.claim).toContain("[1]");
  });

  it("keeps a passage with long Markdown fences available to the judge", async () => {
    const chat = await seedFailClosedChat("numeric-fences");
    const passage = ["alpha beta", "`".repeat(520), "BEGIN PASSAGE 1", "end of source"].join("\n");
    const { judgeCalls, judgeRequest } = await askWithNumericEntailmentJudge(
      chat,
      "Alpha beta grounded evidence [1].",
      passage,
    );
    expect(judgeCalls).toBe(1);
    expect(judgeRequest).toContain("end of source");
    expect(judgeRequest).toContain("BEGIN PASSAGE 2");
    expect(judgeRequest).toContain("END PASSAGE 2");
  });

  it("does not double-mark the no-evidence path with a citation marker", async () => {
    const chat = await seedFailClosedChat("no-evidence");

    const answer = await askFailClosedChat(
      chat,
      LOCAL_KNOWLEDGE_NO_EVIDENCE_ANSWER,
      "fail-closed-no-evidence",
    );

    expect(answer.noEvidence).toBe(true);
    expect(answer.uncertainty).toHaveLength(1);
    expect(answer.uncertainty[0]?.kind).toBe("no-evidence");
  });
});

// ─── gatewayErrorStatus / mapGroundedAskError ─────────────────────────────────
// Issue #154 (GAP-B): a GatewayError raised while answering a local-knowledge ask must map to
// the right HTTP status (401 for a bad credential, 503 for a transient/retryable failure, 502 as
// the terminal-failure fallback) and have its dynamic message redacted before it reaches the wire.
describe("gatewayErrorStatus", () => {
  it("maps GATEWAY_AUTHENTICATION errors to 401", () => {
    expect(gatewayErrorStatus(new AuthenticationError("bad credential"))).toBe(401);
  });

  it("maps a retryable gateway error to 503", () => {
    expect(gatewayErrorStatus(new TransportError("connection reset"))).toBe(503);
  });

  it("maps a non-retryable, non-authentication gateway error to 502", () => {
    expect(gatewayErrorStatus(new ConfigInvalidError("bad config"))).toBe(502);
  });
  // Lab S12 of epic #4173 (Qwen): an exhausted grounded synthesis grant reached the browser as 502.
  // A caller's own attempt or token cap is the nonretryable 403 on every route (ADR-0171).
  it("maps a caller attempt-admission refusal to 403", () => {
    expect(gatewayErrorStatus(new CallerAttemptAdmissionError("grant exhausted"))).toBe(403);
  });
});

describe("mapGroundedAskError", () => {
  function minimalDeps(): UiHandlerDeps {
    return {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store: rescueStore,
    };
  }

  function failingKnowledgeDeps(cause: Error, records: ServerDiagnosticRecord[]): UiHandlerDeps {
    const embeddingModelId = "text-embedding-3-small";
    return {
      ...minimalDeps(),
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
      },
      configPresent: true,
      env: { KEIKO_DEFAULT_API_KEY: "private-cause-canary" },
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: scriptedAdapter().request,
      modelPortFactory: () => ({
        call: (): Promise<never> => Promise.reject(cause),
      }),
      diagnostics: {
        record: (record): void => {
          records.push(record);
        },
      },
      redactor: (value): unknown => String(value).replaceAll("private-cause-canary", "[REDACTED]"),
    };
  }

  it.each([
    { slug: "gateway", cause: new TransportError("private-cause-canary"), status: 503 },
    { slug: "unexpected", cause: new Error("private-cause-canary"), status: 500 },
    {
      slug: "full-disk",
      cause: Object.assign(new Error("private-cause-canary"), { code: "ENOSPC" }),
      status: 507,
    },
    {
      slug: "attempt-admission",
      cause: new CallerAttemptAdmissionError("private-cause-canary"),
      status: 403,
    },
  ])(
    "correlates and diagnoses a $slug failure from the real Knowledge Pod handler",
    async ({ slug, cause, status }) => {
      const chat = await seedFailClosedChat(`diagnostic-${slug}`);
      const records: ServerDiagnosticRecord[] = [];
      const result = await handleLocalKnowledgeGroundedAsk(
        chat,
        { chatId: chat.id, content: "alpha beta", modelId: "chat-model" },
        failingKnowledgeDeps(cause, records),
        new AbortController().signal,
        undefined,
        "corr-knowledge-failure",
      );
      expect(result.status).toBe(status);
      expect(result.body).toMatchObject({ error: { correlationId: "corr-knowledge-failure" } });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        correlationId: "corr-knowledge-failure",
        operation: "POST /api/chats/messages/grounded",
        source: "grounded.local-knowledge",
        message: "server-operation-failed",
      });
      expect(JSON.stringify(records)).not.toContain("private-cause-canary");
      expect(JSON.stringify(result.body)).not.toContain("private-cause-canary");
    },
  );

  it("keeps deliberate Knowledge Pod cancellation out of failure diagnostics", () => {
    const records: ServerDiagnosticRecord[] = [];
    const result = mapGroundedAskError(
      new CancelledError("private-cause-canary"),
      failingKnowledgeDeps(new Error("unused"), records),
      "corr-knowledge-cancel",
    );
    expect(result.status).toBe(499);
    expect(records).toEqual([]);
  });

  it("maps a retryable GatewayError to a 503 with the gateway code and message", () => {
    const result = mapGroundedAskError(new TransportError("connection reset"), minimalDeps());
    expect(result.status).toBe(503);
    const envelope = (result.body as ApiError).error;
    expect(envelope.code).toBe("GATEWAY_TRANSPORT");
    expect(envelope.message).toBe("connection reset");
  });

  it("scrubs a configured redaction secret out of a retryable GatewayError's message", () => {
    // CWE-209 (Sensitive Data Exposure): with a real secret configured, an upstream failure
    // message that echoes it must never reach the client-visible envelope. The sentinel below
    // is deliberately NOT shaped like any built-in known-secret pattern (no "sk-", "Bearer ",
    // "api_key=", etc.) so this only passes because the configured secret is scrubbed — not
    // because redact()'s generic shape-matching happened to catch it anyway.
    const sentinel = "acct-4471-echo-relay-fixture";
    const deps: UiHandlerDeps = { ...minimalDeps(), env: { KEIKO_DEFAULT_API_KEY: sentinel } };
    const result = mapGroundedAskError(
      new TransportError(`connection reset: upstream said ${sentinel}`),
      deps,
    );
    expect(result.status).toBe(503);
    const envelope = (result.body as ApiError).error;
    expect(envelope.code).toBe("GATEWAY_TRANSPORT");
    expect(envelope.message).not.toContain(sentinel);
  });
});

// A tool turn whose tool loop answers with the model's first reply.
function answeringToolTurn(
  overrides: Partial<NonNullable<UiHandlerDeps["chatToolTurn"]>> = {},
): NonNullable<UiHandlerDeps["chatToolTurn"]> {
  return {
    onTranscript: (): void => undefined,
    hasUsableObservation: (): boolean => true,
    reportEvidence: [],
    reportsToolAction: false,
    readOnlySynthesisRequest: (request): Parameters<ModelPort["call"]>[0] => request,
    meter: (model): ModelPort => model,
    stream: (): never => {
      throw new TypeError("Streaming was not requested");
    },
    call: (model, request, signal): ReturnType<ModelPort["call"]> => model.call(request, signal),
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 60_000,
    answersAtDeadline: false,
    answersAfterScopeChange: false,
    endedEarly: false,
    settleRetryFailure: (): undefined => undefined,
    bindEvidenceSources: (): void => undefined,
    ...overrides,
  };
}

describe("local-knowledge prompt-only follow-up search (#4799)", () => {
  it("lets a model without a tool turn search again in its own words before it answers", async () => {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Contract",
      capsuleId: "cap-follow-up-search",
      sourceId: "src-follow-up-search",
      text: "The notice period is three months.\n```\nSample\n``````",
      chunkingOptions: { maxTokens: 64, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();
    const project = rescueStore.createProject(rescueTmp, "follow-up-search-project");
    const created = rescueStore.createChat(project.path, "Follow-up search", "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const answerPrompts: string[] = [];
    const fakeModel: ModelPort = {
      call: (request) => {
        const prompt = request.messages.map((message) => message.content).join("\n");
        const isQueryTransform = request.messages[0]?.content.includes("Rewrite broad") === true;
        if (!isQueryTransform) answerPrompts.push(prompt);
        const content = isQueryTransform
          ? '{"queries":["notice period"]}'
          : answerPrompts.length === 1
            ? "SEARCH: termination period"
            : "The notice period is three months [1].";
        return Promise.resolve({
          modelId: "chat-model",
          content,
          // The answer after the search is the one cut at the length limit.
          finishReason:
            !isQueryTransform && answerPrompts.length === 2
              ? ("length" as const)
              : ("stop" as const),
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: `follow-up-${String(answerPrompts.length)}`,
            promptTokens: 5,
            completionTokens: 8,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        });
      },
    };
    const embeddingInputs: string[] = [];
    const adapter = scriptedAdapter();
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [chatCapability("chat-model"), embeddingCapability(embeddingModelId)],
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => fakeModel,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: (request) => {
        embeddingInputs.push(request.input);
        return adapter.request(request);
      },
    };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleLocalKnowledgeGroundedAsk(
        chat,
        {
          chatId: chat.id,
          content: "What is the notice period?",
          modelId: "chat-model",
        },
        deps,
        new AbortController().signal,
        undefined,
        "corr-follow-up-search",
      );

      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(answerPrompts).toHaveLength(2);
      for (const prompt of answerPrompts) {
        expect(prompt).toContain(
          "```````text\nThe notice period is three months.\n```\nSample\n``````\n```````",
        );
      }
      expect(answerPrompts[0]).toContain("SEARCH: <search words>");
      expect(answerPrompts[1]).not.toContain("SEARCH: <search words>");
      expect(embeddingInputs).toContain("termination period");
      const answer = result.body as Extract<
        GroundedAnswer,
        { readonly groundingKind: "local-knowledge" }
      >;
      expect(answer.uncertainty.map((marker) => marker.kind)).toContain("incomplete-answer");
      expect(answer.content).toBe("The notice period is three months [1].");
      // The single chunk was already shown, so the search found nothing new and the model
      // was asked to answer from what it had.
      const reconciled = sink.events.find((event) => event.op === "search.citations.reconciled");
      expect(
        expectActivityLogProof(
          "search.citations.reconciled.line",
          formatActivityLogProofLine(reconciled ?? {}),
        ),
      ).toMatchObject({
        // The search was dispatched, so it counts although it found nothing new.
        followUpSearchCount: 1,
        followUpSearchAddedReferenceCount: 0,
        followUpSearchOutcome: "stopped-no-new-evidence",
        // The coverage-weighted keyword ranking behind the answer, as counts (#4798).
        lexicalCandidateCount: expect.any(Number) as number,
        lexicalPartialCoverageCount: expect.any(Number) as number,
        // How many dense-lane leaders fusion lifted to their floor (#4882), as a count.
        denseLeaderLiftCount: expect.any(Number) as number,
      });
      expect(reconciled?.correlationId).toBe("corr-follow-up-search");
      expect(sink.lines().join("\n")).not.toContain("termination period");
    } finally {
      resetServerLogger();
    }
  });

  type AnswerCall = (
    prompt: string,
    round: number,
    request: Parameters<ModelPort["call"]>[0],
  ) => string;

  /** Asks a Pod of `text` a question; `answer` plays the model, `window` its context window. */
  async function askPod(input: {
    readonly slug: string;
    readonly text: string;
    readonly answer: AnswerCall;
    readonly window?: () => number;
    readonly chatToolTurn?: UiHandlerDeps["chatToolTurn"];
    readonly policy?: KnowledgePodModelUsePolicy;
    readonly finishReason?: "stop" | "length";
  }): Promise<{
    readonly answer: GroundedAnswer;
    readonly prompts: readonly string[];
    readonly embedded: readonly string[];
    readonly reconciled: ServerLogEvent | undefined;
    readonly ops: readonly string[];
  }> {
    const embeddingModelId = "text-embedding-3-small";
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: rescueTmp }),
    });
    const seeded = await seedCapsuleWithVectors(knowledgeStore, {
      displayName: "Contract",
      capsuleId: `cap-${input.slug}`,
      sourceId: `src-${input.slug}`,
      text: input.text,
      ...(input.policy === undefined ? {} : { modelUsePolicy: input.policy }),
      chunkingOptions: { maxTokens: 64, minTokens: 0, overlapTokens: 0 },
    });
    updateCapsuleState(knowledgeStore, seeded.capsuleId, "ready");
    knowledgeStore.close();
    const project = rescueStore.createProject(rescueTmp, input.slug);
    const created = rescueStore.createChat(project.path, input.slug, "chat-model");
    const chat = rescueStore.updateChat(created.id, {
      localKnowledgeScope: { kind: "capsule", capsuleId: seeded.capsuleId, connectedAtMs: 1 },
    });
    const prompts: string[] = [];
    const embedded: string[] = [];
    const adapter = scriptedAdapter();
    const window = input.window ?? ((): number => 64_000);
    const model: ModelPort = {
      call: async (request): Promise<NormalizedResponse> => {
        const prompt = request.messages.map((message) => message.content).join("\n");
        const rewrites = request.messages[0]?.content.includes("Rewrite broad") === true;
        if (!rewrites) prompts.push(prompt);
        const content = rewrites
          ? '{"queries":["notice period"]}'
          : input.answer(prompt, prompts.length, request);
        return Promise.resolve({
          modelId: "chat-model",
          content,
          finishReason: rewrites ? "stop" : (input.finishReason ?? "stop"),
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: `${input.slug}-${String(prompts.length)}`,
            promptTokens: 5,
            completionTokens: 8,
            latencyMs: 1,
            costClass: "medium" as const,
          },
        });
      },
    };
    const deps: UiHandlerDeps = {
      config: {
        providers: [testProvider("chat-model"), testProvider(embeddingModelId)],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          Object.defineProperty(
            { ...chatCapability("chat-model"), maxOutputTokens: 512 },
            "contextWindow",
            { get: window, enumerable: true },
          ),
          embeddingCapability(embeddingModelId),
        ],
        // Fewer passages than the handbook has, so a search can bring in one not shown before.
        grounding: { ...DEFAULT_GROUNDING_LIMITS, maxPromptReferences: 5 },
      },
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      // The production default: content loses the credential floor.
      contentRedaction: "preserve",
      redactor: (value: unknown): unknown => value,
      registry: createRunRegistry(),
      modelPortFactory: () => model,
      store: rescueStore,
      uiDbPath: join(rescueTmp, "keiko-ui.db"),
      localKnowledgeEmbeddingRequest: (request) => {
        embedded.push(request.input);
        return adapter.request(request);
      },
      ...(input.chatToolTurn === undefined ? {} : { chatToolTurn: input.chatToolTurn }),
    };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleLocalKnowledgeGroundedAsk(
        chat,
        { chatId: chat.id, content: "What is the notice period?", modelId: "chat-model" },
        deps,
        new AbortController().signal,
        undefined,
        `corr-${input.slug}`,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return {
        answer: result.body as GroundedAnswer,
        prompts,
        embedded,
        reconciled: sink.events.find((event) => event.op === "search.citations.reconciled"),
        ops: sink.events.map((event) => event.op),
      };
    } finally {
      resetServerLogger();
    }
  }

  /** Ten passages about one subject each, so a search for a subject finds its own passage. */
  const CLAUSES = [
    "notice period three months",
    "holiday thirty days yearly",
    "salary paid monthly",
    "overtime compensated later",
    "travel costs refunded",
    "laptop returned finally",
    "training budget available",
    "parking space assigned",
    "pension scheme offered",
    "confidentiality lasts forever",
  ];
  const HANDBOOK = CLAUSES.map(
    (clause, index) =>
      `Clause ${String(index + 1)}: ${clause}. ${`Detail ${String(index + 1)} explains it. `.repeat(8)}`,
  ).join("\n\n");

  function citedPassages(prompt: string): number {
    return new Set(CLAUSES.filter((clause) => prompt.includes(clause))).size;
  }

  it.each([
    ["missing", "The notice period applies to managers.", true],
    ["supported", "The notice period for managers is three months.", false],
  ] as const)(
    "checks every link before answering a %s multi-hop question",
    async (slug, text, missing) => {
      const asked = await askPod({
        slug: `multi-hop-${slug}`,
        text: `The employee is a manager. ${text} The probation period is six months.`,
        answer: (prompt) => {
          if (prompt.includes("notice period for managers is three months")) {
            return "The notice period is three months [1].";
          }
          return prompt.includes("every necessary link")
            ? LOCAL_KNOWLEDGE_NO_EVIDENCE_ANSWER
            : "The notice period is six months [1].";
        },
      });
      expect(asked.prompts[0]).toContain("The probation period is six months");
      if (asked.answer.groundingKind !== "local-knowledge") throw new Error("Expected Pod answer");
      expect(asked.answer.noEvidence).toBe(missing);
      expect(asked.answer.citations).toHaveLength(missing ? 0 : 1);
      expect(asked.answer.content).not.toContain("six months");
    },
  );

  it("records a search that was offered and not used", async () => {
    const asked = await askPod({
      slug: "follow-up-unused",
      text: "The notice period is three months.",
      answer: () => "The notice period is three months [1].",
    });
    expect(asked.prompts).toHaveLength(1);
    expect(asked.prompts[0]).toContain("SEARCH: <search words>");
    expect(asked.reconciled?.extra).toMatchObject({
      followUpSearchCount: 0,
      followUpSearchAddedReferenceCount: 0,
      followUpSearchOutcome: "not-used",
    });
  });

  // The notice that replaces a spent search is Keiko's own text, so the cut does not mark it.
  it("does not mark the not-found notice that replaces a cut search line", async () => {
    const asked = await askPod({
      slug: "follow-up-cut-spent",
      text: "The notice period is three months.",
      answer: () => "SEARCH: termination period",
      finishReason: "length",
    });
    expect(asked.answer.content).not.toContain("SEARCH:");
    expect(asked.answer.uncertainty.map((marker) => marker.kind)).not.toContain(
      "incomplete-answer",
    );
  });

  it("offers no plain-text search to a model that searches with its tools", async () => {
    const asked = await askPod({
      slug: "follow-up-tool-turn",
      text: "The notice period is three months.",
      answer: () => "The notice period is three months [1].",
      chatToolTurn: answeringToolTurn(),
    });
    expect(asked.prompts[0]).not.toContain("SEARCH: <search words>");
    expect(asked.reconciled?.extra).not.toHaveProperty("followUpSearchOutcome");
  });

  // #4885: only a search that was offered makes a cut SEARCH line a request instead of an answer.
  it("marks a cut line that looks like a search as unfinished where no search was offered", async () => {
    const asked = await askPod({
      slug: "follow-up-cut-tool-turn",
      text: "The notice period is three months.",
      answer: () => "SEARCH: termination",
      chatToolTurn: answeringToolTurn(),
      finishReason: "length",
    });
    expect(asked.answer.uncertainty.map((marker) => marker.kind)).toContain("incomplete-answer");
  });

  // FU-1218-73.1: the model's words are embedding input like the question, under the same policies.
  it("sends the model's search words to the embedding provider only without their credentials", async () => {
    const credential = `sk-${"a1B2c3D4".repeat(5)}`;
    const asked = await askPod({
      slug: "follow-up-credential",
      text: "The notice period is three months.",
      answer: (_prompt, round) =>
        round === 1
          ? `SEARCH: termination ${credential}`
          : "The notice period is three months [1].",
    });
    expect(asked.prompts).toHaveLength(2);
    expect(asked.embedded.some((text) => text.includes("termination"))).toBe(true);
    expect(asked.embedded.join("\n")).not.toContain(credential);
  });

  it("sends no search words for a Pod whose policy keeps embeddings local", async () => {
    const standard = standardPodModelUsePolicy();
    const asked = await askPod({
      slug: "follow-up-policy",
      text: "The notice period is three months.",
      policy: {
        ...standard,
        operations: { ...standard.operations, externalEmbeddings: "deny" },
      },
      answer: (_prompt, round) =>
        round === 1 ? "SEARCH: termination months" : "The notice period is three months [1].",
    });
    expect(asked.prompts).toHaveLength(2);
    expect(asked.embedded).toEqual([]);
  });

  /** Room for the fixed instructions and some of the merged passages, never for all of them. */
  const SMALL_WINDOW = 1_280;

  it("keeps the found passage first when the window holds fewer passages than were merged", async () => {
    const asked = await askPod({
      slug: "follow-up-fitted",
      text: HANDBOOK,
      window: () => SMALL_WINDOW,
      answer: (_prompt, round) =>
        round === 1 ? "SEARCH: confidentiality lasts" : "Confidentiality lasts forever [1].",
    });
    expect(asked.prompts).toHaveLength(2);
    const [first = "", second = ""] = asked.prompts;
    expect(first).not.toContain("confidentiality lasts forever");
    expect(second).toContain("confidentiality lasts forever");
    expect(citedPassages(second)).toBeLessThan(5);
    // The answer's [1] is the passage the model was shown as [1].
    const citations =
      asked.answer.groundingKind === "local-knowledge" ? asked.answer.citations : [];
    expect(citations).toHaveLength(1);
  });

  it("fits the follow-up round again when the provider names a smaller window", async () => {
    let window = 64_000;
    const asked = await askPod({
      slug: "follow-up-window",
      text: HANDBOOK,
      window: () => window,
      answer: (_prompt, round) => {
        if (round === 1) return "SEARCH: confidentiality lasts";
        if (round > 2) return "Confidentiality lasts forever [1].";
        // What the Gateway does before it reports the overflow: the stated window is adopted.
        window = SMALL_WINDOW;
        const overflow = new ContextOverflowError("provider reported context overflow");
        overflow.reportedContextWindowTokens = window;
        throw overflow;
      },
    });
    expect(asked.prompts).toHaveLength(3);
    expect(asked.ops).toContain("gateway.context-window.retry");
    const [, refused = "", fitted = ""] = asked.prompts;
    expect(citedPassages(fitted)).toBeLessThan(citedPassages(refused));
    expect(fitted).toContain("confidentiality lasts forever");
    expect(asked.reconciled?.extra).toMatchObject({
      followUpSearchCount: 1,
      followUpSearchOutcome: "answered-after-search",
    });
    expect(asked.answer.content).toBe("Confidentiality lasts forever [1].");
  });
});
