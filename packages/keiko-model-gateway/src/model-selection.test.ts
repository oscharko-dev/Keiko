import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigInvalidError } from "@oscharko-dev/keiko-security/errors/gateway";
import { TOOL_CALLING_VERIFICATION_MAX_AGE_MS } from "./config.js";
import { COST_RANK, isConversationEligibleModel } from "./capabilities.js";
import {
  assertConfiguredModel,
  findConfiguredCapability,
  resolveCodingSafeSidecarGatewayProfile,
  selectConfiguredModel,
} from "./model-selection.js";
import type { GatewayConfig, ModelCapability, ModelProviderConfig } from "./types.js";

function verifiedToolCallingProof(): NonNullable<ModelCapability["toolCallingVerification"]> {
  return {
    status: "verified",
    checkedAt: new Date().toISOString(),
    probe: "gateway-tool-calling-v1",
    configurationFingerprint: "0".repeat(64),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

function provider(modelId: string): ModelProviderConfig {
  return {
    modelId,
    baseUrl: "https://provider.example/v1",
    apiKey: "test-config-secret-value-1234567890",
    timeoutMs: 30_000,
    maxRetries: 3,
    retryBaseDelayMs: 500,
  };
}

function config(
  modelIds: readonly string[],
  capabilities: readonly ModelCapability[] = [],
): GatewayConfig {
  return {
    providers: modelIds.map(provider),
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    ...(capabilities.length === 0 ? {} : { capabilities }),
  };
}

function codingSidecarCapability(
  modelId: string,
  overrides: Partial<ModelCapability> = {},
): ModelCapability {
  return {
    id: modelId,
    kind: "chat",
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    toolCalling: true,
    toolCallingVerification: {
      status: "verified",
      checkedAt: new Date().toISOString(),
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: "test-fingerprint",
    },
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "coding-sidecar",
    preferredUseCases: ["Coding"],
    knownLimitations: [],
    ...overrides,
  };
}

function sidecarConfig(
  providers: readonly ModelProviderConfig[],
  capabilities: readonly ModelCapability[],
): GatewayConfig {
  return {
    providers,
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities,
  };
}

describe("selectConfiguredModel", () => {
  it("selects the cheapest configured chat model matching tool and structured-output needs", () => {
    const selected = selectConfiguredModel(
      config(
        ["example-chat-model", "example-chat-model-fast"],
        [
          {
            id: "example-chat-model",
            kind: "chat",
            contextWindow: 0,
            maxOutputTokens: 0,
            toolCalling: true,
            toolCallingVerification: verifiedToolCallingProof(),
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "high",
            latencyClass: "standard",
            throughputHint: "test",
            preferredUseCases: ["Test"],
            knownLimitations: [],
          },
          {
            id: "example-chat-model-fast",
            kind: "chat",
            contextWindow: 0,
            maxOutputTokens: 0,
            toolCalling: true,
            toolCallingVerification: verifiedToolCallingProof(),
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "medium",
            latencyClass: "fast",
            throughputHint: "test",
            preferredUseCases: ["Test"],
            knownLimitations: [],
          },
        ],
      ),
      { kind: "chat", toolCalling: true, structuredOutput: true },
    );
    expect(selected).toBe("example-chat-model-fast");
  });

  it("skips configured models that do not satisfy structured-output requirements", () => {
    const selected = selectConfiguredModel(
      config(
        ["example-chat-model-unstructured"],
        [
          {
            id: "example-chat-model-unstructured",
            kind: "chat",
            contextWindow: 0,
            maxOutputTokens: 0,
            toolCalling: true,
            toolCallingVerification: verifiedToolCallingProof(),
            structuredOutput: false,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "low",
            latencyClass: "fast",
            throughputHint: "test",
            preferredUseCases: ["Test"],
            knownLimitations: [],
          },
        ],
      ),
      {
        kind: "chat",
        toolCalling: true,
        structuredOutput: true,
      },
    );
    expect(selected).toBeUndefined();
  });

  it("selects a configured runtime-declared capability", () => {
    const selected = selectConfiguredModel(
      config(
        ["example-private-chat"],
        [
          {
            id: "example-private-chat",
            kind: "chat",
            contextWindow: 64_000,
            maxOutputTokens: 4_096,
            toolCalling: true,
            toolCallingVerification: verifiedToolCallingProof(),
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "local endpoint",
            preferredUseCases: ["Local coding workflow"],
            knownLimitations: [],
          },
        ],
      ),
      { kind: "chat", toolCalling: true, structuredOutput: true },
    );
    expect(selected).toBe("example-private-chat");
  });

  it("fails closed when a tool-calling proof expires while the process is running", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-28T12:00:00.000Z"));
    const selected = selectConfiguredModel(
      config(
        ["expired-proof"],
        [
          {
            id: "expired-proof",
            kind: "chat",
            contextWindow: 64_000,
            maxOutputTokens: 4_096,
            toolCalling: true,
            toolCallingVerification: {
              ...verifiedToolCallingProof(),
              checkedAt: new Date(
                Date.parse("2026-08-28T12:00:00.000Z") - TOOL_CALLING_VERIFICATION_MAX_AGE_MS - 1,
              ).toISOString(),
            },
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "test",
            preferredUseCases: ["Test"],
            knownLimitations: [],
          },
        ],
      ),
      { kind: "chat", toolCalling: true },
    );

    expect(selected).toBeUndefined();
  });
});

// Customer field incident (0.3.11) generalised: a mode-less OCR engine sitting first in the configured
// list must not become the default for the background callers (commit drafts, PR descriptions, the
// context-profile default) either. They share the chat picker's conversation-default preference.
describe("selectConfiguredModel — conversation-default preference for chat", () => {
  function rankedChat(id: string, overrides: Partial<ModelCapability> = {}): ModelCapability {
    return {
      id,
      kind: "chat",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      toolCalling: false,
      structuredOutput: false,
      streaming: true,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "medium",
      latencyClass: "standard",
      throughputHint: "test",
      preferredUseCases: ["Test"],
      knownLimitations: [],
      ...overrides,
    };
  }

  it.each([
    "dots.ocr",
    "whisper-large-v3",
    "bge-reranker-v2-m3",
    "llama-guard-3-8b",
    "omni-moderation-latest",
  ])(
    "does not elect the mode-less special-purpose model %s ahead of an ordinary chat model",
    (id) => {
      const modelIds = [id, "qwen3-235b-instruct"];
      const capabilities = modelIds.map((modelId) => rankedChat(modelId));
      expect(selectConfiguredModel(config(modelIds, capabilities), { kind: "chat" })).toBe(
        "qwen3-235b-instruct",
      );
    },
  );

  it("ranks the special-purpose engine below a chat model even when it is the cheaper class", () => {
    const capabilities = [
      rankedChat("dots.ocr", { costClass: "low" }),
      rankedChat("qwen3-235b-instruct", { costClass: "high" }),
    ];
    expect(
      selectConfiguredModel(config(["dots.ocr", "qwen3-235b-instruct"], capabilities), {
        kind: "chat",
      }),
    ).toBe("qwen3-235b-instruct");
  });

  it("prefers a gateway-declared chat mode over a mode-less model, then falls back to cost", () => {
    const capabilities = [
      rankedChat("mode-less-cheap", { costClass: "low" }),
      rankedChat("declared-chat", { costClass: "medium", chatModeDeclared: true }),
      rankedChat("declared-chat-cheap", { costClass: "low", chatModeDeclared: true }),
    ];
    expect(
      selectConfiguredModel(
        config(["mode-less-cheap", "declared-chat", "declared-chat-cheap"], capabilities),
        { kind: "chat" },
      ),
    ).toBe("declared-chat-cheap");
  });

  it("keeps the configured order within a tier and never turns the rank into an eligibility gate", () => {
    const ordinary = [rankedChat("mistral-small"), rankedChat("llama-3-70b-instruct")];
    expect(
      selectConfiguredModel(config(["mistral-small", "llama-3-70b-instruct"], ordinary), {
        kind: "chat",
      }),
    ).toBe("mistral-small");
    // A gateway whose ONLY chat-listed model is special-purpose still resolves to it.
    expect(
      selectConfiguredModel(config(["dots.ocr"], [rankedChat("dots.ocr")]), { kind: "chat" }),
    ).toBe("dots.ocr");
  });

  it("does not apply the chat preference to other kinds", () => {
    const embeddings = [
      rankedChat("embed-large", { kind: "embedding", costClass: "high" }),
      rankedChat("embed-small", { kind: "embedding", costClass: "low" }),
    ];
    expect(
      selectConfiguredModel(config(["embed-large", "embed-small"], embeddings), {
        kind: "embedding",
      }),
    ).toBe("embed-small");
  });

  // #4821: an explicitly configured central embedding model wins every embedding selection.
  describe("selectConfiguredModel — central embedding model", () => {
    const embeddings = [
      rankedChat("embed-large", { kind: "embedding", costClass: "high" }),
      rankedChat("embed-small", { kind: "embedding", costClass: "low" }),
      rankedChat("chat-model"),
    ];
    const withCentral = (embeddingModelId: string): GatewayConfig => ({
      ...config(["embed-large", "embed-small", "chat-model"], embeddings),
      retrieval: { embeddingModelId },
    });

    it("selects the configured central model over a cheaper embedding model", () => {
      expect(selectConfiguredModel(withCentral("embed-large"), { kind: "embedding" })).toBe(
        "embed-large",
      );
    });

    it("never binds a chat model named as the central embedding model", () => {
      expect(selectConfiguredModel(withCentral("chat-model"), { kind: "embedding" })).toBe(
        "embed-small",
      );
    });

    it("leaves every other kind untouched", () => {
      expect(selectConfiguredModel(withCentral("embed-large"), { kind: "chat" })).toBe(
        "chat-model",
      );
    });
  });
});

// Issue #810: multimodal (image-input) selection through the config-aware selector.
describe("selectConfiguredModel — supportsImageInput (multimodal) routing", () => {
  function chatCap(id: string, supportsImageInput: boolean): ModelCapability {
    return {
      id,
      kind: "chat",
      contextWindow: 128_000,
      maxOutputTokens: 4_096,
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      supportsImageInput,
      supportsDocumentInput: false,
      workflowEligible: true,
      costClass: "medium",
      latencyClass: "standard",
      throughputHint: "test",
      preferredUseCases: ["Test"],
      knownLimitations: [],
    };
  }

  it("selects the configured vision model by capability when supportsImageInput is requested", () => {
    const selected = selectConfiguredModel(
      config(
        ["example-text-chat", "llama-4-maverick-vision"],
        [chatCap("example-text-chat", false), chatCap("llama-4-maverick-vision", true)],
      ),
      { kind: "chat", supportsImageInput: true },
    );
    expect(selected).toBe("llama-4-maverick-vision");
  });

  it("returns undefined when no configured model advertises image input", () => {
    const selected = selectConfiguredModel(
      config(["example-text-chat"], [chatCap("example-text-chat", false)]),
      { kind: "chat", supportsImageInput: true },
    );
    expect(selected).toBeUndefined();
  });

  // Mutation guard: a default-derived chat model (supportsImageInput === false) must NOT be
  // selected for an image-input query — no silent text fallback masquerading as vision.
  it("excludes a default-derived chat model (no explicit capability) from an image-input query", () => {
    const selected = selectConfiguredModel(config(["gpt-oss-120b"]), {
      kind: "chat",
      supportsImageInput: true,
    });
    expect(selected).toBeUndefined();
  });
});

describe("assertConfiguredModel", () => {
  it("rejects explicit model ids that are not configured as providers", () => {
    expect(() => {
      assertConfiguredModel(config(["example-chat-model"]), "example-chat-model-general");
    }).toThrow(ConfigInvalidError);
  });
});

// Issue #144 / Epic #142: embedding-name heuristic in the config-load derivation fallback.
// These tests exercise the single derivation point (findConfiguredCapability line 44).
describe("findConfiguredCapability — embedding-id heuristic (no explicit capability)", () => {
  it("derives kind:'embedding' for 'text-embedding-3-large' with no explicit capability", () => {
    const cap = findConfiguredCapability(
      config(["text-embedding-3-large"]),
      "text-embedding-3-large",
    );
    expect(cap?.kind).toBe("embedding");
  });

  it("derives kind:'embedding' for 'text-embedding-ada-002' with no explicit capability", () => {
    const cap = findConfiguredCapability(
      config(["text-embedding-ada-002"]),
      "text-embedding-ada-002",
    );
    expect(cap?.kind).toBe("embedding");
  });

  it("derives kind:'embedding' for 'acme-embed' with no explicit capability", () => {
    const cap = findConfiguredCapability(config(["acme-embed"]), "acme-embed");
    expect(cap?.kind).toBe("embedding");
  });

  it("derives kind:'embedding' for 'nomic-embed-text' with no explicit capability", () => {
    const cap = findConfiguredCapability(config(["nomic-embed-text"]), "nomic-embed-text");
    expect(cap?.kind).toBe("embedding");
  });

  it("marks derived embedding capability as NOT conversation-eligible (AC #143/#144)", () => {
    const cap = findConfiguredCapability(
      config(["text-embedding-3-large"]),
      "text-embedding-3-large",
    );
    expect(cap).toBeDefined();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    expect(isConversationEligibleModel(cap!)).toBe(false);
  });

  it("marks derived embedding capability as not workflowEligible", () => {
    const cap = findConfiguredCapability(
      config(["text-embedding-3-large"]),
      "text-embedding-3-large",
    );
    expect(cap?.workflowEligible).toBe(false);
  });

  // Regression guard: unknown chat-looking ids must STILL get kind:'chat'.
  it("derives kind:'chat' for 'gpt-oss-120b' with no explicit capability", () => {
    const cap = findConfiguredCapability(config(["gpt-oss-120b"]), "gpt-oss-120b");
    expect(cap?.kind).toBe("chat");
  });

  it("derives kind:'chat' for 'mistral-large-3' with no explicit capability", () => {
    const cap = findConfiguredCapability(config(["mistral-large-3"]), "mistral-large-3");
    expect(cap?.kind).toBe("chat");
  });

  it("derives kind:'chat' for 'llama-4-maverick-vision' with no explicit capability", () => {
    const cap = findConfiguredCapability(
      config(["llama-4-maverick-vision"]),
      "llama-4-maverick-vision",
    );
    expect(cap?.kind).toBe("chat");
  });

  // The default-capability fallback only applies to ids that are actually configured as
  // providers — an id absent from both the registry and the provider list must yield undefined.
  it("returns undefined for a model id that is not configured as a provider", () => {
    const cap = findConfiguredCapability(config(["example-chat-model"]), "not-configured-model-id");
    expect(cap).toBeUndefined();
  });

  // Explicit capability ALWAYS wins — even when the id looks like an embedding.
  it("respects an explicit kind:'chat' capability for an embedding-looking id", () => {
    const explicitChatCap: ModelCapability = {
      id: "text-embedding-3-large",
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
      throughputHint: "explicit override",
      preferredUseCases: ["Chat"],
      knownLimitations: [],
    };
    const cap = findConfiguredCapability(
      config(["text-embedding-3-large"], [explicitChatCap]),
      "text-embedding-3-large",
    );
    expect(cap?.kind).toBe("chat");
  });
});

// Issue #144: embedding-derived model must not be selectable via a chat query.
describe("selectConfiguredModel — embedding ids are excluded from chat selection", () => {
  it("returns undefined when only an embedding-id model is configured and a chat query is issued", () => {
    const selected = selectConfiguredModel(config(["text-embedding-3-large"]), {
      kind: "chat",
      toolCalling: true,
      structuredOutput: true,
    });
    expect(selected).toBeUndefined();
  });
});

// Issue #762 hardening: each matches() conjunct must be individually decisive, and the cheapest
// tie-break must be deterministic. Without these, mutants that drop the toolCalling/minContextWindow
// guard or flip the cost comparison (`<`→`<=`) survive the suite — the QI selector relies on all of
// them being correct.
describe("selectConfiguredModel — conjunct guards & deterministic tie-break (#762)", () => {
  function chatCap(id: string, overrides: Partial<ModelCapability> = {}): ModelCapability {
    return {
      id,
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
      throughputHint: "test",
      preferredUseCases: ["Test"],
      knownLimitations: [],
      ...overrides,
    };
  }

  it("excludes a model that lacks tool calling when toolCalling is required (guard is decisive)", () => {
    const selected = selectConfiguredModel(
      config(["no-tools"], [chatCap("no-tools", { toolCalling: false })]),
      { kind: "chat", toolCalling: true },
    );
    expect(selected).toBeUndefined();
  });

  it("excludes a model below the requested minimum context window", () => {
    const selected = selectConfiguredModel(
      config(["small-ctx"], [chatCap("small-ctx", { contextWindow: 32_000 })]),
      { kind: "chat", minContextWindow: 64_000 },
    );
    expect(selected).toBeUndefined();
  });

  it("selects a model that meets the requested minimum context window", () => {
    const selected = selectConfiguredModel(
      config(["big-ctx"], [chatCap("big-ctx", { contextWindow: 128_000 })]),
      { kind: "chat", minContextWindow: 64_000 },
    );
    expect(selected).toBe("big-ctx");
  });

  it("breaks an equal-cost tie deterministically in favour of the first-configured model", () => {
    const selected = selectConfiguredModel(
      config(
        ["tie-first", "tie-second"],
        [chatCap("tie-first", { costClass: "low" }), chatCap("tie-second", { costClass: "low" })],
      ),
      { kind: "chat" },
    );
    expect(selected).toBe("tie-first");
  });
});

describe("COST_RANK single source of truth (GEN-DUP-EXACT-002)", () => {
  it("ranks cost classes strictly ascending low < medium < high", () => {
    // model-selection.ts no longer keeps its own COST_RANK copy; it imports this canonical one from
    // capabilities.ts. Pinning the ordering guards the cheapest-first selection contract.
    expect(COST_RANK.low).toBeLessThan(COST_RANK.medium);
    expect(COST_RANK.medium).toBeLessThan(COST_RANK.high);
  });
});

describe("coding profile of an assumed window", () => {
  // PR #3678 review (P1): conversations plan an undeclared window with the default geometry, but
  // a coding run needs a proven one. The Workbench profile must read the stored window.
  it("plans a coding run with the stored window, never the conversation assumption", () => {
    const configValue = sidecarConfig(
      [
        {
          modelId: "hosted-vllm-coder",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
      ],
      [
        {
          ...codingSidecarCapability("hosted-vllm-coder"),
          contextWindow: 4_096,
          maxOutputTokens: 0,
          contextWindowAssumed: true,
        },
      ],
    );
    const result = resolveCodingSafeSidecarGatewayProfile(configValue, {
      modelId: "hosted-vllm-coder",
    });
    expect(result).toMatchObject({ status: "available" });
    if (result.status !== "available") throw new Error("expected an available profile");
    expect(result.runMetadata.maxPromptTokens).toBe(4_096);
  });
});

describe("resolveCodingSafeSidecarGatewayProfile", () => {
  it("honours the concrete coding model selected for the run", () => {
    const configValue = sidecarConfig(
      [
        {
          modelId: "gpt-5.4",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
        {
          modelId: "qwen-coder",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
      ],
      [codingSidecarCapability("gpt-5.4"), codingSidecarCapability("qwen-coder")],
    );

    expect(
      resolveCodingSafeSidecarGatewayProfile(configValue, { modelId: "qwen-coder" }),
    ).toMatchObject({
      status: "available",
      modelAlias: "qwen-coder",
    });
  });

  // Lab ledger F2 (#3873): the profile was hard-coded as non-streaming, so the sidecar buffered every
  // answer of a provider that streams and a slow self-hosted model showed only "Working" until the
  // whole answer existed. Owner decision 2026-10-06: streaming is the default wherever the model
  // streams, and `codingStreaming: "off"` is the operator's opt-out.
  describe("streaming", () => {
    function streamingProfile(
      capability: Partial<ModelCapability>,
      codingStreaming?: GatewayConfig["codingStreaming"],
    ): ReturnType<typeof resolveCodingSafeSidecarGatewayProfile> {
      return resolveCodingSafeSidecarGatewayProfile({
        ...config(["streaming-coder"], [codingSidecarCapability("streaming-coder", capability)]),
        ...(codingStreaming === undefined ? {} : { codingStreaming }),
      });
    }

    it("streams by default when the coding model's capability streams", () => {
      expect(streamingProfile({ streaming: true })).toMatchObject({
        status: "available",
        supportsStreaming: true,
      });
      expect(streamingProfile({ streaming: true }, "on")).toMatchObject({
        supportsStreaming: true,
      });
    });

    it("stays buffered for a model whose capability does not stream", () => {
      expect(streamingProfile({ streaming: false })).toMatchObject({
        status: "available",
        supportsStreaming: false,
      });
    });

    it("stays buffered when the operator switched coding streaming off", () => {
      expect(streamingProfile({ streaming: true }, "off")).toMatchObject({
        status: "available",
        supportsStreaming: false,
      });
    });
  });

  // #3897 S14: the native runtime's provider binding and the sidecar gateway's content-part
  // admission both read the admitted model's declared image input from this one projection.
  describe("image input", () => {
    function imageProfile(
      supportsImageInput: boolean,
    ): ReturnType<typeof resolveCodingSafeSidecarGatewayProfile> {
      return resolveCodingSafeSidecarGatewayProfile(
        config(["vision-coder"], [codingSidecarCapability("vision-coder", { supportsImageInput })]),
      );
    }

    it("publishes declared image input in the run metadata", () => {
      const result = imageProfile(true);
      if (result.status !== "available") throw new Error("expected an available profile");
      expect(result.runMetadata.supportsImageInput).toBe(true);
    });

    it("leaves the run metadata text-only for a model that declares no image input", () => {
      const result = imageProfile(false);
      if (result.status !== "available") throw new Error("expected an available profile");
      expect(result.runMetadata).not.toHaveProperty("supportsImageInput");
    });
  });

  // #3906 AC1: PDF documents reach the model only when its verified capability declares document
  // input; the native provider binding and the sidecar gateway both read this one projection.
  describe("document input", () => {
    function documentProfile(
      supportsDocumentInput: boolean,
    ): ReturnType<typeof resolveCodingSafeSidecarGatewayProfile> {
      return resolveCodingSafeSidecarGatewayProfile(
        config(
          ["document-coder"],
          [codingSidecarCapability("document-coder", { supportsDocumentInput })],
        ),
      );
    }

    it("publishes declared document input in the run metadata", () => {
      const result = documentProfile(true);
      if (result.status !== "available") throw new Error("expected an available profile");
      expect(result.runMetadata.supportsDocumentInput).toBe(true);
    });

    it("leaves the run metadata without document input for a model that declares none", () => {
      const result = documentProfile(false);
      if (result.status !== "available") throw new Error("expected an available profile");
      expect(result.runMetadata).not.toHaveProperty("supportsDocumentInput");
    });
  });

  it("preserves the independent input ceiling in the coding sidecar projection", () => {
    const result = resolveCodingSafeSidecarGatewayProfile(
      config(
        ["capped-coder"],
        [
          {
            ...codingSidecarCapability("capped-coder"),
            maxInputTokens: 16_000,
          },
        ],
      ),
    );
    expect(result).toMatchObject({
      status: "available",
      runMetadata: {
        maxPromptTokens: 128_000,
        inputTokenLimit: 16_000,
      },
    });
  });

  it("selects a configured coding-capable model and omits provider endpoint and credential details", () => {
    const configValue = sidecarConfig(
      [
        {
          modelId: "azure-coding-model",
          baseUrl: "https://azure.example/openai",
          apiKey: "test-placeholder-key",
          apiKeyHeaderName: "api-key",
          endpointStyle: "azure-openai-deployment",
          apiVersion: "2024-06-01",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
      ],
      [codingSidecarCapability("azure-coding-model")],
    );

    const result = resolveCodingSafeSidecarGatewayProfile(configValue);

    expect(result).toMatchObject({
      status: "available",
      profileId: "coding-safe-openai-compatible",
      modelAlias: "azure-coding-model",
      localEndpointPath: "/api/coding-sidecar/gateway",
      // The capability streams and no operator switched it off (lab ledger F2).
      supportsStreaming: true,
      supportsToolCalling: true,
      runMetadata: {
        maxPromptTokens: 128_000,
        maxOutputTokens: 4_096,
        // Owner decision 2026-11-24: the 4 MiB request body stays the memory bound.
        maxInputMessages: 5_000,
        maxRequestBytes: 4_194_304,
      },
    });
    expect(JSON.stringify(result)).not.toContain("baseUrl");
    expect(JSON.stringify(result)).not.toContain("apiKey");
    expect(JSON.stringify(result)).not.toContain("api-key");
  });

  // Release-audit F-01: this resolver reads configuration only, so the projection it publishes must
  // never imply that anything reached the gateway. The probe outcome is threaded in by the caller
  // that holds it (the BFF's profile route); with none supplied the field stays unverified.
  it("publishes an unverified projection unless the caller supplies a probe outcome", () => {
    const configValue = sidecarConfig(
      [
        {
          modelId: "azure-coding-model",
          baseUrl: "https://azure.example/openai",
          apiKey: "test-placeholder-key",
          apiKeyHeaderName: "api-key",
          endpointStyle: "azure-openai-deployment",
          apiVersion: "2024-06-01",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
      ],
      [codingSidecarCapability("azure-coding-model")],
    );

    expect(resolveCodingSafeSidecarGatewayProfile(configValue)).toMatchObject({
      status: "available",
      verification: "unverified",
    });
    expect(
      resolveCodingSafeSidecarGatewayProfile(configValue, { gatewayVerification: "verified" }),
    ).toMatchObject({ status: "available", verification: "verified" });
  });

  // Release-audit F-01: the unavailable reason must be computed over the CHAT capabilities only.
  // Non-chat capabilities (embeddings, speech) never call tools, so quantifying over all
  // configured capabilities blamed "no-tool-calling" for a config whose chat model plainly has
  // tool calling — contradicting the per-model "tools yes" the Settings surface truthfully shows.
  it("never blames tool calling on a non-chat capability that cannot call tools", (): void => {
    const configValue = sidecarConfig(
      [
        {
          modelId: "chat-with-tools",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
        {
          modelId: "text-embedding",
          baseUrl: "https://provider.example/v1",
          apiKey: "secret",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
      ],
      [
        codingSidecarCapability("chat-with-tools"),
        {
          ...codingSidecarCapability("text-embedding", { toolCalling: false }),
          kind: "embedding",
        },
      ],
    );

    // Selecting the embedding model is the one way this config is unavailable; the reason must
    // name the selected model's unsuitability, never a tool-calling gap the chat model lacks.
    expect(
      resolveCodingSafeSidecarGatewayProfile(configValue, { modelId: "text-embedding" }),
    ).toEqual({
      status: "unavailable",
      reason: "non-coding-capable",
    });
  });

  // Owner decision for 1.1.1: neither a coding use-case label nor the manual workflow flag gates
  // the Workbench. A gateway-discovered model carries neither, and a customer whose models had all
  // passed the live forced tool-call probe was offered none.
  it("admits a verified tool-calling chat model without a coding label or workflow flag", () => {
    const configValue = sidecarConfig(
      [
        {
          modelId: "chat-only-sidecar",
          baseUrl: "https://provider.example/openai",
          apiKey: "chat-only-secret",
          timeoutMs: 30_000,
          maxRetries: 3,
          retryBaseDelayMs: 500,
        },
      ],
      [
        codingSidecarCapability("chat-only-sidecar", {
          preferredUseCases: ["Chat"],
          workflowEligible: false,
        }),
      ],
    );

    expect(resolveCodingSafeSidecarGatewayProfile(configValue)).toMatchObject({
      status: "available",
      modelAlias: "chat-only-sidecar",
    });
  });

  it.each([
    {
      label: "deployment policy disabled",
      result: resolveCodingSafeSidecarGatewayProfile(sidecarConfig([], []), {
        deploymentPolicyDisabled: true,
      }),
      reason: "deployment-policy-disabled" as const,
    },
    {
      label: "subscription source",
      result: resolveCodingSafeSidecarGatewayProfile(sidecarConfig([], []), {
        modelSource: "chatgpt-codex-subscription-profile",
      }),
      reason: "subscription-source" as const,
    },
  ])("fails closed for $label", ({ result, reason }) => {
    expect(result).toEqual({ status: "unavailable", reason });
  });

  it.each([
    {
      label: "non-chat capability",
      config: sidecarConfig(
        [
          {
            modelId: "text-model",
            baseUrl: "https://provider.example/v1",
            apiKey: "secret",
            timeoutMs: 30_000,
            maxRetries: 3,
            retryBaseDelayMs: 500,
          },
        ],
        [
          {
            ...codingSidecarCapability("text-model"),
            kind: "embedding",
          },
        ],
      ),
      reason: "non-chat" as const,
    },
    {
      label: "tool-calling disabled",
      config: sidecarConfig(
        [
          {
            modelId: "no-tools",
            baseUrl: "https://provider.example/v1",
            apiKey: "secret",
            timeoutMs: 30_000,
            maxRetries: 3,
            retryBaseDelayMs: 500,
          },
        ],
        // Disabled means refuted by the forced probe: a demoted verified proof is one to renew
        // instead (config.test.ts, "leaves a lapsed or moved proof renewable").
        [
          codingSidecarCapability("no-tools", {
            toolCalling: false,
            toolCallingVerification: { ...verifiedToolCallingProof(), status: "unsupported" },
          }),
        ],
      ),
      reason: "no-tool-calling" as const,
    },
    // A check that never concluded is not a model that cannot call tools.
    {
      label: "tool check never concluded",
      config: sidecarConfig(
        [
          {
            modelId: "not-checked",
            baseUrl: "https://provider.example/v1",
            apiKey: "secret",
            timeoutMs: 30_000,
            maxRetries: 3,
            retryBaseDelayMs: 500,
          },
        ],
        [
          codingSidecarCapability("not-checked", {
            toolCalling: false,
            toolCallingVerification: { ...verifiedToolCallingProof(), status: "unverified" },
          }),
        ],
      ),
      reason: "tool-calling-unverified" as const,
    },
    {
      label: "missing credentials",
      config: sidecarConfig(
        [
          {
            modelId: "missing-credentials",
            baseUrl: " ",
            apiKey: "",
            timeoutMs: 30_000,
            maxRetries: 3,
            retryBaseDelayMs: 500,
          },
        ],
        [codingSidecarCapability("missing-credentials")],
      ),
      reason: "missing-credentials" as const,
    },
  ])("fails closed for $label", ({ config: configValue, reason }) => {
    expect(resolveCodingSafeSidecarGatewayProfile(configValue)).toEqual({
      status: "unavailable",
      reason,
    });
  });
});

// Coding run 24 (2026-09-11, F73): admitted while gpt-5.4's forced tool-call proof was 3.5 min short
// of 24 h; from the first call after the proof aged out, every call was refused as
// "non-coding-capable" and the run could not recover.
describe("resolveCodingSafeSidecarGatewayProfile — tool-calling proof age", () => {
  const checkedAt = Date.parse("2026-09-10T04:30:32.744Z");
  const agedOutAt = checkedAt + TOOL_CALLING_VERIFICATION_MAX_AGE_MS + 3_732;
  const admittedAt = checkedAt + TOOL_CALLING_VERIFICATION_MAX_AGE_MS - 210_000;
  const proof = {
    status: "verified" as const,
    checkedAt: new Date(checkedAt).toISOString(),
    probe: "gateway-tool-calling-v1" as const,
    configurationFingerprint: "0".repeat(64),
  };
  function provider54(modelId: string): ModelProviderConfig {
    return {
      modelId,
      baseUrl: "https://provider.example/v1",
      apiKey: "secret",
      timeoutMs: 30_000,
      maxRetries: 3,
      retryBaseDelayMs: 500,
    };
  }
  function laneConfig(): GatewayConfig {
    return sidecarConfig(
      [provider54("gpt-5.4"), provider54("mistral-large")],
      [
        codingSidecarCapability("gpt-5.4", { toolCallingVerification: proof }),
        codingSidecarCapability("mistral-large", {
          toolCalling: false,
          toolCallingVerification: { ...proof, status: "unsupported" },
          workflowEligible: false,
          preferredUseCases: ["Chat"],
        }),
      ],
    );
  }

  it("serves the model a run was admitted with after the proof ages out", () => {
    vi.useFakeTimers({ now: agedOutAt });
    expect(
      resolveCodingSafeSidecarGatewayProfile(laneConfig(), {
        modelId: "gpt-5.4",
        verificationAtMs: admittedAt,
      }),
    ).toMatchObject({ status: "available", modelAlias: "gpt-5.4" });
  });

  it("names a stale proof instead of calling a coding model non-coding-capable", () => {
    vi.useFakeTimers({ now: agedOutAt });
    expect(
      resolveCodingSafeSidecarGatewayProfile(laneConfig(), { modelId: "gpt-5.4" }),
    ).toMatchObject({ status: "unavailable", reason: "tool-calling-unverified" });
    expect(resolveCodingSafeSidecarGatewayProfile(laneConfig())).toMatchObject({
      status: "unavailable",
      reason: "tool-calling-unverified",
    });
  });

  it("still calls a selected model without a coding use case non-coding-capable", () => {
    vi.useFakeTimers({ now: admittedAt });
    expect(
      resolveCodingSafeSidecarGatewayProfile(laneConfig(), { modelId: "mistral-large" }),
    ).toMatchObject({ status: "unavailable", reason: "non-coding-capable" });
  });
});

// #3873 (F17): the coding turn's output allowance. Gemma 4 31B behind LiteLLM declared no output
// limit, so the run reserved the shared chat profile's 8k of its 128k window and spent all of it on
// reasoning before the tool call; a coding turn now reserves 16k where the provider declares no
// limit, the declared limit where it does, and never more than a quarter of the window.
describe("resolveCodingSafeSidecarGatewayProfile — coding output allowance (#3873 F17)", () => {
  function outputAllowance(overrides: Partial<ModelCapability>): number {
    const result = resolveCodingSafeSidecarGatewayProfile(
      config(["reasoning-coder"], [codingSidecarCapability("reasoning-coder", overrides)]),
    );
    if (result.status !== "available") throw new Error("expected an available profile");
    return result.runMetadata.maxOutputTokens;
  }

  // Owner decision 2026-11-24: the undeclared coding reserve is 32k, still capped at a quarter of the
  // window.
  it("reserves 32k for an undeclared output limit on a 128k window, up from the chat profile's 8k", () => {
    expect(outputAllowance({ contextWindow: 131_072, maxOutputTokens: 0 })).toBe(32_768);
    expect(outputAllowance({ contextWindow: 128_000, maxOutputTokens: 0 })).toBe(32_000);
    expect(outputAllowance({ contextWindow: 262_144, maxOutputTokens: 0 })).toBe(32_768);
  });

  it("keeps the provider-declared output limit when the window can hold it", () => {
    expect(outputAllowance({ contextWindow: 128_000, maxOutputTokens: 4_096 })).toBe(4_096);
    expect(outputAllowance({ contextWindow: 131_072, maxOutputTokens: 32_768 })).toBe(32_768);
  });

  it("bounds a large declared limit to a quarter of the window so the prompt keeps three quarters", () => {
    expect(outputAllowance({ contextWindow: 131_072, maxOutputTokens: 131_072 })).toBe(32_768);
  });

  it("never reserves more than a quarter of a small undeclared window", () => {
    expect(outputAllowance({ contextWindow: 32_000, maxOutputTokens: 0 })).toBe(8_000);
    expect(outputAllowance({ contextWindow: 4_096, maxOutputTokens: 0 })).toBe(1_024);
  });

  it("never reserves less than the shared chat profile does for a very large undeclared window", () => {
    // The shared profile scales its reserve with the window (62,500 of a million tokens).
    expect(outputAllowance({ contextWindow: 1_000_000, maxOutputTokens: 0 })).toBe(62_500);
  });
});
