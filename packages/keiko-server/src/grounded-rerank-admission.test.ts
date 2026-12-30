import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GatewayConfig,
  LiteLLMRerankRequest,
  RerankOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import {
  DEFAULT_GROUNDING_LIMITS,
  GROUNDING_LIMIT_CEILINGS,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { KnowledgeCapsule, RetrievalReference } from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  getCapsule,
  openKnowledgeStore,
  updateCapsuleState,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { seedCapsuleWithVectors } from "@oscharko-dev/keiko-local-knowledge/testing";
import { referenceRerankerForScope } from "./local-knowledge-grounded-qa.js";
import type { UiHandlerDeps } from "./deps.js";
import { buildRedactor, createRunRegistry } from "./index.js";
import { createInMemoryUiStore } from "./store/index.js";
import { rerankSelection, type RerankSelectionInput } from "./grounded-rerank-facade.js";

function depsWith(
  config: GatewayConfig,
  rerankRequest: (request: LiteLLMRerankRequest) => Promise<RerankOutcome>,
): UiHandlerDeps {
  const env: Record<string, string> = {};
  return {
    config,
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env,
    redactor: buildRedactor(env, config),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    rerankRequest,
  };
}

const config: GatewayConfig = {
  providers: [],
  capabilities: [],
  circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
  reranker: {
    modelId: "test-reranker",
    baseUrl: "https://reranker.invalid/v1",
    apiKey: "test-placeholder",
    timeoutMs: 30_000,
  },
};

async function podReferences(store: KnowledgeStore): Promise<{
  readonly capsules: readonly KnowledgeCapsule[];
  readonly references: readonly RetrievalReference[];
}> {
  const { capsuleId, sourceId, documentId, chunkIds } = await seedCapsuleWithVectors(store, {
    modelUsePolicy: standardPodModelUsePolicy(),
    text: Array.from({ length: 100 }, (_, i) => `Passage ${String(i)} about a question.`).join(
      "\n",
    ),
    chunkingOptions: { maxTokens: 4, minTokens: 0, overlapTokens: 0 },
  });
  const capsule = getCapsule(store, capsuleId);
  if (!capsule) throw new Error("Missing seeded Pod");
  const references = chunkIds.slice(0, 100).map((chunkId, index) => ({
    capsuleId,
    chunkId,
    score: 1 / (index + 1),
    citation: { capsuleId, sourceId, documentId, chunkId, safeDisplayName: "example.md" },
  }));
  return { capsules: [capsule], references };
}

function pair(
  deps: UiHandlerDeps,
  documentFor: (id: string) => string,
): RerankSelectionInput<string> {
  return {
    deps,
    query: "question",
    candidates: ["one", "two"],
    documentFor,
    topN: 1,
    fallbackMode: "slice-topN",
  };
}

describe("reranker candidate preparation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps the default Pod rerank pool and keeps its last candidate eligible", async () => {
    const limits = DEFAULT_GROUNDING_LIMITS;
    const size = limits.maxRerankCandidates;
    const store = openKnowledgeStore({ dbPath: ":memory:" });
    const send = vi
      .fn<(request: LiteLLMRerankRequest) => Promise<RerankOutcome>>()
      .mockResolvedValue({
        ok: true,
        value: { modelId: "test-reranker", results: [{ index: size - 1 }] },
      });
    const deps = depsWith(config, send);
    try {
      const seeded = await seedCapsuleWithVectors(store, {
        text: "Alpha beta gamma delta. ".repeat((size + 2) * 32),
        chunkingOptions: { maxTokens: 128, minTokens: 0, overlapTokens: 0 },
      });
      updateCapsuleState(store, seeded.capsuleId, "ready");
      const capsule = getCapsule(store, seeded.capsuleId);
      if (capsule === undefined) throw new Error("Missing test capsule");
      const references = seeded.chunkIds.slice(0, size + 1).map((chunkId) => ({
        capsuleId: seeded.capsuleId,
        chunkId,
        score: 0.5,
        citation: {
          capsuleId: seeded.capsuleId,
          sourceId: seeded.sourceId,
          documentId: seeded.documentId,
          chunkId,
          safeDisplayName: "guide.md",
        },
      }));
      expect(references).toHaveLength(size + 1);
      const ranker = referenceRerankerForScope(deps, store, { capsules: [capsule] }, limits, {
        assertCurrent: () => undefined,
        correlationId: "rerank-pool",
      });
      const result = await ranker.rerank({
        query: { conversationId: "pool", text: "alpha" },
        references,
      });
      const request = send.mock.calls[0]?.[0];
      expect(request?.documents).toHaveLength(size);
      expect(request?.documents.every((document) => document.length > 0)).toBe(true);
      expect(request?.topN).toBe(limits.maxPromptReferences);
      expect(result.references[0]).toEqual(references[size - 1]);
      expect(result.diagnostics).toMatchObject({
        status: "applied",
        candidateCount: size,
        documentCount: size,
        keptCount: 1,
      });
    } finally {
      store.close();
      deps.store.close();
    }
  });

  it.each([0, DEFAULT_GROUNDING_LIMITS.maxRerankCandidates])(
    "stops before dispatch when evidence expires after %i reads",
    async (count) => {
      const read = vi.fn((id: string) => id);
      const send = vi.fn<() => Promise<RerankOutcome>>();
      const deps = depsWith(config, send);
      try {
        const selection = {
          ...pair(deps, read),
          candidates: Array.from({ length: DEFAULT_GROUNDING_LIMITS.maxRerankCandidates }, (_, i) =>
            String(i),
          ),
          assertEvidenceCurrent: (): void => {
            if (read.mock.calls.length >= count) throw new Error("Scope changed");
          },
        };
        await expect(rerankSelection(selection)).rejects.toThrow("Scope changed");
        expect(read.mock.calls.length).toBe(count);
        expect(send).not.toHaveBeenCalled();
      } finally {
        deps.store.close();
      }
    },
  );

  it.each([
    { pool: 64, prompt: 16, index: 63, submitted: 64, invalid: false },
    { pool: 3, prompt: 5, index: 4, submitted: 5, invalid: false },
    { pool: 3, prompt: 2, index: 3, submitted: 3, invalid: true },
  ])(
    "judges $submitted Pod excerpts with a pool of $pool and room for $prompt",
    async ({ pool, prompt, index, submitted, invalid }) => {
      const store = openKnowledgeStore({ dbPath: ":memory:" });
      const send = vi
        .fn<(request: LiteLLMRerankRequest) => Promise<RerankOutcome>>()
        .mockResolvedValue({
          ok: true,
          value: { modelId: "test-reranker", results: [{ index }, { index: 0 }] },
        });
      const deps = depsWith(config, send);
      try {
        const { capsules, references } = await podReferences(store);
        expect(references.length).toBeGreaterThan(submitted);
        const ranker = referenceRerankerForScope(
          deps,
          store,
          { capsules },
          {
            ...DEFAULT_GROUNDING_LIMITS,
            maxPromptReferences: prompt,
            maxRerankCandidates: pool,
          },
          { assertCurrent: vi.fn(), correlationId: "rerank-boundary" },
        );
        const result = await ranker.rerank({
          references,
          query: { conversationId: "pool", text: "question" },
        });
        const documents = send.mock.calls[0]?.[0].documents;
        expect(documents).toHaveLength(submitted);
        expect(documents?.every((text) => text.length > 0)).toBe(true);
        expect(result.references).toEqual(
          invalid ? references.slice(0, prompt) : [references[index], references[0]],
        );
        expect(result.diagnostics).toMatchObject({
          status: invalid ? "invalid-response" : "applied",
          candidateCount: submitted,
          documentCount: submitted,
          keptCount: 2,
        });
      } finally {
        deps.store.close();
        store.close();
      }
    },
  );

  it("ends the pause when a readiness check succeeds", async () => {
    const send = vi.fn<() => Promise<RerankOutcome>>().mockResolvedValue({
      ok: true,
      value: { modelId: "test-reranker", results: [{ index: 1 }] },
    });
    send.mockResolvedValueOnce({ ok: false, kind: "timeout" });
    const read = vi.fn((id: string) => id);
    const deps = depsWith(config, send);
    const selection = pair(deps, read);
    try {
      await rerankSelection(selection);
      expect((await rerankSelection({ ...selection, readinessCheck: true })).selected).toEqual([
        "two",
      ]);
      expect((await rerankSelection(selection)).selected).toEqual(["two"]);
      expect(send).toHaveBeenCalledTimes(3);
      expect(read).toHaveBeenCalledTimes(6);
    } finally {
      deps.store.close();
    }
  });

  it("releases a probe after a local read fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const send = vi.fn<() => Promise<RerankOutcome>>().mockResolvedValue({
      ok: false,
      kind: "timeout",
    });
    const deps = depsWith(config, send);
    const selection = pair(deps, (id) => id);
    try {
      await rerankSelection(selection);
      vi.setSystemTime(5 * 60_000 + 1);
      const refused = (): never => {
        throw new Error("Scope changed");
      };
      await expect(rerankSelection({ ...selection, documentFor: refused })).rejects.toThrow(
        "Scope changed",
      );
      expect(send).toHaveBeenCalledOnce();
      await rerankSelection(selection);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      deps.store.close();
    }
  });

  it.each([
    1,
    DEFAULT_GROUNDING_LIMITS.maxPromptReferences,
    DEFAULT_GROUNDING_LIMITS.maxRerankCandidates,
    GROUNDING_LIMIT_CEILINGS.maxRerankCandidates,
  ])("reads no excerpts from a paused pool of %i", async (size) => {
    const read = vi.fn((id: number) => String(id));
    const send = vi.fn<() => Promise<RerankOutcome>>().mockResolvedValue({
      ok: false,
      kind: "timeout",
    });
    const deps = depsWith(config, send);
    const candidates = Array.from({ length: size + 1 }, (_, index) => index);
    const selection = {
      deps,
      query: "question",
      candidates,
      providerCandidates: candidates.slice(0, size),
      documentFor: read,
      topN: 1,
      fallbackMode: "slice-topN" as const,
    };
    try {
      const first = await rerankSelection(selection);
      expect(read).toHaveBeenCalledTimes(size);
      expect(first.diagnostics).toMatchObject({ candidateCount: size, documentCount: size });
      read.mockClear();
      const paused = await rerankSelection(selection);
      expect(read).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      expect(paused.selected).toEqual([0]);
      expect(paused.diagnostics).toMatchObject({
        candidateCount: size,
        documentCount: 0,
        keptCount: 1,
        failureKind: "timeout",
        latencyMs: 0,
      });
    } finally {
      deps.store.close();
    }
  });
});
