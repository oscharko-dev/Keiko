import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import type { GatewayReadinessReport } from "@oscharko-dev/keiko-contracts/bff-wire";
import { E2E_CHAT_MODEL_ID } from "./chat-model-activation.js";

// Only the alternate-state journeys use these responses. The primary browser journey
// measures mutations against the live server and uses the ordinary model fixture.
export function alternateModelCatalog(fields?: Pick<ModelCapability, "contextWindow">): {
  readonly models: readonly [ModelCapability, ModelCapability];
} {
  const chat: ModelCapability = {
    id: E2E_CHAT_MODEL_ID,
    kind: "chat",
    contextWindow: fields?.contextWindow ?? 4_096,
    maxOutputTokens: 1024,
    toolCalling: true,
    structuredOutput: false,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "fixture",
    preferredUseCases: ["Chat"],
    knownLimitations: [],
  };
  const voice: ModelCapability = {
    ...chat,
    id: "fixture-speech",
    kind: "voice",
    toolCalling: false,
    streaming: false,
    supportsSpeechOutput: true,
    voiceProviderLocality: "azure-foundry",
    supportedVoicePersonas: [],
  };
  return { models: [chat, voice] };
}

export function readinessFor(modelId: string): GatewayReadinessReport {
  return {
    modelId,
    checkedAt: new Date().toISOString(),
    overallStatus: "ready",
    probes: [
      { name: "chat", status: "passed", latencyMs: 12, evidence: "Checked locally" },
      {
        name: "long_context",
        status: "passed",
        latencyMs: 99,
        evidence: "32000 approximate tokens were accepted and the sentinel was recovered.",
      },
    ],
    verifiedCapabilities: { testedContextTokens: 32_000 },
  };
}
