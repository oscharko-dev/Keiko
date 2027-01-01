import { openKnowledgeStore } from "@oscharko-dev/keiko-local-knowledge";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import { expect, it } from "vitest";

import { searchModelReader } from "./local-knowledge-handlers.js";

function embeddingConfig(modelId: string): GatewayConfig {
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
    capabilities: [
      {
        id: modelId,
        kind: "embedding",
        contextWindow: 8192,
        maxOutputTokens: 0,
        toolCalling: false,
        structuredOutput: false,
        streaming: false,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: false,
        costClass: "low",
        latencyClass: "fast",
        throughputHint: "Configured endpoint",
        preferredUseCases: ["Embeddings"],
        knownLimitations: [],
      },
    ],
    circuitBreaker: { failureThreshold: 3, cooldownMs: 1000, halfOpenProbes: 1 },
  };
}

it("reads the live search model throughout a background Pod job", () => {
  const store = openKnowledgeStore({ dbPath: ":memory:" });
  try {
    let config: GatewayConfig | undefined = embeddingConfig("first");
    const read = searchModelReader(() => config, store);
    expect(read()?.modelId).toBe("first");
    config = embeddingConfig("second");
    expect(read()?.modelId).toBe("second");
    config = undefined;
    expect(read()).toBeUndefined();
  } finally {
    store.close();
  }
});
