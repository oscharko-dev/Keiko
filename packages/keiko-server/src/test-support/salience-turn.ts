import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import type { ConversationMemoryActionWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { UiHandlerDeps } from "../deps.js";
import { resolveMemoryOperatorSwitch } from "../memory-enablement.js";
import { learnStoredTurn, type StoredLearningTurn } from "../memory-salience.js";

/** Exercise the pass's actual single-turn path with a stored turn and no live gateway. */
export async function actionsForStoredTurn(
  deps: UiHandlerDeps,
  request: StoredLearningTurn["request"],
  context: StoredLearningTurn["context"],
  modelId: string,
  assistantText: string,
  surface: StoredLearningTurn["surface"] = "desktop",
  correlationId = "test-assistant-turn",
): Promise<readonly ConversationMemoryActionWire[]> {
  const env = { KEIKO_MEMORY: "on", ...deps.env };
  const memoryOperatorSwitch =
    deps.memoryOperatorSwitch ?? resolveMemoryOperatorSwitch(env.KEIKO_MEMORY);
  const result = await learnStoredTurn(
    { ...deps, env, memoryOperatorSwitch },
    {
      request,
      context,
      modelId,
      assistantText,
      surface,
      correlationId,
      parentCorrelationId: "test-pass",
    },
    new AbortController().signal,
  );
  return result.actions;
}

/** Fill in the structured fields of scripted learner replies. Invalid-reply tests override them. */
export const SALIENCE_ITEM_DEFAULTS = {
  turn: 1,
  kind: "lasting",
  relevance: "high",
  relation: "new",
  related: null,
  earlier: null,
  state: null,
  decision: null,
} as const;

export function salienceConfig(
  modelId: string,
  supportsResponseFormat: boolean,
  supportsSeeding = false,
): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl: "https://provider.example/v1",
        apiKey: "fixture",
        timeoutMs: 30_000,
        maxRetries: 0,
        retryBaseDelayMs: 500,
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [
      {
        id: modelId,
        kind: "chat",
        contextWindow: 64_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: false,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: false,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "test",
        preferredUseCases: ["Tests"],
        knownLimitations: [],
        supportsResponseFormat,
        supportsSeeding,
      },
    ],
  };
}
