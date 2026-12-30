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
