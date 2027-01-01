import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigInvalidError } from "@oscharko-dev/keiko-security/errors/gateway";
import { DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_HALF_OPEN_PROBES,
  TOOL_CALLING_VERIFICATION_MAX_AGE_MS,
  hasConfiguredEnvModelProvider,
  loadConfigFromFile,
  loadEgressConfigFromFile,
  migrateLegacyChatContextWindows,
  parseCapabilityList,
  parseEnvEgressConfigFaultTolerant,
  parseGatewayConfig,
  parseModelCapability,
  resolveOutboundHttpEgressConfig,
  resolvePrDescriptionBrandingFromConfig,
  toolCallingConfigurationFingerprint,
  toSafeObject,
  trimTrailingAzureOpenAiSegment,
  type ParseGatewayConfigOptions,
  isEgressOnlyConfigFile,
} from "./config.js";
import { resolveCodingSafeSidecarGatewayProfile } from "./model-selection.js";
import type { ModelCapability } from "./types.js";

describe("source-bound discovered provider credentials", () => {
  function linkedRaw(change: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      providers: [
        {
          modelId: "derived-model",
          baseUrl: "https://gw.example/v1",
          apiKeySourceModelId: "source-model",
          ...change,
        },
        { modelId: "source-model", baseUrl: "https://gw.example/v1" },
      ],
    };
  }
  const sourceEnv = { KEIKO_MODEL_SOURCE_MODEL_API_KEY: "transient-source-key" };

  it("retains an actual source vault reference underneath a transient environment override", () => {
    const config = parseGatewayConfig(
      {
        providers: [
          {
            modelId: "source-model",
            baseUrl: "https://gw.example/v1",
            apiKeySecretRef: "existing-source-reference",
          },
        ],
      },
      sourceEnv,
    );
    expect(config.providers[0]?.apiKey).toBe("transient-source-key");
    expect(config.providers[0]?.apiKeySecretRef).toBe("existing-source-reference");
    expect(JSON.stringify(toSafeObject(config))).not.toContain("existing-source-reference");
  });

  it("resolves a source-bound alias independent of ordering and rotates with its source", () => {
    const first = parseGatewayConfig(linkedRaw(), sourceEnv);
    expect(first.providers[0]?.apiKey).toBe(sourceEnv.KEIKO_MODEL_SOURCE_MODEL_API_KEY);
    expect(first.providers[0]?.apiKeySourceModelId).toBe("source-model");
    const rotated = parseGatewayConfig(linkedRaw(), {
      KEIKO_MODEL_SOURCE_MODEL_API_KEY: "rotated-source-key",
    });
    expect(rotated.providers[0]?.apiKey).toBe("rotated-source-key");
    expect(JSON.stringify(toSafeObject(first))).not.toContain("apiKeySourceModelId");
    expect(JSON.stringify(toSafeObject(first))).not.toContain("transient-source-key");
  });

  it("uses the source's existing vault reference without creating an alias reference", () => {
    const raw = linkedRaw();
    raw.providers = [
      {
        modelId: "source-model",
        baseUrl: "https://gw.example/v1",
        apiKeySecretRef: "existing-source-reference",
      },
      {
        modelId: "derived-model",
        baseUrl: "https://gw.example/v1",
        apiKeySourceModelId: "source-model",
      },
    ];
    const resolver = vi.fn((reference: string) =>
      reference === "existing-source-reference" ? "durable-source-key" : undefined,
    );
    const config = parseGatewayConfig(raw, {}, { secretResolver: resolver });
    expect(config.providers[1]?.apiKey).toBe("durable-source-key");
    expect(resolver).toHaveBeenCalledExactlyOnceWith("existing-source-reference");
  });

  it("keeps an explicit alias environment override transient", () => {
    const config = parseGatewayConfig(linkedRaw(), {
      ...sourceEnv,
      KEIKO_MODEL_DERIVED_MODEL_API_KEY: "alias-override",
    });
    expect(config.providers[0]?.apiKey).toBe("alias-override");
    expect(config.providers[0]?.apiKeySourceModelId).toBe("source-model");
  });

  it.each([
    { apiKeySourceModelId: "missing-model" },
    { apiKeySourceModelId: "derived-model" },
    { baseUrl: "https://other.example/v1" },
    { apiKeyHeaderName: "api-key" },
    { apiKey: "ambiguous-plaintext" },
    { apiKeySecretRef: "ambiguous-reference" },
  ])("rejects invalid or ambiguous source bindings: %j", (change) => {
    expect(() => parseGatewayConfig(linkedRaw(change), sourceEnv)).toThrow(ConfigInvalidError);
  });
});

interface RawProvider {
  modelId: string;
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
}

interface ToolCallingProofProvider extends RawProvider {
  readonly capability: Record<string, unknown>;
}

interface ToolCallingProofRaw {
  readonly providers: readonly [ToolCallingProofProvider];
  readonly circuitBreaker: {
    readonly failureThreshold: number;
    readonly cooldownMs: number;
    readonly halfOpenProbes: number;
  };
}

function validProvider(): RawProvider {
  return {
    modelId: "example-chat-model",
    baseUrl: "https://host.example/v1",
    apiKey: "example-test-token-1234567890",
    timeoutMs: 30000,
    maxRetries: 3,
    retryBaseDelayMs: 500,
  };
}

function validRaw(): unknown {
  return {
    providers: [validProvider()],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
  };
}

// Builds a config whose single provider is `mutate(validProvider())`.
function rawWithProvider(mutate: (provider: RawProvider) => Record<string, unknown>): unknown {
  return {
    providers: [mutate(validProvider())],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
  };
}

function rawToolCallingProof(): ToolCallingProofRaw {
  return rawWithProvider((provider) => ({
    ...provider,
    capability: {
      kind: "chat",
      contextWindow: 8_192,
      maxOutputTokens: 1_024,
      toolCalling: true,
      structuredOutput: false,
      streaming: true,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "medium",
      latencyClass: "standard",
      throughputHint: "test",
      preferredUseCases: ["Chat"],
      knownLimitations: [],
    },
  })) as ToolCallingProofRaw;
}

describe("parseGatewayConfig", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("parses a structurally valid config", () => {
    const config = parseGatewayConfig(validRaw());
    expect(config.providers).toHaveLength(1);
    expect(config.providers[0]?.modelId).toBe("example-chat-model");
    expect(config.providers[0]?.apiKeyHeaderName).toBe("authorization");
    expect(config.circuitBreaker.failureThreshold).toBe(5);
    expect(config.reranker).toBeUndefined();
  });

  it("parses an explicit Azure OpenAI deployment endpoint style and API version", () => {
    const config = parseGatewayConfig(
      rawWithProvider((p) => ({
        ...p,
        baseUrl: "https://voice.example.cognitiveservices.azure.com",
        endpointStyle: "azure-openai-deployment",
        apiVersion: "2025-03-01-preview",
      })),
    );
    expect(config.providers[0]?.endpointStyle).toBe("azure-openai-deployment");
    expect(config.providers[0]?.apiVersion).toBe("2025-03-01-preview");
  });

  it("accepts per-model environment overrides for endpoint style and API version", () => {
    const config = parseGatewayConfig(validRaw(), {
      KEIKO_MODEL_EXAMPLE_CHAT_MODEL_ENDPOINT_STYLE: "azure-openai-deployment",
      KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_VERSION: "2025-03-01-preview",
    });
    expect(config.providers[0]?.endpointStyle).toBe("azure-openai-deployment");
    expect(config.providers[0]?.apiVersion).toBe("2025-03-01-preview");
  });

  it("parses realtime auth mode from config and per-model environment", () => {
    const fromConfig = parseGatewayConfig(
      rawWithProvider((p) => ({ ...p, realtimeAuthMode: "ephemeral-session" })),
    );
    expect(fromConfig.providers[0]?.realtimeAuthMode).toBe("ephemeral-session");

    const fromEnv = parseGatewayConfig(validRaw(), {
      KEIKO_MODEL_EXAMPLE_CHAT_MODEL_REALTIME_AUTH_MODE: "ephemeral-session",
    });
    expect(fromEnv.providers[0]?.realtimeAuthMode).toBe("ephemeral-session");
  });

  it("requires explicit continuation policy and invalidates earlier readiness proofs", () => {
    const ordinary = parseGatewayConfig(validRaw()).providers[0];
    const configured = parseGatewayConfig(
      rawWithProvider((p) => ({ ...p, reasoningContinuation: "required-with-tools" })),
    ).providers[0];
    expect(configured?.reasoningContinuation).toBe("required-with-tools");
    if (ordinary === undefined || configured === undefined) throw new TypeError("Missing provider");
    expect(toolCallingConfigurationFingerprint(configured)).not.toBe(
      toolCallingConfigurationFingerprint(ordinary),
    );
    expect(() =>
      parseGatewayConfig(rawWithProvider((p) => ({ ...p, reasoningContinuation: "guess" }))),
    ).toThrow(/reasoningContinuation/u);
  });

  it("rejects an unknown realtime auth mode", () => {
    expect(() =>
      parseGatewayConfig(rawWithProvider((p) => ({ ...p, realtimeAuthMode: "magic-token" }))),
    ).toThrow(/realtimeAuthMode must be one of/u);
  });

  // #2906 KEIKO-0567 — Gateway's constructor keys providers by modelId in a Map; a duplicate
  // silently lets the later entry win. Reject it at the config-parse boundary so a
  // chat/embedding modelId that collides with a later voice-role deployment name never
  // silently redirects chat traffic to the voice provider.
  it("rejects a config with two provider entries sharing the same modelId", () => {
    const raw = {
      providers: [
        { ...validProvider(), modelId: "shared-model" },
        { ...validProvider(), modelId: "shared-model" },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
    };
    let caught: unknown = undefined;
    try {
      parseGatewayConfig(raw);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigInvalidError);
    expect((caught as Error).message).toContain("shared-model");
  });

  it("parses and validates the provider output-token parameter", () => {
    const config = parseGatewayConfig(
      rawWithProvider((p) => ({ ...p, outputTokenParameter: "max_completion_tokens" })),
    );
    expect(config.providers[0]?.outputTokenParameter).toBe("max_completion_tokens");

    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({ ...p, outputTokenParameter: "unbounded_tokens" })),
      ),
    ).toThrow(/outputTokenParameter must be one of/u);
  });

  it("enables only the declared LiteLLM counting protocol", () => {
    const config = parseGatewayConfig(
      rawWithProvider((provider) => ({ ...provider, tokenCounter: "litellm" })),
    );
    expect(config.providers[0]?.tokenCounter).toBe("litellm");
    expect(() =>
      parseGatewayConfig(rawWithProvider((provider) => ({ ...provider, tokenCounter: "azure" }))),
    ).toThrow(/tokenCounter must be one of/u);
  });

  it.each(["required-with-tools", "current-turn"] as const)(
    "qualifies the explicit %s reasoning protocol without alias inference",
    (reasoningHistory) => {
      const config = parseGatewayConfig(
        rawWithProvider((provider) => ({
          ...provider,
          reasoningHistory,
          reasoningHistoryField: "reasoning",
        })),
      );
      expect(config.providers[0]).toMatchObject({
        reasoningHistory,
        reasoningHistoryField: "reasoning",
      });
      const provider = config.providers[0];
      if (provider === undefined) throw new TypeError("Missing provider fixture");
      expect(toolCallingConfigurationFingerprint(provider)).not.toBe(
        toolCallingConfigurationFingerprint({ ...provider, reasoningHistory: undefined }),
      );
      expect(toolCallingConfigurationFingerprint(provider)).not.toBe(
        toolCallingConfigurationFingerprint({
          ...provider,
          reasoningHistoryField: "reasoning_content",
        }),
      );
    },
  );

  it.each(["reasoningHistory", "reasoningHistoryField"])(
    "rejects an unknown %s protocol value",
    (field) => {
      expect(() =>
        parseGatewayConfig(
          rawWithProvider((provider) => ({ ...provider, [field]: "guess-from-name" })),
        ),
      ).toThrow(/must be one of/u);
    },
  );

  it("rejects endpoint API version without the Azure deployment endpoint style", () => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({
          ...p,
          apiVersion: "2025-03-01-preview",
        })),
      ),
    ).toThrow(/apiVersion requires providers\[0\]\.endpointStyle/u);
  });

  it("rejects Azure deployment endpoint style without an API version", () => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({
          ...p,
          endpointStyle: "azure-openai-deployment",
        })),
      ),
    ).toThrow(/apiVersion is required/u);
  });

  it("rejects malformed provider API versions", () => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({
          ...p,
          endpointStyle: "azure-openai-deployment",
          apiVersion: "latest",
        })),
      ),
    ).toThrow(/apiVersion must be YYYY-MM-DD/u);
  });

  it("parses an optional Figma access token from local config", () => {
    const config = parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      figma: { accessToken: "  figd_config-token  " },
    });

    expect(config.figma?.accessToken).toBe("figd_config-token");
  });

  it("rejects malformed Figma config without echoing token-like values", () => {
    expect(() =>
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        figma: "figd_bad-token",
      }),
    ).toThrow(/figma must be an object/);
    try {
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        figma: { accessToken: 123 },
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("figma.accessToken");
      expect((error as Error).message).not.toContain("figd_bad-token");
    }
  });

  it("parses an optional server-owned PR-description branding logo URL (#3398)", () => {
    const immutable = `https://cdn.example.org/${"a".repeat(40)}/keiko-logo.svg`;
    const config = parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      branding: { logoUrl: `  ${immutable}  ` },
    });

    expect(config.branding?.logoUrl).toBe(immutable);
  });

  it("accepts a branding block with no logoUrl, present but empty", () => {
    const config = parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      branding: {},
    });

    expect(config.branding).toEqual({});
  });

  it("rejects a non-object branding block", () => {
    expect(() =>
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        branding: "https://cdn.example.org/logo.svg",
      }),
    ).toThrow(/branding must be an object/);
  });

  // PR #3678 (ADR-0144): the operator's policy for Keiko's own assessment in grounded answers.
  it("parses the grounded-answer policy and leaves it absent by default", () => {
    const raw = validRaw() as Record<string, unknown>;
    expect(parseGatewayConfig(raw).groundedAnswers).toBeUndefined();
    for (const ownAssessment of ["allowed", "disabled"] as const) {
      expect(
        parseGatewayConfig({ ...raw, groundedAnswers: { ownAssessment } }).groundedAnswers,
      ).toEqual({ ownAssessment });
    }
    expect(parseGatewayConfig({ ...raw, groundedAnswers: {} }).groundedAnswers).toEqual({});
  });

  it("fails the load on an invalid grounded-answer policy instead of allowing it", () => {
    const raw = validRaw() as Record<string, unknown>;
    for (const groundedAnswers of [
      "disabled",
      { ownAssessment: "sometimes" },
      { ownAssessment: true },
    ]) {
      expect(() => parseGatewayConfig({ ...raw, groundedAnswers })).toThrow(ConfigInvalidError);
    }
  });

  it("parses an optional self-hosted LiteLLM reranker block", () => {
    const config = parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      reranker: {
        modelId: "qwen3-reranker",
        baseUrl: "https://litellm.local/v1",
        apiKey: "rerank-secret",
        apiKeyHeaderName: "x-litellm-key",
        timeoutMs: 12_000,
      },
    });

    expect(config.reranker).toEqual({
      modelId: "qwen3-reranker",
      baseUrl: "https://litellm.local/v1",
      apiKey: "rerank-secret",
      apiKeyHeaderName: "x-litellm-key",
      timeoutMs: 12_000,
    });
  });

  // #4821: the ONE central embedding model is explicit and must name a configured provider. The
  // provider here declares no kind; only discovery can tell it, so the choice loads.
  it("parses the central embedding model and refuses a malformed or dangling one", () => {
    const raw = validRaw() as Record<string, unknown>;
    expect(parseGatewayConfig(raw).retrieval).toBeUndefined();
    expect(
      parseGatewayConfig({ ...raw, retrieval: { embeddingModelId: "example-chat-model" } })
        .retrieval,
    ).toEqual({ embeddingModelId: "example-chat-model" });
    for (const retrieval of ["example-chat-model", {}, { embeddingModelId: "" }]) {
      expect(() => parseGatewayConfig({ ...raw, retrieval })).toThrow(ConfigInvalidError);
    }
    expect(() =>
      parseGatewayConfig({ ...raw, retrieval: { embeddingModelId: "not-configured" } }),
    ).toThrow(/retrieval\.embeddingModelId must name a configured provider/u);
  });

  // FU-1218-58.1: a preference for a model that cannot embed was accepted and then ignored.
  it("refuses a central embedding model that is declared as another kind", () => {
    const withKind = (kind: string): unknown => ({
      ...(validRaw() as Record<string, unknown>),
      capabilities: [{ ...validCapability(), id: "example-chat-model", kind }],
      retrieval: { embeddingModelId: "example-chat-model" },
    });
    expect(parseGatewayConfig(withKind("embedding")).retrieval).toEqual({
      embeddingModelId: "example-chat-model",
    });
    expect(() => parseGatewayConfig(withKind("chat"))).toThrow(
      /retrieval\.embeddingModelId must name an embedding model/u,
    );
  });

  // #4821: the rerank dialect is a closed choice; absent stays the Cohere shape.
  it("parses the reranker api dialect and refuses any other value", () => {
    const reranker = {
      modelId: "qwen3-reranker",
      baseUrl: "https://tei.local",
      apiKey: "rerank-secret",
    };
    const parse = (extra: Record<string, unknown>): ReturnType<typeof parseGatewayConfig> =>
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        reranker: { ...reranker, ...extra },
      });
    expect(parse({ api: "tei" }).reranker?.api).toBe("tei");
    expect(parse({ api: "cohere" }).reranker?.api).toBe("cohere");
    expect(parse({}).reranker?.api).toBeUndefined();
    expect(() => parse({ api: "jina" })).toThrow(/reranker\.api/u);
  });

  it("keeps a reranker's gateway-connection mark and refuses any other value", () => {
    const reranker = {
      modelId: "qwen3-reranker",
      baseUrl: "https://litellm.local/v1",
      apiKey: "rerank-secret",
    };
    const marked = parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      reranker: { ...reranker, credentialOrigin: "gateway-connection" },
    });
    expect(marked.reranker?.credentialOrigin).toBe("gateway-connection");
    expect(() =>
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        reranker: { ...reranker, credentialOrigin: "own" },
      }),
    ).toThrow(/reranker\.credentialOrigin/u);
  });

  it("keeps a provider's gateway-connection mark, refuses any other value and loads unmarked configs", () => {
    const raw = validRaw() as { providers: Record<string, unknown>[] };
    const first = raw.providers[0] ?? {};
    const parse = (extra: Record<string, unknown>): ReturnType<typeof parseGatewayConfig> =>
      parseGatewayConfig({ ...raw, providers: [{ ...first, ...extra }] });
    expect(parse({ credentialOrigin: "gateway-connection" }).providers[0]?.credentialOrigin).toBe(
      "gateway-connection",
    );
    expect(parse({}).providers[0]).not.toHaveProperty("credentialOrigin");
    expect(() => parse({ credentialOrigin: "own" })).toThrow(/credentialOrigin/u);
  });

  it("lets explicit reranker env vars override the config block", () => {
    const config = parseGatewayConfig(
      {
        ...(validRaw() as Record<string, unknown>),
        reranker: {
          modelId: "config-reranker",
          baseUrl: "https://config-reranker.local/v1",
          apiKey: "config-secret",
          timeoutMs: 12_000,
        },
      },
      {
        KEIKO_RERANKER_MODEL_ID: "env-reranker",
        KEIKO_RERANKER_BASE_URL: "https://env-reranker.local/v1",
        KEIKO_RERANKER_API_KEY: "env-secret",
        KEIKO_RERANKER_API_KEY_HEADER_NAME: "x-api-key",
        KEIKO_RERANKER_TIMEOUT_MS: "9000",
      },
    );

    expect(config.reranker).toEqual({
      modelId: "env-reranker",
      baseUrl: "https://env-reranker.local/v1",
      apiKey: "env-secret",
      apiKeyHeaderName: "x-api-key",
      timeoutMs: 9_000,
    });
  });

  it("resolves reranker apiKeySecretRef through the injected secretResolver", () => {
    const config = parseGatewayConfig(
      {
        ...(validRaw() as Record<string, unknown>),
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://litellm.local/v1",
          apiKeySecretRef: "model-gateway:reranker",
          timeoutMs: 12_000,
        },
      },
      {},
      {
        secretResolver: (ref) =>
          ref === "model-gateway:reranker" ? "reranker-vault-secret" : undefined,
      },
    );

    expect(config.reranker?.apiKey).toBe("reranker-vault-secret");
  });

  it("keeps reranker credential precedence as env over vault over plaintext", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      reranker: {
        modelId: "qwen3-reranker",
        baseUrl: "https://litellm.local/v1",
        apiKey: "reranker-file-secret",
        apiKeySecretRef: "model-gateway:reranker",
        timeoutMs: 12_000,
      },
    };
    const options: ParseGatewayConfigOptions = {
      secretResolver: (ref) =>
        ref === "model-gateway:reranker" ? "reranker-vault-secret" : undefined,
    };

    expect(parseGatewayConfig(raw, {}, options).reranker?.apiKey).toBe("reranker-vault-secret");
    expect(
      parseGatewayConfig(raw, { KEIKO_RERANKER_API_KEY: "reranker-env-secret" }, options).reranker
        ?.apiKey,
    ).toBe("reranker-env-secret");
  });

  it("rejects unresolved reranker apiKeySecretRef without leaking the reference", () => {
    try {
      parseGatewayConfig(
        {
          ...(validRaw() as Record<string, unknown>),
          reranker: {
            modelId: "qwen3-reranker",
            baseUrl: "https://litellm.local/v1",
            apiKeySecretRef: "model-gateway:reranker",
          },
        },
        {},
        { secretResolver: () => undefined },
      );
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("reranker.apiKey must be set");
      expect((error as Error).message).not.toContain("model-gateway:reranker");
    }
  });

  it("rejects malformed reranker config without leaking the token-like value", () => {
    expect(() =>
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        reranker: "sk-reranker-token",
      }),
    ).toThrow(/reranker must be an object/u);

    try {
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        reranker: {
          modelId: "qwen3-reranker",
          baseUrl: "https://litellm.local/v1",
          apiKey: "sk-reranker-token",
          timeoutMs: 0,
        },
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("reranker.timeoutMs");
      expect((error as Error).message).not.toContain("sk-reranker-token");
    }
  });

  it("rejects a reranker block with no baseUrl in config or environment", () => {
    expect(() =>
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        reranker: {
          modelId: "qwen3-reranker",
          apiKey: "rerank-secret",
          timeoutMs: 12_000,
        },
      }),
    ).toThrow(/reranker\.baseUrl must be set via config or environment/u);
  });

  it("parses explicit enterprise egress settings and applies them to providers", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      egress: {
        httpProxy: "http://proxy.local:8080",
        httpsProxy: "https://secure-proxy.local:8443",
        noProxy: "localhost, 127.0.0.1",
        caBundlePath: "/etc/keiko/enterprise-ca.pem",
      },
    };
    const config = parseGatewayConfig(raw);
    expect(config.egress).toEqual({
      httpProxy: "http://proxy.local:8080/",
      httpsProxy: "https://secure-proxy.local:8443/",
      noProxy: ["localhost", "127.0.0.1"],
      caBundlePath: "/etc/keiko/enterprise-ca.pem",
    });
    expect(config.providers[0]?.egress).toEqual(config.egress);
  });

  it("parses enterprise egress settings from the environment", () => {
    const config = parseGatewayConfig(validRaw(), {
      KEIKO_HTTP_PROXY: "http://proxy.env.local:8080",
      KEIKO_HTTPS_PROXY: "http://secure-proxy.env.local:8443",
      KEIKO_NO_PROXY: "localhost,.corp.example",
      KEIKO_CA_BUNDLE_PATH: "/etc/keiko/env-ca.pem",
      KEIKO_ALLOW_PRIVATE_EGRESS: "true",
    });
    expect(config.egress).toEqual({
      httpProxy: "http://proxy.env.local:8080/",
      httpsProxy: "http://secure-proxy.env.local:8443/",
      noProxy: ["localhost", ".corp.example"],
      caBundlePath: "/etc/keiko/env-ca.pem",
      allowPrivateNetwork: true,
    });
    expect(config.providers[0]?.egress).toEqual(config.egress);
  });

  it("parses proxied-hostname policy acknowledgement from config only", () => {
    const config = parseGatewayConfig(
      {
        ...(validRaw() as Record<string, unknown>),
        egress: {
          httpProxy: "http://proxy.config.local:8080",
          acknowledgeProxiedHostnamePolicy: true,
        },
      },
      { KEIKO_ACKNOWLEDGE_PROXIED_HOSTNAME_POLICY: "false" },
    );

    expect(config.egress).toMatchObject({ acknowledgeProxiedHostnamePolicy: true });
  });

  it("does not accept an environment-only proxied-hostname policy acknowledgement", () => {
    const config = parseGatewayConfig(validRaw(), {
      KEIKO_ACKNOWLEDGE_PROXIED_HOSTNAME_POLICY: "true",
    });

    expect(config.egress?.acknowledgeProxiedHostnamePolicy).not.toBe(true);
  });

  it("preserves an explicit false proxied-hostname policy acknowledgement", () => {
    const config = parseGatewayConfig(
      {
        ...(validRaw() as Record<string, unknown>),
        egress: { acknowledgeProxiedHostnamePolicy: false },
      },
      { KEIKO_ACKNOWLEDGE_PROXIED_HOSTNAME_POLICY: "true" },
    );

    expect(config.egress?.acknowledgeProxiedHostnamePolicy).toBe(false);
  });

  it("rejects malformed proxied-hostname policy acknowledgement", () => {
    expect(() =>
      parseGatewayConfig({
        ...(validRaw() as Record<string, unknown>),
        egress: { acknowledgeProxiedHostnamePolicy: "not-a-boolean" },
      }),
    ).toThrow(/egress\.acknowledgeProxiedHostnamePolicy/u);
  });

  it("lets env vars override explicit enterprise egress settings per field", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      egress: {
        httpProxy: "http://proxy.config.local:8080",
        httpsProxy: "http://secure-proxy.config.local:8443",
        noProxy: "localhost,.config.example",
      },
    };
    const config = parseGatewayConfig(raw, {
      KEIKO_HTTP_PROXY: "http://proxy.env.local:8080",
      KEIKO_CA_BUNDLE_PATH: "/etc/keiko/env-ca.pem",
    });
    expect(config.egress).toEqual({
      httpProxy: "http://proxy.env.local:8080/",
      httpsProxy: "http://secure-proxy.config.local:8443/",
      noProxy: ["localhost", ".config.example"],
      caBundlePath: "/etc/keiko/env-ca.pem",
    });
    expect(config.providers[0]?.egress).toEqual(config.egress);
  });

  it("keeps valid config-file egress when a credentialed env override is ignored", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      egress: { httpsProxy: "http://secure-proxy.config.local:8443" },
    };
    const config = parseGatewayConfig(raw, {
      HTTPS_PROXY: "http://user:supersecret@proxy.env.local:8080",
      KEIKO_CA_BUNDLE_PATH: "/etc/keiko/env-ca.pem",
    });
    expect(config.egress).toEqual({
      httpsProxy: "http://secure-proxy.config.local:8443/",
      caBundlePath: "/etc/keiko/env-ca.pem",
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("HTTPS_PROXY");
    expect(warn.mock.calls[0]?.[0]).not.toContain("supersecret");
    expect(warn.mock.calls[0]?.[0]).not.toContain("user");
  });

  it("rejects credential-bearing proxy URLs without echoing the credentials", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      egress: { httpsProxy: "http://user:secret-pass@proxy.local:8080" },
    };
    try {
      parseGatewayConfig(raw);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("must not embed credentials");
      expect((error as Error).message).not.toContain("secret-pass");
    }
  });

  it("accepts a safe custom API key header name", () => {
    const raw = rawWithProvider((p) => ({ ...p, apiKeyHeaderName: "X-Litellm-Key" }));
    const config = parseGatewayConfig(raw);
    expect(config.providers[0]?.apiKeyHeaderName).toBe("x-litellm-key");
  });

  it("rejects unsupported API key header names", () => {
    const raw = rawWithProvider((p) => ({ ...p, apiKeyHeaderName: "Content-Type" }));
    expect(() => parseGatewayConfig(raw)).toThrow(/must be one of/);
  });

  it("rejects proxy routing headers as API key header names", () => {
    const raw = rawWithProvider((p) => ({ ...p, apiKeyHeaderName: "X-Forwarded-Host" }));
    expect(() => parseGatewayConfig(raw)).toThrow(/must be one of/);
  });

  it("rejects malformed API key header names", () => {
    const raw = rawWithProvider((p) => ({ ...p, apiKeyHeaderName: "X Bad" }));
    expect(() => parseGatewayConfig(raw)).toThrow(/valid HTTP header/);
  });

  it("throws ConfigInvalidError when providers is missing", () => {
    expect(() => parseGatewayConfig({ circuitBreaker: {} })).toThrow(ConfigInvalidError);
  });

  it("throws ConfigInvalidError with a descriptive message when apiKey is missing", () => {
    const raw = rawWithProvider(({ apiKey: _drop, ...rest }) => rest);
    expect(() => parseGatewayConfig(raw)).toThrow(/providers\[0\]\.apiKey/);
  });

  it("never echoes the apiKey value in the error message", () => {
    const raw = rawWithProvider((p) => ({ ...p, timeoutMs: -1 }));
    try {
      parseGatewayConfig(raw);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).not.toContain("example-test-token-1234567890");
    }
  });

  it("rejects a non-positive timeoutMs", () => {
    const raw = rawWithProvider((p) => ({ ...p, timeoutMs: -1 }));
    expect(() => parseGatewayConfig(raw)).toThrow(/timeoutMs/);
  });

  // A timer armed with more than 2^31 - 1 ms fires at once, so a larger timeoutMs would abort every
  // call the moment it starts (PR #3452 review).
  it("rejects a timeoutMs beyond what a timer can hold, and accepts the largest one", () => {
    const tooLong = rawWithProvider((p) => ({ ...p, timeoutMs: 2 ** 31 }));
    expect(() => parseGatewayConfig(tooLong)).toThrow(/timeoutMs/);
    const longest = rawWithProvider((p) => ({ ...p, timeoutMs: 2 ** 31 - 1 }));
    expect(parseGatewayConfig(longest).providers[0]?.timeoutMs).toBe(2 ** 31 - 1);
  });

  // The reranker's environment override arms the same timer: a KEIKO_RERANKER_TIMEOUT_MS past
  // 2^31 - 1 ms would abort every rerank call the moment it starts (PR #3452 review, F77).
  it("rejects a KEIKO_RERANKER_TIMEOUT_MS beyond what a timer can hold, and accepts the largest one", () => {
    const withRerankerTimeout = (timeoutMs: string): ReturnType<typeof parseGatewayConfig> =>
      parseGatewayConfig(
        {
          ...(validRaw() as Record<string, unknown>),
          reranker: {
            modelId: "config-reranker",
            baseUrl: "https://config-reranker.local/v1",
            apiKey: "config-secret",
          },
        },
        { KEIKO_RERANKER_TIMEOUT_MS: timeoutMs },
      );
    expect(() => withRerankerTimeout(String(2 ** 31))).toThrow(/KEIKO_RERANKER_TIMEOUT_MS/);
    expect(withRerankerTimeout(String(2 ** 31 - 1)).reranker?.timeoutMs).toBe(2 ** 31 - 1);
  });

  // An integer past 2^53 is not one JavaScript can count with; the retry loop and the budget derived
  // from maxRetries must never be handed one (PR #3452 review).
  it("rejects a maxRetries that is not a safe integer", () => {
    const raw = rawWithProvider((p) => ({ ...p, maxRetries: 2 ** 53 }));
    expect(() => parseGatewayConfig(raw)).toThrow(/maxRetries/);
  });

  it("accepts a provider modelId that is not in the capability registry", () => {
    const raw = rawWithProvider((p) => ({ ...p, modelId: "not-in-registry" }));
    const config = parseGatewayConfig(raw);
    expect(config.providers[0]?.modelId).toBe("not-in-registry");
  });

  it("accepts an unregistered provider when capability metadata is declared", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-private-chat",
      capability: {
        kind: "chat",
        contextWindow: 64_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        costClass: "medium",
        latencyClass: "fast",
        throughputHint: "local endpoint",
        preferredUseCases: ["Local coding workflow"],
        knownLimitations: ["Validate against the target endpoint"],
      },
    }));
    const config = parseGatewayConfig(raw);
    expect(config.providers[0]?.modelId).toBe("example-private-chat");
    expect(config.capabilities?.[0]).toMatchObject({
      id: "example-private-chat",
      kind: "chat",
      toolCalling: false,
      structuredOutput: true,
    });
  });

  it("admits tool calling only with a current configuration-bound live proof", () => {
    const raw = rawToolCallingProof();
    const first = parseGatewayConfig(raw);
    const provider = first.providers[0];
    if (provider === undefined) throw new Error("expected provider");
    const rawProvider = raw.providers[0];
    const provenProvider = {
      ...rawProvider,
      capability: {
        ...rawProvider.capability,
        toolCallingVerification: {
          status: "verified",
          checkedAt: new Date().toISOString(),
          probe: "gateway-tool-calling-v1",
          configurationFingerprint: toolCallingConfigurationFingerprint(provider),
        },
      },
    };
    const provenRaw = {
      ...raw,
      providers: [provenProvider],
    };
    expect(parseGatewayConfig(provenRaw).capabilities?.[0]?.toolCalling).toBe(true);
    const movedRaw = {
      ...provenRaw,
      providers: [{ ...provenProvider, baseUrl: "https://moved.example/v1" }],
    };
    expect(parseGatewayConfig(movedRaw).capabilities?.[0]?.toolCalling).toBe(false);
    const staleRaw = {
      ...provenRaw,
      providers: [
        {
          ...provenProvider,
          capability: {
            ...provenProvider.capability,
            toolCallingVerification: {
              status: "verified",
              checkedAt: new Date(
                Date.now() - TOOL_CALLING_VERIFICATION_MAX_AGE_MS - 1,
              ).toISOString(),
              probe: "gateway-tool-calling-v1",
              configurationFingerprint: toolCallingConfigurationFingerprint(provider),
            },
          },
        },
      ],
    };
    expect(parseGatewayConfig(staleRaw).capabilities?.[0]?.toolCalling).toBe(false);
  });

  // 1.1.8 lab: a restart the day after setup loads the proof above as stale. The Coding Workbench
  // must read the demoted model as a proof to renew, never as a model without tool calling, or its
  // profile read never probes and the Workbench stays blocked until a manual check.
  it("leaves a lapsed or moved proof renewable by the Coding Workbench", () => {
    // One instant for the proof, the loader and the resolver, so the 1 ms boundary holds exactly.
    vi.useFakeTimers({ now: Date.parse("2026-09-26T08:00:00.000Z") });
    const raw = rawToolCallingProof();
    const provider = parseGatewayConfig(raw).providers[0];
    if (provider === undefined) throw new Error("expected provider");
    const rawProvider = raw.providers[0];
    const provenAt = (checkedAtMs: number, baseUrl = rawProvider.baseUrl): unknown => ({
      ...raw,
      providers: [
        {
          ...rawProvider,
          baseUrl,
          capability: {
            ...rawProvider.capability,
            toolCallingVerification: {
              status: "verified",
              checkedAt: new Date(checkedAtMs).toISOString(),
              probe: "gateway-tool-calling-v1",
              configurationFingerprint: toolCallingConfigurationFingerprint(provider),
            },
          },
        },
      ],
    });
    const lapsed = [
      provenAt(Date.now() - TOOL_CALLING_VERIFICATION_MAX_AGE_MS - 1),
      provenAt(Date.now(), "https://moved.example/v1"),
    ];

    for (const config of lapsed.map((value) => parseGatewayConfig(value))) {
      expect(config.capabilities?.[0]?.toolCalling).toBe(false);
      expect(resolveCodingSafeSidecarGatewayProfile(config)).toEqual({
        status: "unavailable",
        reason: "tool-calling-unverified",
      });
    }
    expect(
      resolveCodingSafeSidecarGatewayProfile(parseGatewayConfig(provenAt(Date.now()))),
    ).toMatchObject({ status: "available", modelAlias: provider.modelId });
  });

  // #3905: an alias the gateway re-points to another deployment keeps its name, endpoint and
  // protocol, so none of the four values the fingerprint used to cover moved. The proof of the
  // previous deployment must not survive for the rest of its 24 hours on the new one.
  describe("deployment identity binding of the tool-calling proof", () => {
    const OBSERVED_DEPLOYMENT = "a".repeat(64);
    const REPOINTED_DEPLOYMENT = "b".repeat(64);

    function provenFor(
      deploymentIdentitySha256: string | undefined,
      currentIdentity: string | undefined,
    ): ModelCapability | undefined {
      const raw = rawToolCallingProof();
      const rawProvider = raw.providers[0];
      const proofProvider = parseGatewayConfig({
        ...raw,
        providers: [
          {
            ...rawProvider,
            ...(deploymentIdentitySha256 === undefined ? {} : { deploymentIdentitySha256 }),
          },
        ],
      }).providers[0];
      if (proofProvider === undefined) throw new Error("expected provider");
      const reloaded = parseGatewayConfig({
        ...raw,
        providers: [
          {
            ...rawProvider,
            ...(currentIdentity === undefined ? {} : { deploymentIdentitySha256: currentIdentity }),
            capability: {
              ...rawProvider.capability,
              toolCallingVerification: {
                status: "verified",
                checkedAt: new Date().toISOString(),
                probe: "gateway-tool-calling-v1",
                configurationFingerprint: toolCallingConfigurationFingerprint(proofProvider),
              },
            },
          },
        ],
      });
      return reloaded.capabilities?.[0];
    }

    it("keeps the proof while the observed deployment is unchanged", () => {
      expect(provenFor(OBSERVED_DEPLOYMENT, OBSERVED_DEPLOYMENT)?.toolCalling).toBe(true);
    });

    it("withdraws the proof when the same alias is re-pointed to another deployment", () => {
      const capability = provenFor(OBSERVED_DEPLOYMENT, REPOINTED_DEPLOYMENT);
      expect(capability?.toolCalling).toBe(false);
      // The record stays: the Workbench reads a demoted proof as one to renew, not as refuted.
      expect(capability?.toolCallingVerification?.status).toBe("verified");
    });

    it("withdraws a proof issued before any deployment was observed once one is observed", () => {
      expect(provenFor(undefined, OBSERVED_DEPLOYMENT)?.toolCalling).toBe(false);
    });

    it("keeps a proof for a provider that has never observed a deployment", () => {
      expect(provenFor(undefined, undefined)?.toolCalling).toBe(true);
    });

    it("leaves the fingerprint of a provider without an observed deployment unchanged", () => {
      const raw = rawToolCallingProof();
      const [first, second] = [
        parseGatewayConfig(raw).providers[0],
        parseGatewayConfig({
          ...raw,
          providers: [{ ...raw.providers[0], deploymentIdentitySha256: OBSERVED_DEPLOYMENT }],
        }).providers[0],
      ];
      if (first === undefined || second === undefined) throw new Error("expected providers");
      expect(toolCallingConfigurationFingerprint(first)).not.toBe(
        toolCallingConfigurationFingerprint(second),
      );
      expect(toolCallingConfigurationFingerprint(first)).toBe(
        toolCallingConfigurationFingerprint({ ...first, deploymentIdentitySha256: undefined }),
      );
    });

    it.each(["short", "A".repeat(64), "g".repeat(64), 7, {}])(
      "refuses a malformed deployment identity %j",
      (deploymentIdentitySha256) => {
        const raw = rawToolCallingProof();
        expect(() =>
          parseGatewayConfig({
            ...raw,
            providers: [{ ...raw.providers[0], deploymentIdentitySha256 }],
          }),
        ).toThrow(ConfigInvalidError);
      },
    );
  });

  it("round-trips calibrated token accounting through the inline provider capability path", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "calibrated-private-chat",
      capability: {
        kind: "chat",
        contextWindow: 64_000,
        maxOutputTokens: 4_096,
        tokenAccounting: {
          source: "calibrated",
          counterId: "provider-calibrated-fixture-v1",
          scaleMilli: 875,
          offsetTokens: 3,
        },
      },
    }));
    const config = parseGatewayConfig(raw);
    expect(config.capabilities?.[0]?.tokenAccounting).toEqual({
      source: "calibrated",
      counterId: "provider-calibrated-fixture-v1",
      scaleMilli: 875,
      offsetTokens: 3,
    });
  });

  it("rejects malformed inline token accounting metadata", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "bad-calibrated-chat",
      capability: {
        kind: "chat",
        contextWindow: 64_000,
        tokenAccounting: {
          source: "calibrated",
          counterId: "provider-calibrated-fixture-v1",
          scaleMilli: 0,
        },
      },
    }));
    expect(() => parseGatewayConfig(raw)).toThrow(/tokenAccounting\.scaleMilli/u);
  });

  it("rejects whitespace-only inline token accounting counter ids", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "bad-calibrated-chat",
      capability: {
        kind: "chat",
        contextWindow: 64_000,
        tokenAccounting: {
          source: "calibrated",
          counterId: "   ",
          scaleMilli: 1_000,
        },
      },
    }));
    expect(() => parseGatewayConfig(raw)).toThrow(/tokenAccounting\.counterId/u);
  });

  it("rejects unknown nested token accounting fields", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "bad-calibrated-chat",
      capability: {
        kind: "chat",
        contextWindow: 64_000,
        tokenAccounting: {
          source: "calibrated",
          counterId: "provider-calibrated-fixture-v1",
          scaleMilli: 1_000,
          vocabularyPath: "/tmp/provider-tokenizer.json",
        },
      },
    }));
    expect(() => parseGatewayConfig(raw)).toThrow(/tokenAccounting\.vocabularyPath/u);
  });

  // Issue #810 (Epic #761 silent-drop gotcha): supportsImageInput must round-trip through
  // parseGatewayConfig via the inline provider-capability path. Validated against the real
  // deployment id llama-4-maverick-vision so a vision provider becomes capability-routable.
  it("round-trips supportsImageInput: true through the inline provider capability path", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "llama-4-maverick-vision",
      capability: {
        kind: "chat",
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsImageInput: true,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "vision endpoint",
        preferredUseCases: ["Vision"],
        knownLimitations: ["Validate against the target endpoint"],
      },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "llama-4-maverick-vision");
    expect(cap?.supportsImageInput).toBe(true);
  });

  // Mutation guard: the inline path defaults supportsImageInput to false when omitted, so a
  // text provider is never mistaken for a vision provider.
  it("defaults supportsImageInput to false when the inline capability omits it", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-text-chat",
      capability: { kind: "chat", contextWindow: 8_192 },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "example-text-chat");
    expect(cap?.supportsImageInput).toBe(false);
  });

  // Issue #810: the strict top-level `capabilities` array (parseModelCapability) must also
  // round-trip supportsImageInput: true — this is the wire-facing surface, not just inline.
  it("round-trips supportsImageInput: true through the strict top-level capabilities array", () => {
    const raw = {
      providers: [{ ...validProvider(), modelId: "llama-4-maverick-vision" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
      capabilities: [
        {
          id: "llama-4-maverick-vision",
          kind: "chat",
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          toolCalling: true,
          structuredOutput: true,
          streaming: true,
          supportsImageInput: true,
          supportsDocumentInput: false,
          workflowEligible: true,
          costClass: "medium",
          latencyClass: "standard",
          throughputHint: "vision endpoint",
          preferredUseCases: ["Vision"],
          knownLimitations: ["Validate against the target endpoint"],
        },
      ],
    };
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "llama-4-maverick-vision");
    expect(cap?.supportsImageInput).toBe(true);
  });

  // Issue #763 (Epic #761 determinism-first contract): the determinism capability flags
  // supportsSeeding / supportsResponseFormat are the AC2 reproducibility gate — generationPort
  // only sends a seed / json_schema responseFormat when the chosen model advertises them
  // (capability.supportsSeeding === true / capability.supportsResponseFormat === true). They must
  // round-trip through the inline provider-capability path so a deployment can declare a
  // seed-capable model and have it actually apply the seed.
  it("round-trips supportsSeeding/supportsResponseFormat: true through the inline provider capability path", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "deterministic-chat",
      capability: {
        kind: "chat",
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsSeeding: true,
        supportsResponseFormat: true,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "deterministic endpoint",
        preferredUseCases: ["Reproducible generation"],
        knownLimitations: ["Validate against the target endpoint"],
      },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "deterministic-chat");
    expect(cap?.supportsSeeding).toBe(true);
    expect(cap?.supportsResponseFormat).toBe(true);
  });

  // Mutation guard: the inline path defaults both determinism flags to false when omitted, so a
  // model is never mistakenly treated as seed-capable (which would persist a misleading seedUsed).
  it("defaults supportsSeeding/supportsResponseFormat to false when the inline capability omits them", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "nondeterministic-chat",
      capability: { kind: "chat", contextWindow: 8_192 },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "nondeterministic-chat");
    expect(cap?.supportsSeeding).toBe(false);
    expect(cap?.supportsResponseFormat).toBe(false);
  });

  // Issue #763: the strict top-level `capabilities` array (parseModelCapability →
  // optionalDeterminismFlags) is the wire-facing, authoritative override surface. A parser
  // regression there could silently disable the AC2 seeding gate for every declared model without
  // any other test catching it, so pin the true round-trip explicitly.
  it("round-trips supportsSeeding/supportsResponseFormat: true through the strict top-level capabilities array", () => {
    const raw = {
      providers: [{ ...validProvider(), modelId: "deterministic-chat" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
      capabilities: [
        {
          id: "deterministic-chat",
          kind: "chat",
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          toolCalling: true,
          structuredOutput: true,
          streaming: true,
          supportsImageInput: false,
          supportsDocumentInput: false,
          supportsSeeding: true,
          supportsResponseFormat: true,
          workflowEligible: true,
          costClass: "medium",
          latencyClass: "standard",
          throughputHint: "deterministic endpoint",
          preferredUseCases: ["Reproducible generation"],
          knownLimitations: ["Validate against the target endpoint"],
        },
      ],
    };
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "deterministic-chat");
    expect(cap?.supportsSeeding).toBe(true);
    expect(cap?.supportsResponseFormat).toBe(true);
  });

  // 0.3.12 conversation-default rank: the discovery-declared chat mode persists on the stored
  // capability (setup writes it after /model/info), so the parser must round-trip it through
  // BOTH capability paths — a dropped flag silently demotes every declared chat model to the
  // same tier as a mode-less OCR entry and the default-model preference stops working after
  // the next config reload.
  it("round-trips chatModeDeclared through the strict top-level capabilities array", () => {
    const raw = {
      providers: [{ ...validProvider(), modelId: "declared-chat" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
      capabilities: [
        {
          id: "declared-chat",
          kind: "chat",
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          chatModeDeclared: true,
          workflowEligible: false,
          costClass: "medium",
          latencyClass: "standard",
          throughputHint: "declared endpoint",
          preferredUseCases: ["Conversation"],
          knownLimitations: [],
        },
      ],
    };
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "declared-chat");
    expect(cap?.chatModeDeclared).toBe(true);
  });

  it("round-trips chatModeDeclared through the inline provider capability path and preserves absence", () => {
    const declared = parseGatewayConfig(
      rawWithProvider((p) => ({
        ...p,
        modelId: "declared-chat",
        capability: { kind: "chat", contextWindow: 8_192, chatModeDeclared: true },
      })),
    );
    expect(declared.capabilities?.find((c) => c.id === "declared-chat")?.chatModeDeclared).toBe(
      true,
    );
    const silent = parseGatewayConfig(
      rawWithProvider((p) => ({
        ...p,
        modelId: "modeless-chat",
        capability: { kind: "chat", contextWindow: 8_192 },
      })),
    );
    // Absence is NO signal and must stay absent — a coerced false would be indistinguishable
    // from an affirmative "declared non-chat" record. Pin the capability first: with a bare
    // `?? {}` fallback a parser regression that drops the inline capability entirely would
    // still satisfy the absence check.
    const modeless = silent.capabilities?.find((c) => c.id === "modeless-chat");
    expect(modeless).toBeDefined();
    expect(modeless !== undefined && "chatModeDeclared" in modeless).toBe(false);
  });

  // Mutation guard: the strict top-level path preserves absence (optionalDeterminismFlags only
  // materialises a flag when declared), so an omitted determinism flag must read back as undefined,
  // not a coerced false — the gate treats both as "not seed-capable" but the wire shape must not drift.
  it("leaves supportsSeeding/supportsResponseFormat undefined when the strict top-level capability omits them", () => {
    const raw = {
      providers: [{ ...validProvider(), modelId: "plain-chat" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
      capabilities: [
        {
          id: "plain-chat",
          kind: "chat",
          contextWindow: 8_192,
          maxOutputTokens: 2_048,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          workflowEligible: true,
          costClass: "low",
          latencyClass: "fast",
          throughputHint: "plain endpoint",
          preferredUseCases: ["Chat"],
          knownLimitations: ["Validate against the target endpoint"],
        },
      ],
    };
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "plain-chat");
    expect(cap?.supportsSeeding).toBeUndefined();
    expect(cap?.supportsResponseFormat).toBeUndefined();
  });

  // Issue #1210: supportsInfilling / infillingAlignment gate Keiko editor inline completion. They
  // must round-trip through the inline provider-capability path so a deployment can declare an
  // aligned FIM model and have the completion-model selection actually elect it.
  it("round-trips supportsInfilling/infillingAlignment through the inline provider capability path", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "fim-chat",
      capability: {
        kind: "chat",
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        supportsInfilling: true,
        infillingAlignment: "instruct",
        costClass: "low",
        latencyClass: "fast",
        throughputHint: "fim endpoint",
        preferredUseCases: ["Inline completion"],
        knownLimitations: ["Validate against the target endpoint"],
      },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "fim-chat");
    expect(cap?.supportsInfilling).toBe(true);
    expect(cap?.infillingAlignment).toBe("instruct");
  });

  // Mutation guard: the inline path defaults supportsInfilling to false when omitted, so a model is
  // never mistakenly treated as suffix-aware (which would mis-route inline completion to a model).
  it("defaults supportsInfilling to false and omits infillingAlignment when the inline capability omits them", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "plain-inline-chat",
      capability: { kind: "chat", contextWindow: 8_192 },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "plain-inline-chat");
    expect(cap?.supportsInfilling).toBe(false);
    expect(cap?.infillingAlignment).toBeUndefined();
  });

  it("round-trips supportsInfilling/infillingAlignment through the strict top-level capabilities array", () => {
    const raw = {
      providers: [{ ...validProvider(), modelId: "fim-chat" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
      capabilities: [
        {
          id: "fim-chat",
          kind: "chat",
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          toolCalling: true,
          structuredOutput: true,
          streaming: true,
          supportsImageInput: false,
          supportsDocumentInput: false,
          supportsInfilling: true,
          infillingAlignment: "edit-tuned",
          workflowEligible: true,
          costClass: "low",
          latencyClass: "fast",
          throughputHint: "fim endpoint",
          preferredUseCases: ["Inline completion"],
          knownLimitations: ["Validate against the target endpoint"],
        },
      ],
    };
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "fim-chat");
    expect(cap?.supportsInfilling).toBe(true);
    expect(cap?.infillingAlignment).toBe("edit-tuned");
  });

  it("leaves supportsInfilling/infillingAlignment undefined when the strict top-level capability omits them", () => {
    const raw = {
      providers: [{ ...validProvider(), modelId: "plain-chat" }],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
      capabilities: [
        {
          id: "plain-chat",
          kind: "chat",
          contextWindow: 8_192,
          maxOutputTokens: 2_048,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          workflowEligible: true,
          costClass: "low",
          latencyClass: "fast",
          throughputHint: "plain endpoint",
          preferredUseCases: ["Chat"],
          knownLimitations: ["Validate against the target endpoint"],
        },
      ],
    };
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "plain-chat");
    expect(cap?.supportsInfilling).toBeUndefined();
    expect(cap?.infillingAlignment).toBeUndefined();
  });

  it("rejects custom capability metadata whose id differs from the provider modelId", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-private-chat",
      capability: { id: "other-model", kind: "chat" },
    }));
    expect(() => parseGatewayConfig(raw)).toThrow(/capability\.id/);
  });

  // Test B — parseProviderCapability non-chat workflow rejection via inline path (Issue #143 verifier LOW)
  // Exercises config.ts:323 — the kind !== "chat" && workflowEligible guard inside the
  // per-provider inline capability parser. This path is distinct from the top-level
  // parseModelCapability surface tested in the parseModelCapability describe block.
  it("rejects an inline provider capability with kind: 'embedding' and workflowEligible: true", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      capability: {
        kind: "embedding",
        workflowEligible: true,
      },
    }));
    try {
      parseGatewayConfig(raw);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      const message = (error as ConfigInvalidError).message;
      expect(message).toContain("providers[0].capability.workflowEligible");
      expect(message).toMatch(
        /providers\[0\]\.capability\.workflowEligible must be false when providers\[0\]\.capability\.kind is not "chat"/u,
      );
    }
  });

  // Regression pin (audit KEIKO-0520): the inline provider capability path used to default a
  // missing contextWindow to 0 silently (optionalNonNegativeInt). A chat capability without a
  // real contextWindow is a degraded sentinel. PR-review follow-up (Codex thread 3770357725):
  // the strict parser now REJECTS these misconfigurations so a fresh setup save (which should
  // never emit 0) cannot silently produce a chat capability with invented 4096. Legacy
  // migration for pre-KEIKO-0520 files runs separately in loadConfigFromFile via
  // migrateLegacyChatContextWindows — the migration+parse pin below confirms that path.
  it("rejects an inline provider capability with kind: 'chat' and missing contextWindow", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-missing-context-chat",
      capability: {
        kind: "chat",
      },
    }));
    expect(() => parseGatewayConfig(raw)).toThrow(/contextWindow/);
  });

  it("rejects an inline provider capability with kind: 'chat' and contextWindow: 0", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-zero-context-chat",
      capability: {
        kind: "chat",
        contextWindow: 0,
      },
    }));
    expect(() => parseGatewayConfig(raw)).toThrow(/contextWindow/);
  });

  it("migrates a legacy persisted inline chat contextWindow:0 when routed through the file-load walker", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-legacy-file-load-chat",
      capability: {
        kind: "chat",
        contextWindow: 0,
      },
    }));
    const config = parseGatewayConfig(migrateLegacyChatContextWindows(raw));
    const cap = config.capabilities?.find((c) => c.id === "example-legacy-file-load-chat");
    expect(cap?.kind).toBe("chat");
    expect(cap?.contextWindow).toBe(4096);
  });

  it("accepts an inline provider capability with kind: 'voice' and contextWindow: 0", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-voice-model",
      capability: {
        kind: "voice",
        contextWindow: 0,
        supportsSpeechInput: true,
        supportsSpeechOutput: true,
        voiceProviderLocality: "azure-foundry",
      },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "example-voice-model");
    expect(cap?.kind).toBe("voice");
    expect(cap?.contextWindow).toBe(0);
  });

  it("rejects an empty providers array", () => {
    expect(() => parseGatewayConfig({ providers: [], circuitBreaker: {} })).toThrow(
      ConfigInvalidError,
    );
  });

  it("file apiKey takes precedence over KEIKO_DEFAULT_API_KEY", () => {
    const config = parseGatewayConfig(validRaw(), {
      KEIKO_DEFAULT_API_KEY: "example-env-token-1234567890abcd",
    });
    expect(config.providers[0]?.apiKey).toBe("example-test-token-1234567890");
  });

  it("env per-model base url overrides file base url", () => {
    const config = parseGatewayConfig(validRaw(), {
      KEIKO_MODEL_EXAMPLE_CHAT_MODEL_BASE_URL: "https://override.example/v1",
    });
    expect(config.providers[0]?.baseUrl).toBe("https://override.example/v1");
  });

  it("env per-model api key overrides file api key", () => {
    const config = parseGatewayConfig(validRaw(), {
      KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY: "example-per-model-token-1234567890",
    });
    expect(config.providers[0]?.apiKey).toBe("example-per-model-token-1234567890");
  });

  it("env default API key header applies when config omits it", () => {
    const config = parseGatewayConfig(validRaw(), {
      KEIKO_DEFAULT_API_KEY_HEADER_NAME: "X-Api-Key",
    });
    expect(config.providers[0]?.apiKeyHeaderName).toBe("x-api-key");
  });

  it("env per-model API key header overrides file and default headers", () => {
    const raw = rawWithProvider((p) => ({ ...p, apiKeyHeaderName: "api-key" }));
    const config = parseGatewayConfig(raw, {
      KEIKO_DEFAULT_API_KEY_HEADER_NAME: "X-Api-Key",
      KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY_HEADER_NAME: "X-Litellm-Key",
    });
    expect(config.providers[0]?.apiKeyHeaderName).toBe("x-litellm-key");
  });

  it("global default fills in a provider with no key from file or per-model env", () => {
    const raw = rawWithProvider(({ apiKey: _drop, ...rest }) => rest);
    const config = parseGatewayConfig(raw, {
      KEIKO_DEFAULT_API_KEY: "example-env-token-1234567890abcd",
      KEIKO_DEFAULT_BASE_URL: "https://default.example/v1",
    });
    expect(config.providers[0]?.apiKey).toBe("example-env-token-1234567890abcd");
  });

  describe("baseUrl validation", () => {
    it("rejects a file: scheme baseUrl", () => {
      const raw = rawWithProvider((p) => ({ ...p, baseUrl: "file:///etc/passwd" }));
      expect(() => parseGatewayConfig(raw)).toThrow(ConfigInvalidError);
    });

    it("rejects a non-URL string as baseUrl", () => {
      const raw = rawWithProvider((p) => ({ ...p, baseUrl: "not a url" }));
      expect(() => parseGatewayConfig(raw)).toThrow(ConfigInvalidError);
    });

    it("rejects a baseUrl with embedded credentials and does not echo the password", () => {
      const raw = rawWithProvider((p) => ({
        ...p,
        baseUrl: "https://user:pass@host.example/v1",
      }));
      try {
        parseGatewayConfig(raw);
        expect.unreachable("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigInvalidError);
        expect((error as Error).message).not.toContain("pass");
      }
    });

    it("rejects a baseUrl with a query string or fragment", () => {
      const withQuery = rawWithProvider((p) => ({
        ...p,
        baseUrl: "https://host.example/v1?api-version=latest",
      }));
      const withFragment = rawWithProvider((p) => ({
        ...p,
        baseUrl: "https://host.example/v1#fragment",
      }));
      expect(() => parseGatewayConfig(withQuery)).toThrow(/query string or fragment/);
      expect(() => parseGatewayConfig(withFragment)).toThrow(/query string or fragment/);
    });

    it("rejects a plaintext non-loopback baseUrl", () => {
      const raw = rawWithProvider((p) => ({ ...p, baseUrl: "http://10.0.0.5:8000/v1" }));
      expect(() => parseGatewayConfig(raw)).toThrow(/https/);
    });

    it.each([
      {
        title: "accepts a plaintext loopback baseUrl for local development",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      {
        title: "accepts a plaintext IPv6 loopback baseUrl for local development",
        baseUrl: "http://[::1]:8000/v1",
      },
      {
        title: "accepts a standard https baseUrl",
        baseUrl: "https://api.example.com/v1",
      },
      {
        title: "accepts an https public DNS name without DNS resolution at parse time",
        baseUrl: "https://127.evil.com/v1",
      },
    ])("$title", ({ baseUrl }) => {
      const raw = rawWithProvider((p) => ({ ...p, baseUrl }));
      expect(() => parseGatewayConfig(raw)).not.toThrow();
    });

    it("rejects a plaintext baseUrl whose host only starts with 127. (not real loopback)", () => {
      for (const host of ["127.evil.com", "127.0.0.1.evil.com"]) {
        const raw = rawWithProvider((p) => ({ ...p, baseUrl: `http://${host}/v1` }));
        expect(() => parseGatewayConfig(raw)).toThrow(/https/);
      }
    });

    it("rejects metadata, link-local, and private literal baseUrls by default", () => {
      for (const baseUrl of [
        "https://169.254.169.254/v1",
        "https://169.254.1.2/v1",
        "https://10.0.0.5/v1",
        "https://172.20.0.5/v1",
        "https://192.168.1.10/v1",
        "https://[fe80::1]/v1",
        "https://[fd00::1]/v1",
      ]) {
        const raw = rawWithProvider((p) => ({ ...p, baseUrl }));
        expect(() => parseGatewayConfig(raw), baseUrl).toThrow(/allowPrivateNetwork=true/u);
      }
    });

    it("allows private literal baseUrls only when the central egress policy opts in", () => {
      const raw = {
        ...(validRaw() as Record<string, unknown>),
        egress: { allowPrivateNetwork: true },
        providers: [
          {
            ...validProvider(),
            baseUrl: "https://10.0.0.5/v1",
          },
        ],
      };
      expect(parseGatewayConfig(raw).providers[0]?.baseUrl).toBe("https://10.0.0.5/v1");
    });
  });

  // Regression pin (audit KEIKO-0167): a provider may declare its own circuitBreaker override so
  // a mixed deployment (LiteLLM proxy + direct Azure) can give the flakier provider a more
  // forgiving threshold/cooldown while the stricter provider keeps the shared top-level default.
  // Parsed present-only: an override on providers[0] leaves providers[1].circuitBreaker undefined,
  // and the top-level GatewayConfig.circuitBreaker continues to apply to every provider without
  // one. The parser reuses parseCircuitBreaker so per-provider validation stays consistent with
  // the top-level surface.
  describe("operator-named provider timeout (#4351)", () => {
    it("marks a timeout the configuration names, and none the configuration omits", () => {
      const named = parseGatewayConfig(
        rawWithProvider((provider) => ({ ...provider, timeoutMs: 45_000 })),
      );
      expect(named.providers[0]?.timeoutConfigured).toBe(true);
      const { timeoutMs: _omitted, ...withoutTimeout } = validProvider();
      const defaulted = parseGatewayConfig(rawWithProvider(() => withoutTimeout));
      expect(defaulted.providers[0]?.timeoutMs).toBe(120_000);
      expect(defaulted.providers[0]?.timeoutConfigured).toBeUndefined();
    });

    // Installations written before the marker existed: a value equal to a default Keiko itself stored
    // (Setup's 30 s, the resolver's 120 s) is a default; any other unmarked value was a person's.
    it.each([
      [30_000, undefined, undefined],
      [120_000, undefined, undefined],
      [45_000, undefined, true],
      [30_000, true, true],
      [120_000, true, true],
    ] as const)(
      "reads a stored timeout of %i with marker %s as named=%s",
      (timeoutMs, timeoutNamed, expected) => {
        const config = parseGatewayConfig(
          rawWithProvider((provider) => ({
            ...provider,
            timeoutMs,
            ...(timeoutNamed === undefined ? {} : { timeoutNamed }),
          })),
        );
        expect(config.providers[0]?.timeoutConfigured).toBe(expected);
      },
    );
  });

  describe("per-provider circuitBreaker override (KEIKO-0167)", () => {
    it("round-trips a provider-level override alongside a sibling that omits it", () => {
      const raw = {
        providers: [
          {
            ...validProvider(),
            modelId: "flaky-provider",
            circuitBreaker: { failureThreshold: 1, cooldownMs: 1_000, halfOpenProbes: 1 },
          },
          {
            ...validProvider(),
            modelId: "strict-provider",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      };
      const config = parseGatewayConfig(raw);
      const overridden = config.providers.find((p) => p.modelId === "flaky-provider");
      const sibling = config.providers.find((p) => p.modelId === "strict-provider");
      expect(overridden?.circuitBreaker).toEqual({
        failureThreshold: 1,
        cooldownMs: 1_000,
        halfOpenProbes: 1,
      });
      expect(sibling?.circuitBreaker).toBeUndefined();
      expect(config.circuitBreaker).toEqual({
        failureThreshold: 5,
        cooldownMs: 30_000,
        halfOpenProbes: 2,
      });
    });

    it("rejects a non-positive per-provider cooldownMs using the shared validator", () => {
      const raw = rawWithProvider((p) => ({
        ...p,
        circuitBreaker: { failureThreshold: 2, cooldownMs: 0, halfOpenProbes: 1 },
      }));
      expect(() => parseGatewayConfig(raw)).toThrow(/providers\[0\]\.circuitBreaker\.cooldownMs/u);
    });
  });
});

// Issue #3398 (child correction 8): the config-level key never fails config load — only
// `resolvePrDescriptionBrandingFromConfig`'s reuse of `validatedPrDescriptionLogoUrl` decides
// whether the operator's declared logo actually renders. Every branch here proves the trusted
// text-only attribution fallback is real, not merely the absence of a throw.
describe("resolvePrDescriptionBrandingFromConfig (#3398)", () => {
  const immutable = `https://cdn.example.org/${"a".repeat(40)}/keiko-logo.svg`;

  function configWithBranding(logoUrl: string | undefined): ReturnType<typeof parseGatewayConfig> {
    return parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      ...(logoUrl === undefined ? {} : { branding: { logoUrl } }),
    });
  }

  it("resolves an immutable public HTTPS SVG logo URL to a renderable branding fact", () => {
    expect(resolvePrDescriptionBrandingFromConfig(configWithBranding(immutable))).toEqual({
      immutableLogoUrl: immutable,
      availability: "public",
    });
  });

  it("falls back to no branding when the key is absent", () => {
    expect(resolvePrDescriptionBrandingFromConfig(configWithBranding(undefined))).toEqual({});
  });

  it.each([
    "http://cdn.example.org/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/keiko-logo.svg", // not https
    `https://cdn.example.org/${"a".repeat(40)}/keiko-logo.png`, // not .svg
    "https://cdn.example.org/keiko-logo.svg", // no content-hash path segment
    `https://user:pw@cdn.example.org/${"a".repeat(40)}/keiko-logo.svg`, // embedded credentials
  ])("falls back to no branding for an invalid configured logo URL: %s", (logoUrl) => {
    expect(resolvePrDescriptionBrandingFromConfig(configWithBranding(logoUrl))).toEqual({});
  });
});

describe("toSafeObject", () => {
  it("omits credential and endpoint fields entirely", () => {
    const config = parseGatewayConfig(
      rawWithProvider((p) => ({
        ...p,
        endpointStyle: "azure-openai-deployment",
        apiVersion: "2025-03-01-preview",
        realtimeAuthMode: "ephemeral-session",
      })),
    );
    const safe = toSafeObject(config);
    const serialised = JSON.stringify(safe);
    expect(serialised).not.toContain("example-test-token-1234567890");
    expect(serialised).not.toContain("apiKey");
    expect(serialised).not.toContain("https://host.example/v1");
    expect(serialised).not.toContain("baseUrl");
    expect(serialised).not.toContain("azure-openai-deployment");
    expect(serialised).not.toContain("2025-03-01-preview");
    expect(serialised).not.toContain("ephemeral-session");
  });

  it("omits enterprise egress proxy and CA topology", () => {
    const config = parseGatewayConfig(
      {
        ...(validRaw() as Record<string, unknown>),
        egress: {
          httpsProxy: "http://proxy.internal.example:8443",
          caBundlePath: "/etc/keiko/internal-ca.pem",
        },
      },
      {},
    );
    const serialised = JSON.stringify(toSafeObject(config));
    expect(serialised).not.toContain("proxy.internal.example");
    expect(serialised).not.toContain("internal-ca.pem");
    expect(serialised).not.toContain("egress");
  });

  it("omits Figma connector credentials", () => {
    const config = parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      figma: { accessToken: "figd_config-token" },
    });
    const serialised = JSON.stringify(toSafeObject(config));

    expect(serialised).not.toContain("figd_config-token");
    expect(serialised).not.toContain("figma");
    expect(serialised).not.toContain("accessToken");
  });

  it("projects reranker readiness fields without endpoint or credentials", () => {
    const config = parseGatewayConfig({
      ...(validRaw() as Record<string, unknown>),
      reranker: {
        modelId: "qwen3-reranker",
        baseUrl: "https://litellm.internal/v1",
        apiKey: "sk-reranker-token",
        timeoutMs: 10_000,
      },
    });

    const safe = toSafeObject(config);
    expect(safe.reranker).toEqual({
      modelId: "qwen3-reranker",
      credentialHeaderName: "authorization",
      timeoutMs: 10_000,
    });
    const serialised = JSON.stringify(safe);
    expect(serialised).not.toContain("sk-reranker-token");
    expect(serialised).not.toContain("litellm.internal");
    expect(serialised).not.toContain("baseUrl");
    expect(serialised).not.toContain("apiKey");
  });

  it("preserves non-secret fields", () => {
    const config = parseGatewayConfig(validRaw());
    const safe = toSafeObject(config);
    expect(safe.providers[0]?.modelId).toBe("example-chat-model");
    expect(safe.providers[0]?.credentialHeaderName).toBe("authorization");
    expect(safe.providers[0]?.timeoutMs).toBe(30000);
  });

  it("preserves declared capability metadata without provider secrets", () => {
    const config = parseGatewayConfig(
      rawWithProvider((p) => ({
        ...p,
        modelId: "example-private-chat",
        capability: {
          kind: "chat",
          contextWindow: 64_000,
          maxOutputTokens: 4_096,
          toolCalling: true,
          structuredOutput: true,
          tokenAccounting: {
            source: "calibrated",
            counterId: "provider-calibrated-fixture-v1",
            scaleMilli: 875,
            offsetTokens: 3,
          },
        },
      })),
    );
    const safe = toSafeObject(config);
    expect(safe.capabilities?.[0]).toMatchObject({
      id: "example-private-chat",
      kind: "chat",
      toolCalling: false,
      structuredOutput: true,
    });
    expect(safe.capabilities?.[0]?.tokenAccounting).toEqual({
      source: "calibrated",
      scaleMilli: 875,
      offsetTokens: 3,
    });
    expect(JSON.stringify(safe)).not.toContain("provider-calibrated-fixture-v1");
    expect(JSON.stringify(safe)).not.toContain("example-test-token-1234567890");
    expect(JSON.stringify(safe)).not.toContain("https://host.example/v1");
  });

  // Issue #1557, ADR-0094 D2: provider voice ids are provider-sensitive and live on the credential
  // tier (`ModelProviderConfig.voiceProfiles`). They must never reach the browser-facing safe config,
  // while the content-free persona enums (`supportedVoicePersonas`) must survive. This pins the
  // structural leak-proofing (the allowlist drops voiceProfiles by omission).
  it("drops the credential-tier voiceProfiles but preserves content-free persona enums", () => {
    const config = parseGatewayConfig(
      ttsProviderRaw("keiko-tts", [
        { persona: "male", voiceId: "secret-provider-voice-male-001" },
        { persona: "female", voiceId: "secret-provider-voice-female-001" },
      ]),
    );
    const safe = toSafeObject(config);
    const serialised = JSON.stringify(safe);
    expect(serialised).not.toContain("secret-provider-voice-male-001");
    expect(serialised).not.toContain("secret-provider-voice-female-001");
    expect(serialised).not.toContain("voiceProfiles");
    expect(serialised).not.toContain("voiceId");
    expect(safe.capabilities?.find((c) => c.id === "keiko-tts")?.supportedVoicePersonas).toEqual([
      "male",
      "female",
    ]);
  });
});

describe("loadConfigFromFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keiko-cfg-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads and parses a JSON config file", () => {
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify(validRaw()), "utf8");
    const config = loadConfigFromFile(path);
    expect(config.providers[0]?.modelId).toBe("example-chat-model");
  });

  it("throws ConfigInvalidError for a missing file", () => {
    expect(() => loadConfigFromFile(join(dir, "nope.json"))).toThrow(ConfigInvalidError);
  });

  it("throws ConfigInvalidError for malformed JSON", () => {
    const path = join(dir, "bad.json");
    writeFileSync(path, "{ not json", "utf8");
    expect(() => loadConfigFromFile(path)).toThrow(ConfigInvalidError);
  });

  it("applies env precedence over the file-loaded values", () => {
    const path = join(dir, "merge.json");
    writeFileSync(path, JSON.stringify(validRaw()), "utf8");
    const config = loadConfigFromFile(path, {
      KEIKO_MODEL_EXAMPLE_CHAT_MODEL_API_KEY: "example-file-load-token-1234567890",
    });
    expect(config.providers[0]?.apiKey).toBe("example-file-load-token-1234567890");
  });

  it("loads egress-only config JSON from disk without requiring providers", () => {
    const path = join(dir, "egress-only.json");
    writeFileSync(
      path,
      JSON.stringify({
        egress: {
          httpsProxy: "http://secure-proxy.config.local:8443",
          noProxy: "localhost,127.0.0.1",
        },
      }),
      "utf8",
    );
    const config = loadEgressConfigFromFile(path, {
      KEIKO_CA_BUNDLE_PATH: "/etc/keiko/env-ca.pem",
    });
    expect(config).toEqual({
      httpsProxy: "http://secure-proxy.config.local:8443/",
      noProxy: ["localhost", "127.0.0.1"],
      caBundlePath: "/etc/keiko/env-ca.pem",
    });
  });
});

describe("resolveOutboundHttpEgressConfig", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns undefined when neither config nor env defines egress", () => {
    expect(resolveOutboundHttpEgressConfig(undefined, {})).toBeUndefined();
  });

  it("applies env overrides independently over explicit config", () => {
    const config = resolveOutboundHttpEgressConfig(
      {
        httpProxy: "http://proxy.config.local:8080",
        httpsProxy: "http://secure-proxy.config.local:8443",
        noProxy: ["localhost"],
      },
      {
        KEIKO_HTTP_PROXY: "http://proxy.env.local:8080",
        KEIKO_NO_PROXY: ".corp.example",
      },
    );
    expect(config).toEqual({
      httpProxy: "http://proxy.env.local:8080/",
      httpsProxy: "http://secure-proxy.config.local:8443/",
      noProxy: [".corp.example"],
    });
  });
});

// ─── Strict capability parser (Issue #143) ───────────────────────────────────────
// `parseModelCapability` is the fail-closed parser for explicit, wire-facing
// capability records (top-level `capabilities` array). Every boolean is required
// (no implicit defaults) — callers that want a default chat capability must call
// `createDefaultChatCapability`. Sibling-field values (especially anything from a
// ModelProviderConfig such as apiKey) must NEVER appear in error messages.

function validCapability(): Record<string, unknown> {
  return {
    id: "example-chat-model",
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
    throughputHint: "runtime-configured",
    preferredUseCases: ["Chat"],
    knownLimitations: ["Validate against the target endpoint"],
  };
}

function withoutKey(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const clone = { ...source };
  Reflect.deleteProperty(clone, key);
  return clone;
}

describe("parseModelCapability", () => {
  it("accepts a valid chat capability and round-trips every declared field", () => {
    const raw = validCapability();
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed).toEqual(raw);
  });

  it("rejects a missing supportsImageInput with a path-scoped ConfigInvalidError", () => {
    const rest = withoutKey(validCapability(), "supportsImageInput");
    try {
      parseModelCapability(rest, "capabilities[0]");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      const message = (error as Error).message;
      expect(message).toContain("capabilities[0].supportsImageInput");
      // No sibling-field VALUES (provider modelId/url/key) leak into the message.
      // The path itself may contain field NAMES; values are what must not appear.
      expect(message).not.toContain("64000");
      expect(message).not.toContain("runtime-configured");
      expect(message).not.toContain("Validate against the target endpoint");
    }
  });

  it("rejects a missing supportsDocumentInput", () => {
    const rest = withoutKey(validCapability(), "supportsDocumentInput");
    expect(() => parseModelCapability(rest, "capabilities[0]")).toThrow(/supportsDocumentInput/);
  });

  it("rejects a missing workflowEligible", () => {
    const rest = withoutKey(validCapability(), "workflowEligible");
    expect(() => parseModelCapability(rest, "capabilities[0]")).toThrow(/workflowEligible/);
  });

  it("rejects a non-chat kind with workflowEligible: true (invariant: workflow ⇒ chat)", () => {
    const raw = {
      ...validCapability(),
      kind: "embedding",
      workflowEligible: true,
    };
    try {
      parseModelCapability(raw, "capabilities[0]");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("workflowEligible");
    }
  });

  it("rejects an unknown kind discriminant", () => {
    const raw = { ...validCapability(), kind: "unknown-kind" };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(/kind/);
  });

  it("rejects an unknown top-level field (strict — no silent absorption)", () => {
    const raw = { ...validCapability(), surpriseField: "value" };
    try {
      parseModelCapability(raw, "capabilities[0]");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("surpriseField");
    }
  });

  it("rejects a non-object input", () => {
    expect(() => parseModelCapability("not-an-object", "capabilities[0]")).toThrow(
      ConfigInvalidError,
    );
  });

  it("rejects a non-integer contextWindow", () => {
    const raw = { ...validCapability(), contextWindow: -1 };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(/contextWindow/);
  });

  // Regression pin (audit KEIKO-0520): a kind:'chat' capability with contextWindow:0 is a
  // misconfiguration — the whole chat runtime treats contextWindow<=0 as a degraded sentinel that
  // surfaces later through disconnected symptoms (GEN-GATE-CONTEXT-001/004). PR-review
  // follow-up (Codex thread 3770357725): the strict parser MUST reject a fresh chat capability
  // with contextWindow:0. Legacy migration for pre-KEIKO-0520 persisted files runs separately
  // in loadConfigFromFile via migrateLegacyChatContextWindows so upgrades still work; see the
  // migration pin below for that path. Voice capabilities deliberately set contextWindow:0
  // (gateway-setup.ts:377) and remain unrestricted.
  it("rejects a chat capability whose contextWindow is 0", () => {
    const raw = { ...validCapability(), contextWindow: 0 };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(/contextWindow/);
  });

  it("migrates a legacy persisted chat capability with contextWindow:0 via the file-load walker", () => {
    const migrated = migrateLegacyChatContextWindows({
      providers: [{ capability: { ...validCapability(), contextWindow: 0 } }],
    }) as { providers: readonly { capability: Record<string, unknown> }[] };
    expect(migrated.providers[0]?.capability.contextWindow).toBe(4096);
  });

  // PR-review follow-up (Codex thread 3772192295): the migration walker MUST only touch
  // pre-KEIKO-0520 legacy roots (missing schemaVersion OR schemaVersion == 1). A modern
  // file that carries schemaVersion >= 2 with a hand-edited or corrupted contextWindow:0
  // must reach the strict parser unchanged so the operator sees a real rejection instead
  // of an invented 4096-token capacity.
  it("does NOT migrate a modern root (schemaVersion >= 2) whose chat contextWindow is 0", () => {
    const migrated = migrateLegacyChatContextWindows({
      schemaVersion: 2,
      providers: [{ capability: { ...validCapability(), contextWindow: 0 } }],
    }) as { providers: readonly { capability: Record<string, unknown> }[] };
    expect(migrated.providers[0]?.capability.contextWindow).toBe(0);
  });

  it("migrates a legacy root whose schemaVersion === 1", () => {
    const migrated = migrateLegacyChatContextWindows({
      schemaVersion: 1,
      providers: [{ capability: { ...validCapability(), contextWindow: 0 } }],
    }) as { providers: readonly { capability: Record<string, unknown> }[] };
    expect(migrated.providers[0]?.capability.contextWindow).toBe(4096);
  });

  it("accepts a voice capability whose contextWindow is 0", () => {
    const raw = {
      ...validCapability(),
      kind: "voice",
      workflowEligible: false,
      contextWindow: 0,
      supportsSpeechInput: true,
      supportsSpeechOutput: true,
      voiceProviderLocality: "azure-foundry",
    };
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.kind).toBe("voice");
    expect(parsed.contextWindow).toBe(0);
  });

  it("accepts an embedding capability whose workflowEligible is false", () => {
    const raw = { ...validCapability(), kind: "embedding", workflowEligible: false };
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.kind).toBe("embedding");
    expect(parsed.workflowEligible).toBe(false);
  });

  it("accepts and round-trips calibrated token accounting", () => {
    const raw = {
      ...validCapability(),
      tokenAccounting: {
        source: "calibrated",
        counterId: "strict-calibrated-fixture-v1",
        scaleMilli: 1_125,
        offsetTokens: 4,
      },
    };
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.tokenAccounting).toEqual(raw.tokenAccounting);
  });

  it("rejects unsupported or malformed strict token accounting metadata", () => {
    expect(() =>
      parseModelCapability(
        {
          ...validCapability(),
          tokenAccounting: {
            source: "exact",
            counterId: "strict-calibrated-fixture-v1",
            scaleMilli: 1_000,
          },
        },
        "capabilities[0]",
      ),
    ).toThrow(/tokenAccounting\.source/u);
    expect(() =>
      parseModelCapability(
        {
          ...validCapability(),
          tokenAccounting: {
            source: "calibrated",
            counterId: "strict-calibrated-fixture-v1",
            scaleMilli: -1,
          },
        },
        "capabilities[0]",
      ),
    ).toThrow(/tokenAccounting\.scaleMilli/u);
    expect(() =>
      parseModelCapability(
        {
          ...validCapability(),
          tokenAccounting: {
            source: "calibrated",
            counterId: "   ",
            scaleMilli: 1_000,
          },
        },
        "capabilities[0]",
      ),
    ).toThrow(/tokenAccounting\.counterId/u);
  });

  // live-journey-readiness-1: `pricing` is an optional, content-free public list price. Absent
  // means the model carries no known dollar cost — a spend-budget enforcement layer must treat
  // that as "unpriced" and fail closed rather than assume zero cost.
  it("accepts and round-trips optional pricing", () => {
    const raw = {
      ...validCapability(),
      pricing: { inputUsdPerMillionTokens: 3, outputUsdPerMillionTokens: 15 },
    };
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.pricing).toEqual(raw.pricing);
  });

  it("omits pricing when the capability declares none (stays undefined, never defaulted)", () => {
    const parsed = parseModelCapability(validCapability(), "capabilities[0]");
    expect(parsed.pricing).toBeUndefined();
  });

  it("rejects a negative or non-finite pricing rate", () => {
    expect(() =>
      parseModelCapability(
        {
          ...validCapability(),
          pricing: { inputUsdPerMillionTokens: -1, outputUsdPerMillionTokens: 15 },
        },
        "capabilities[0]",
      ),
    ).toThrow(/pricing\.inputUsdPerMillionTokens/u);
    expect(() =>
      parseModelCapability(
        {
          ...validCapability(),
          pricing: {
            inputUsdPerMillionTokens: 3,
            outputUsdPerMillionTokens: Number.POSITIVE_INFINITY,
          },
        },
        "capabilities[0]",
      ),
    ).toThrow(/pricing\.outputUsdPerMillionTokens/u);
  });

  it("rejects an unknown pricing field (strict — no silent absorption)", () => {
    expect(() =>
      parseModelCapability(
        {
          ...validCapability(),
          pricing: {
            inputUsdPerMillionTokens: 3,
            outputUsdPerMillionTokens: 15,
            discountCode: "friends-and-family",
          },
        },
        "capabilities[0]",
      ),
    ).toThrow(/pricing\.discountCode/u);
  });

  // Issue #1210: supportsInfilling / infillingAlignment are recognised strict-list keys and
  // round-trip exactly (the strict parser rejects unknown keys, so this also proves they are
  // allow-listed).
  it("accepts and round-trips supportsInfilling/infillingAlignment", () => {
    const raw = { ...validCapability(), supportsInfilling: true, infillingAlignment: "instruct" };
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.supportsInfilling).toBe(true);
    expect(parsed.infillingAlignment).toBe("instruct");
  });

  it("rejects infillingAlignment without supportsInfilling: true (invariant: alignment ⇒ infilling)", () => {
    const raw = { ...validCapability(), infillingAlignment: "instruct" };
    try {
      parseModelCapability(raw, "capabilities[0]");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("infillingAlignment");
    }
  });

  it("rejects infillingAlignment with an explicit supportsInfilling: false", () => {
    const raw = { ...validCapability(), supportsInfilling: false, infillingAlignment: "instruct" };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(/infillingAlignment/);
  });

  it("rejects supportsInfilling: true on a non-chat kind (invariant: infilling ⇒ chat)", () => {
    const raw = {
      ...validCapability(),
      kind: "embedding",
      workflowEligible: false,
      supportsInfilling: true,
    };
    try {
      parseModelCapability(raw, "capabilities[0]");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("supportsInfilling");
    }
  });

  it("rejects an unknown infillingAlignment value", () => {
    const raw = {
      ...validCapability(),
      supportsInfilling: true,
      infillingAlignment: "raw-base-fim",
    };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(/infillingAlignment/);
  });

  it("accepts an ocr-vision capability whose workflowEligible is false", () => {
    const raw = { ...validCapability(), kind: "ocr-vision", workflowEligible: false };
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.kind).toBe("ocr-vision");
  });

  // Test A — ocr-vision + workflowEligible rejection (top-level parser, Issue #143 verifier LOW)
  it("rejects kind: 'ocr-vision' with workflowEligible: true", () => {
    const malformed = {
      id: "test-vision",
      kind: "ocr-vision" as const,
      contextWindow: 8000,
      maxOutputTokens: 4000,
      toolCalling: false,
      structuredOutput: false,
      streaming: false,
      supportsImageInput: true,
      supportsDocumentInput: false,
      workflowEligible: true,
      costClass: "medium" as const,
      latencyClass: "standard" as const,
      throughputHint: "test",
      preferredUseCases: [],
      knownLimitations: [],
    };
    expect(() => parseModelCapability(malformed, "capability")).toThrow(ConfigInvalidError);
    expect(() => parseModelCapability(malformed, "capability")).toThrow(
      /capability\.workflowEligible must be false when capability\.kind is not "chat"/u,
    );
  });

  // Test C — credential-shaped sibling field no-leakage (Issue #143 security-triage MEDIUM, OWASP A09)
  it("does not echo a credential-shaped sibling field in the rejection message", () => {
    const credentialShaped = ["sk-", "test-abcdef1234567890"].join("");
    const malformed = {
      id: "test-chat",
      kind: "chat" as const,
      contextWindow: 8000,
      maxOutputTokens: 4000,
      toolCalling: false,
      structuredOutput: false,
      streaming: false,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "medium" as const,
      latencyClass: "standard" as const,
      throughputHint: "test",
      preferredUseCases: [],
      knownLimitations: [],
      apiKey: credentialShaped,
    };
    try {
      parseModelCapability(malformed, "capability");
      throw new Error("expected parseModelCapability to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      const message = (error as ConfigInvalidError).message;
      expect(message).toContain("capability.apiKey");
      expect(message).not.toContain(credentialShaped);
    }
  });
});

// ─── Voice capability parsing (Issue #493, ADR-0100 D5/D7) ───────────────────────
// The voice ModelKind plus its additive sub-capability flags and provider locality, with the two
// voice invariants enforced identically by the strict and inline parsers: voice fields require
// kind "voice"; a voice capability must advertise ≥1 sub-capability and declare a locality.

function validVoiceCapability(): Record<string, unknown> {
  return {
    id: "keiko-stt",
    kind: "voice",
    contextWindow: 0,
    maxOutputTokens: 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: false,
    supportsSpeechInput: true,
    voiceProviderLocality: "azure-foundry",
    workflowEligible: false,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "runtime-configured voice endpoint",
    preferredUseCases: ["Dictation"],
    knownLimitations: ["Validate against the target endpoint"],
  };
}

describe("parseModelCapability — voice capability", () => {
  it("accepts and round-trips an STT-only voice capability (AC2/AC6)", () => {
    const raw = validVoiceCapability();
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed).toEqual(raw);
    expect(parsed.kind).toBe("voice");
    expect(parsed.supportsSpeechInput).toBe(true);
    expect(parsed.voiceProviderLocality).toBe("azure-foundry");
  });

  it("preserves only declared voice flags (round-trips exactly, no false-defaulting)", () => {
    const raw = validVoiceCapability();
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.supportsSpeechOutput).toBeUndefined();
    expect(parsed.supportsRealtimeVoice).toBeUndefined();
  });

  it("rejects a voice capability that advertises no sub-capability (fail-closed)", () => {
    const raw = withoutKey(validVoiceCapability(), "supportsSpeechInput");
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(
      /must advertise at least one of/,
    );
  });

  it("rejects a voice capability missing voiceProviderLocality", () => {
    const raw = withoutKey(validVoiceCapability(), "voiceProviderLocality");
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(
      /must declare voiceProviderLocality/,
    );
  });

  it("rejects an unknown voiceProviderLocality value", () => {
    const raw = { ...validVoiceCapability(), voiceProviderLocality: "on-prem" };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(/voiceProviderLocality/);
  });

  it("rejects voice fields on a non-voice kind (no Azure hardcode bleed into chat)", () => {
    const raw = { ...validCapability(), supportsSpeechInput: true };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(
      /voice capability fields require/,
    );
  });

  it("rejects voiceProviderLocality on a non-voice kind", () => {
    const raw = { ...validCapability(), voiceProviderLocality: "azure-foundry" };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(
      /voice capability fields require/,
    );
  });

  it("accepts a realtime voice capability with both speech directions", () => {
    const raw = {
      ...validVoiceCapability(),
      id: "realtime-voice",
      supportsSpeechInput: true,
      supportsSpeechOutput: true,
      supportsRealtimeVoice: true,
      supportsSpeechSynthesisInstructions: true,
      supportsSemanticTurnDetection: true,
      realtimeTranscriptionModel: "gpt-realtime-whisper",
      voiceProviderLocality: "customer-hosted",
    };
    const parsed = parseModelCapability(raw, "capabilities[0]");
    expect(parsed.supportsRealtimeVoice).toBe(true);
    expect(parsed.supportsSpeechSynthesisInstructions).toBe(true);
    expect(parsed.supportsSemanticTurnDetection).toBe(true);
    expect(parsed.realtimeTranscriptionModel).toBe("gpt-realtime-whisper");
    expect(parsed.voiceProviderLocality).toBe("customer-hosted");
  });

  it("rejects synthesis instructions without speech output", () => {
    const raw = { ...validVoiceCapability(), supportsSpeechSynthesisInstructions: true };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(
      /supportsSpeechSynthesisInstructions requires supportsSpeechOutput/u,
    );
  });

  it("rejects realtime-only tuning without realtime voice", () => {
    for (const field of ["supportsSemanticTurnDetection", "realtimeTranscriptionModel"] as const) {
      const raw = {
        ...validVoiceCapability(),
        [field]: field === "supportsSemanticTurnDetection" ? true : "gpt-realtime-whisper",
      };
      expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(
        new RegExp(`${field} requires supportsRealtimeVoice`, "u"),
      );
    }
  });
});

describe("parseGatewayConfig — inline voice provider (AC6, no Azure hardcode)", () => {
  it("registers a keiko-stt provider with an inline STT-only voice capability", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "keiko-stt",
      capability: {
        kind: "voice",
        supportsSpeechInput: true,
        voiceProviderLocality: "azure-foundry",
        costClass: "low",
        latencyClass: "fast",
        throughputHint: "azure foundry stt deployment",
        preferredUseCases: ["Dictation"],
        knownLimitations: ["Validate against the target endpoint"],
      },
    }));
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "keiko-stt");
    expect(cap?.kind).toBe("voice");
    expect(cap?.supportsSpeechInput).toBe(true);
    expect(cap?.voiceProviderLocality).toBe("azure-foundry");
  });

  it("rejects an inline voice capability with no advertised sub-capability", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "empty-voice",
      capability: { kind: "voice", voiceProviderLocality: "local-only" },
    }));
    expect(() => parseGatewayConfig(raw)).toThrow(/must advertise at least one of/);
  });
});

// ─── Voice persona profiles (Issue #1557, Epic #1556, ADR-0094 D2) ───────────────
// The credential-tier persona → voice-id mapping (`voiceProfiles`) and the derived content-free
// `supportedVoicePersonas` on the matching capability. AC2 is proven by representing all five
// deployment classes by modelId with no hard-coded deployment names.

// An inline speech-output (TTS) voice capability body (no id — taken from the provider modelId).
function ttsCapabilityBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "voice",
    supportsSpeechOutput: true,
    voiceProviderLocality: "customer-hosted",
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "runtime-configured tts deployment",
    preferredUseCases: ["Speech output"],
    knownLimitations: ["Validate against the target endpoint"],
    ...overrides,
  };
}

function ttsProviderRaw(
  modelId: string,
  voiceProfiles: readonly unknown[],
  capabilityOverrides: Record<string, unknown> = {},
): unknown {
  return rawWithProvider((p) => ({
    ...p,
    modelId,
    capability: ttsCapabilityBody(capabilityOverrides),
    voiceProfiles,
  }));
}

describe("parseGatewayConfig — voiceProfiles parsing (Issue #1557)", () => {
  it("parses voiceProfiles and derives supportedVoicePersonas in canonical order", () => {
    const config = parseGatewayConfig(
      ttsProviderRaw("keiko-tts", [
        { persona: "neutral", voiceId: "voice-neutral-01" },
        { persona: "male", voiceId: "voice-male-01" },
      ]),
    );
    const provider = config.providers.find((p) => p.modelId === "keiko-tts");
    expect(provider?.voiceProfiles).toEqual([
      { persona: "neutral", voiceId: "voice-neutral-01" },
      { persona: "male", voiceId: "voice-male-01" },
    ]);
    const cap = config.capabilities?.find((c) => c.id === "keiko-tts");
    expect(cap?.supportedVoicePersonas).toEqual(["male", "neutral"]);
  });

  it("trims voiceId whitespace and preserves the trimmed value", () => {
    const config = parseGatewayConfig(
      ttsProviderRaw("keiko-tts", [{ persona: "female", voiceId: "  voice-female-01  " }]),
    );
    const provider = config.providers.find((p) => p.modelId === "keiko-tts");
    expect(provider?.voiceProfiles).toEqual([{ persona: "female", voiceId: "voice-female-01" }]);
  });

  it("omits voiceProfiles entirely when the key is absent (present-only round-trip)", () => {
    const config = parseGatewayConfig(
      rawWithProvider((p) => ({ ...p, modelId: "keiko-tts", capability: ttsCapabilityBody() })),
    );
    const provider = config.providers.find((p) => p.modelId === "keiko-tts");
    expect(Object.hasOwn(provider ?? {}, "voiceProfiles")).toBe(false);
    const cap = config.capabilities?.find((c) => c.id === "keiko-tts");
    expect(cap?.supportedVoicePersonas).toBeUndefined();
  });

  it("rejects an unknown persona value", () => {
    expect(() =>
      parseGatewayConfig(ttsProviderRaw("keiko-tts", [{ persona: "robot", voiceId: "v1" }])),
    ).toThrow(/persona must be one of/);
  });

  it("rejects an empty (or whitespace-only) voiceId", () => {
    expect(() =>
      parseGatewayConfig(ttsProviderRaw("keiko-tts", [{ persona: "male", voiceId: "" }])),
    ).toThrow(/voiceId must be a non-empty string/);
    expect(() =>
      parseGatewayConfig(ttsProviderRaw("keiko-tts", [{ persona: "male", voiceId: "   " }])),
    ).toThrow(/voiceId must be a non-empty string/);
  });

  it("rejects a non-object voiceProfiles entry", () => {
    expect(() => parseGatewayConfig(ttsProviderRaw("keiko-tts", ["not-an-object"]))).toThrow(
      /must be an object/,
    );
  });

  it("rejects a non-array voiceProfiles", () => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({
          ...p,
          modelId: "keiko-tts",
          capability: ttsCapabilityBody(),
          voiceProfiles: { persona: "male", voiceId: "v1" },
        })),
      ),
    ).toThrow(/voiceProfiles must be an array/);
  });

  it("rejects a duplicate persona", () => {
    expect(() =>
      parseGatewayConfig(
        ttsProviderRaw("keiko-tts", [
          { persona: "male", voiceId: "v1" },
          { persona: "male", voiceId: "v2" },
        ]),
      ),
    ).toThrow(/declares persona "male" more than once/);
  });

  it("rejects voiceProfiles on an STT-only provider (personas are output voices)", () => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({
          ...p,
          modelId: "keiko-stt",
          capability: {
            kind: "voice",
            supportsSpeechInput: true,
            voiceProviderLocality: "azure-foundry",
          },
          voiceProfiles: [{ persona: "male", voiceId: "v1" }],
        })),
      ),
    ).toThrow(/voiceProfiles requires a kind:"voice" capability that advertises/);
  });

  it("rejects voiceProfiles on a non-voice (chat) provider", () => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({
          ...p,
          modelId: "chat-model",
          capability: { kind: "chat", contextWindow: 8_192 },
          voiceProfiles: [{ persona: "male", voiceId: "v1" }],
        })),
      ),
    ).toThrow(/voiceProfiles requires a kind:"voice" capability that advertises/);
  });

  it("rejects voiceProfiles on a provider with NO declared capability", () => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((p) => ({
          ...p,
          modelId: "no-capability",
          voiceProfiles: [{ persona: "male", voiceId: "v1" }],
        })),
      ),
    ).toThrow(/voiceProfiles requires a kind:"voice" capability that advertises/);
  });

  it("rejects voiceProfiles on a realtime-only provider", () => {
    expect(() =>
      parseGatewayConfig(
        ttsProviderRaw("keiko-realtime", [{ persona: "neutral", voiceId: "voice-neutral-01" }], {
          supportsSpeechOutput: false,
          supportsSpeechInput: true,
          supportsRealtimeVoice: true,
        }),
      ),
    ).toThrow(/voiceProfiles requires .*supportsSpeechOutput/u);
  });

  // HAZARD-1: derivation must target the MERGED (effective) capability. A top-level `capabilities`
  // entry overrides the inline one for the same modelId; personas attach to that override.
  it("derives personas onto the inline capability when there is no override", () => {
    const config = parseGatewayConfig(
      ttsProviderRaw("keiko-tts", [{ persona: "male", voiceId: "v-male" }]),
    );
    const cap = config.capabilities?.find((c) => c.id === "keiko-tts");
    expect(cap?.supportedVoicePersonas).toEqual(["male"]);
    // The override path is exercised by the next test.
  });

  it("derives personas onto the TOP-LEVEL override capability (merged, not inline) [HAZARD-1]", () => {
    const base = ttsProviderRaw("keiko-tts", [{ persona: "female", voiceId: "v-female" }]);
    const raw = {
      ...(base as Record<string, unknown>),
      // A top-level capabilities entry for the SAME id overrides the inline one. It is the effective
      // capability the personas must attach to. It still advertises speech output (else rejected).
      capabilities: [
        {
          id: "keiko-tts",
          kind: "voice",
          contextWindow: 0,
          maxOutputTokens: 0,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          supportsSpeechOutput: true,
          voiceProviderLocality: "local-only",
          workflowEligible: false,
          costClass: "high",
          latencyClass: "slow",
          throughputHint: "override tts",
          preferredUseCases: ["Speech output"],
          knownLimitations: ["overridden"],
        },
      ],
    };
    const config = parseGatewayConfig(raw);
    const cap = config.capabilities?.find((c) => c.id === "keiko-tts");
    // The override's distinctive fields prove it is the merged capability, and personas attached.
    expect(cap?.voiceProviderLocality).toBe("local-only");
    expect(cap?.costClass).toBe("high");
    expect(cap?.supportedVoicePersonas).toEqual(["female"]);
  });

  it("rejects voiceProfiles when the TOP-LEVEL override drops speech output [HAZARD-1]", () => {
    const base = ttsProviderRaw("keiko-tts", [{ persona: "female", voiceId: "v-female" }]);
    const raw = {
      ...(base as Record<string, unknown>),
      // Override turns the voice capability into STT-only — the personas now have no output surface,
      // so derivation against the MERGED capability must reject (proving it is not the inline one).
      capabilities: [
        {
          id: "keiko-tts",
          kind: "voice",
          contextWindow: 0,
          maxOutputTokens: 0,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          supportsSpeechInput: true,
          voiceProviderLocality: "local-only",
          workflowEligible: false,
          costClass: "low",
          latencyClass: "fast",
          throughputHint: "override stt",
          preferredUseCases: ["Dictation"],
          knownLimitations: ["overridden"],
        },
      ],
    };
    expect(() => parseGatewayConfig(raw)).toThrow(
      /voiceProfiles requires a kind:"voice" capability that advertises/,
    );
  });

  // AC2: all five deployment classes remain representable without conflating realtime transport
  // deployments with synthesis-persona providers.
  it("represents all five deployment classes by modelId (AC2, no hard-coding)", () => {
    const raw = {
      providers: [
        {
          ...validProvider(),
          modelId: "keiko-stt",
          capability: {
            kind: "voice",
            supportsSpeechInput: true,
            voiceProviderLocality: "azure-foundry",
          },
        },
        {
          ...validProvider(),
          modelId: "keiko-tts",
          capability: ttsCapabilityBody(),
          voiceProfiles: [{ persona: "neutral", voiceId: "tts-neutral" }],
        },
        {
          ...validProvider(),
          modelId: "keiko-audio-output",
          capability: ttsCapabilityBody({ voiceProviderLocality: "local-only" }),
          voiceProfiles: [{ persona: "female", voiceId: "audio-female" }],
        },
        {
          ...validProvider(),
          modelId: "keiko-realtime",
          capability: {
            kind: "voice",
            supportsRealtimeVoice: true,
            voiceProviderLocality: "customer-hosted",
          },
        },
        {
          ...validProvider(),
          modelId: "keiko-realtime-stt",
          capability: {
            kind: "voice",
            supportsSpeechInput: true,
            supportsRealtimeVoice: true,
            voiceProviderLocality: "customer-hosted",
          },
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
    };
    const config = parseGatewayConfig(raw);
    const personasOf = (id: string): readonly string[] | undefined =>
      config.capabilities?.find((c) => c.id === id)?.supportedVoicePersonas;
    expect(config.providers.map((p) => p.modelId)).toEqual([
      "keiko-stt",
      "keiko-tts",
      "keiko-audio-output",
      "keiko-realtime",
      "keiko-realtime-stt",
    ]);
    // Only explicit speech-output providers carry personas.
    expect(personasOf("keiko-stt")).toBeUndefined();
    expect(personasOf("keiko-tts")).toEqual(["neutral"]);
    expect(personasOf("keiko-audio-output")).toEqual(["female"]);
    expect(personasOf("keiko-realtime")).toBeUndefined();
    expect(personasOf("keiko-realtime-stt")).toBeUndefined();
  });

  it("rejects supportedVoicePersonas as a raw INPUT key on the strict capability parser", () => {
    const raw = { ...validVoiceCapability(), supportedVoicePersonas: ["male"] };
    expect(() => parseModelCapability(raw, "capabilities[0]")).toThrow(
      /supportedVoicePersonas is not a recognised capability field/,
    );
  });
});

describe("parseCapabilityList", () => {
  it("returns parsed entries in declaration order", () => {
    const raw = [
      { ...validCapability(), id: "first" },
      { ...validCapability(), id: "second" },
      { ...validCapability(), id: "third" },
    ];
    const parsed = parseCapabilityList(raw, "capabilities");
    expect(parsed.map((c) => c.id)).toEqual(["first", "second", "third"]);
  });

  it("rejects the whole list when any single entry is malformed (no partial acceptance)", () => {
    const raw = [
      { ...validCapability(), id: "ok" },
      { ...validCapability(), id: "bad", kind: "unknown-kind" },
      { ...validCapability(), id: "alsoOk" },
    ];
    try {
      parseCapabilityList(raw, "capabilities");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).toContain("capabilities[1].kind");
    }
  });

  it("rejects a non-array input", () => {
    expect(() => parseCapabilityList({ not: "an array" }, "capabilities")).toThrow(
      ConfigInvalidError,
    );
  });

  it("returns an empty list for an empty array", () => {
    expect(parseCapabilityList([], "capabilities")).toEqual([]);
  });
});

describe("parseGatewayConfig top-level capabilities array", () => {
  it("validates a top-level capabilities array through parseCapabilityList", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      capabilities: [{ ...validCapability(), id: "example-chat-model" }],
    };
    const config = parseGatewayConfig(raw);
    expect(config.capabilities?.[0]?.id).toBe("example-chat-model");
    expect(config.capabilities?.[0]?.supportsImageInput).toBe(false);
  });

  it("rejects a malformed top-level capabilities array without echoing the apiKey", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      capabilities: [{ ...validCapability(), kind: "unknown-kind" }],
    };
    try {
      parseGatewayConfig(raw);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).not.toContain("example-test-token-1234567890");
    }
  });

  it("prefers a top-level capability over an inline provider capability with the same id", () => {
    const raw = rawWithProvider((p) => ({
      ...p,
      modelId: "example-private-chat",
      capability: {
        kind: "chat",
        contextWindow: 8_192,
        toolCalling: false,
        structuredOutput: false,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: false,
        preferredUseCases: ["Inline default"],
        knownLimitations: ["inline"],
      },
    })) as Record<string, unknown>;
    raw.capabilities = [
      {
        ...validCapability(),
        id: "example-private-chat",
        toolCalling: true,
        structuredOutput: true,
        supportsImageInput: true,
        supportsDocumentInput: true,
        workflowEligible: true,
        preferredUseCases: ["Top-level explicit"],
        knownLimitations: ["top-level"],
      },
    ];

    const config = parseGatewayConfig(raw);
    expect(config.capabilities).toHaveLength(1);
    expect(config.capabilities?.[0]).toMatchObject({
      id: "example-private-chat",
      toolCalling: false,
      structuredOutput: true,
      supportsImageInput: true,
      supportsDocumentInput: true,
      workflowEligible: true,
      preferredUseCases: ["Top-level explicit"],
      knownLimitations: ["top-level"],
    });
  });
});

describe("parseGatewayConfig grounding block", () => {
  it("grounding is undefined when the block is absent (no-config behaviour unchanged)", () => {
    const config = parseGatewayConfig(validRaw());
    expect(config.grounding).toBeUndefined();
  });

  it("parses a valid grounding block with a single positive-integer field", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: { maxConnectedSources: 4 },
    };
    const config = parseGatewayConfig(raw);
    expect(config.grounding?.maxConnectedSources).toBe(4);
  });

  it("parses all grounding fields when all are provided as positive integers", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: {
        maxConnectedSources: 8,
        maxLocalKnowledgeSources: 8,
        maxPromptReferences: 4,
        maxExcerptChars: 500,
        referenceBudget: 5,
        hybridMaxCandidates: 12,
        hybridMaxExcerptBytes: 65536,
      },
    };
    const config = parseGatewayConfig(raw);
    expect(config.grounding?.maxConnectedSources).toBe(8);
    expect(config.grounding?.maxLocalKnowledgeSources).toBe(8);
    expect(config.grounding?.maxPromptReferences).toBe(4);
    expect(config.grounding?.maxExcerptChars).toBe(500);
    expect(config.grounding?.referenceBudget).toBe(5);
    expect(config.grounding?.hybridMaxCandidates).toBe(12);
    expect(config.grounding?.hybridMaxExcerptBytes).toBe(65536);
  });

  it("clamps an over-ceiling value (9999) to the ceiling (64) rather than rejecting it", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: { maxConnectedSources: 9999 },
    };
    const config = parseGatewayConfig(raw);
    expect(config.grounding?.maxConnectedSources).toBe(64);
  });

  it("throws ConfigInvalidError for a non-integer grounding field (1.5)", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: { maxConnectedSources: 1.5 },
    };
    expect(() => parseGatewayConfig(raw)).toThrow(ConfigInvalidError);
    expect(() => parseGatewayConfig(raw)).toThrow(/grounding\.maxConnectedSources/);
  });

  it("throws ConfigInvalidError for a zero grounding field (not positive)", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: { referenceBudget: 0 },
    };
    expect(() => parseGatewayConfig(raw)).toThrow(ConfigInvalidError);
    expect(() => parseGatewayConfig(raw)).toThrow(/grounding\.referenceBudget/);
  });

  it("throws ConfigInvalidError for a negative grounding field", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: { maxPromptReferences: -5 },
    };
    expect(() => parseGatewayConfig(raw)).toThrow(ConfigInvalidError);
  });

  it("ignores unknown keys in the grounding block (forward-compat)", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: { maxConnectedSources: 4, unknownFutureKey: 99 },
    };
    expect(() => parseGatewayConfig(raw)).not.toThrow();
    const config = parseGatewayConfig(raw);
    expect(config.grounding?.maxConnectedSources).toBe(4);
  });
});

describe("toSafeObject grounding field", () => {
  it("includes resolved grounding limits when the config has a grounding block", () => {
    const raw = {
      ...(validRaw() as Record<string, unknown>),
      grounding: { maxConnectedSources: 4 },
    };
    const config = parseGatewayConfig(raw);
    const safe = toSafeObject(config);
    expect(safe.grounding?.maxConnectedSources).toBe(4);
  });

  it("omits grounding from the safe object when no grounding block was configured", () => {
    const config = parseGatewayConfig(validRaw());
    const safe = toSafeObject(config);
    expect(safe.grounding).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(safe, "grounding")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parseEnvEgressConfigFaultTolerant — per-field independent parsing
// ---------------------------------------------------------------------------

describe("parseEnvEgressConfigFaultTolerant", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns an empty object when no egress env vars are set", () => {
    const result = parseEnvEgressConfigFaultTolerant({});
    expect(result).toEqual({});
  });

  it("parses valid env vars into an egress config", () => {
    const result = parseEnvEgressConfigFaultTolerant({
      KEIKO_HTTP_PROXY: "http://proxy.example.invalid:8080",
      KEIKO_CA_BUNDLE_PATH: "/etc/keiko/corp.pem",
    });
    expect(result.httpProxy).toBe("http://proxy.example.invalid:8080/");
    expect(result.caBundlePath).toBe("/etc/keiko/corp.pem");
  });

  it("a malformed HTTPS_PROXY does NOT discard a valid caBundlePath", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = parseEnvEgressConfigFaultTolerant({
      HTTPS_PROXY: "http://user:pass@proxy.example.invalid:8080",
      KEIKO_CA_BUNDLE_PATH: "/etc/keiko/corp.pem",
    });
    expect(result.caBundlePath).toBe("/etc/keiko/corp.pem");
    expect(result.httpsProxy).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    // Warning must name the var, never the value (may contain password)
    expect(warn.mock.calls[0]?.[0]).toContain("HTTPS_PROXY");
    expect(warn.mock.calls[0]?.[0]).not.toContain("pass");
  });

  it("a malformed HTTP_PROXY does NOT discard a valid noProxy setting", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = parseEnvEgressConfigFaultTolerant({
      HTTP_PROXY: "ftp://proxy.example.invalid",
      NO_PROXY: "localhost,127.0.0.1",
    });
    expect(result.httpProxy).toBeUndefined();
    expect(result.noProxy).toEqual(["localhost", "127.0.0.1"]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("HTTP_PROXY");
  });

  it("a credentialed HTTPS_PROXY is logged by var name only (no credentials in warning)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    parseEnvEgressConfigFaultTolerant({
      HTTPS_PROXY: "http://user:supersecret@corp-proxy:8080",
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).not.toContain("supersecret");
    expect(warn.mock.calls[0]?.[0]).not.toContain("user");
    expect(warn.mock.calls[0]?.[0]).toContain("HTTPS_PROXY");
  });

  it("KEIKO_* vars take precedence over standard env vars", () => {
    const result = parseEnvEgressConfigFaultTolerant({
      KEIKO_HTTP_PROXY: "http://keiko-proxy.invalid:8080",
      HTTP_PROXY: "http://standard-proxy.invalid:8080",
    });
    expect(result.httpProxy).toBe("http://keiko-proxy.invalid:8080/");
  });

  it("parses KEIKO_NO_PROXY as a comma-separated string", () => {
    const result = parseEnvEgressConfigFaultTolerant({
      KEIKO_NO_PROXY: "localhost, 127.0.0.1, .corp.example",
    });
    expect(result.noProxy).toEqual(["localhost", "127.0.0.1", ".corp.example"]);
  });
});

describe("secret-reference resolution (#1320)", () => {
  // Minimal raw provider that needs no apiKey in the file (uses secretRef or env).
  function secretRefProvider(
    modelId: string,
    apiKeySecretRef: string,
    apiKey?: string,
  ): Record<string, unknown> {
    const base: Record<string, unknown> = {
      modelId,
      baseUrl: "https://gw.example.com",
      apiKeySecretRef,
    };
    if (apiKey !== undefined) {
      base.apiKey = apiKey;
    }
    return base;
  }

  // Minimal raw provider with a file apiKey and no secretRef.
  function fileKeyProvider(modelId: string, apiKey: string): Record<string, unknown> {
    return { modelId, baseUrl: "https://gw.example.com", apiKey };
  }

  function wrapProviders(...providers: readonly Record<string, unknown>[]): unknown {
    return { providers };
  }

  // 1. Vault resolves: secretRef present, no file apiKey; resolver returns the vault value.
  it("resolves apiKey from the secretResolver when apiKeySecretRef is present and no file apiKey is set", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (ref) => (ref === "cred:m1" ? "vault-key" : undefined),
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1"));
    const config = parseGatewayConfig(raw, {}, options);
    expect(config.providers[0]?.apiKey).toBe("vault-key");
  });

  // 2. Per-model env beats vault: KEIKO_MODEL_M1_API_KEY overrides apiKeySecretRef.
  it("per-model env KEIKO_MODEL_<TOKEN>_API_KEY beats secretResolver (highest precedence)", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (ref) => (ref === "cred:m1" ? "vault-key" : undefined),
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1"));
    const config = parseGatewayConfig(raw, { KEIKO_MODEL_M1_API_KEY: "env-key" }, options);
    expect(config.providers[0]?.apiKey).toBe("env-key");
  });

  // 3. Vault beats file plaintext: when both apiKeySecretRef and apiKey are present, vault wins.
  it("secretResolver result beats a file plaintext apiKey", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (ref) => (ref === "cred:m1" ? "vault-key" : undefined),
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1", "file-key"));
    const config = parseGatewayConfig(raw, {}, options);
    expect(config.providers[0]?.apiKey).toBe("vault-key");
  });

  // 4. File plaintext used when resolver returns undefined (no vault available or ref unknown).
  it("falls back to file plaintext apiKey when secretResolver returns undefined", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (_ref) => undefined,
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1", "file-key"));
    const config = parseGatewayConfig(raw, {}, options);
    expect(config.providers[0]?.apiKey).toBe("file-key");
  });

  // 4b. File plaintext used when no options are passed at all (no secretResolver).
  it("falls back to file plaintext apiKey when no options are provided", () => {
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1", "file-key"));
    const config = parseGatewayConfig(raw, {});
    expect(config.providers[0]?.apiKey).toBe("file-key");
  });

  // 5. Default env fallback: secretRef present, resolver returns undefined, no file apiKey.
  it("falls back to KEIKO_DEFAULT_API_KEY when secretResolver returns undefined and no file apiKey exists", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (_ref) => undefined,
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1"));
    const config = parseGatewayConfig(raw, { KEIKO_DEFAULT_API_KEY: "default-key" }, options);
    expect(config.providers[0]?.apiKey).toBe("default-key");
  });

  // 6. Missing everywhere throws ConfigInvalidError mentioning apiKey.
  it("throws ConfigInvalidError when no credential source resolves the apiKey", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (_ref) => undefined,
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1"));
    try {
      parseGatewayConfig(raw, {}, options);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as ConfigInvalidError).message).toContain("apiKey");
    }
  });

  // 7a. Resolver that throws degrades gracefully when a file apiKey is available.
  it("treats a throwing secretResolver as undefined and falls back to file apiKey", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (_ref) => {
        throw new Error("vault locked");
      },
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1", "file-key"));
    const config = parseGatewayConfig(raw, {}, options);
    expect(config.providers[0]?.apiKey).toBe("file-key");
  });

  // 7b. Resolver that throws with no other source → ConfigInvalidError, not the raw vault error.
  it("throws ConfigInvalidError (not the resolver error) when resolver throws and no other source resolves", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (_ref) => {
        throw new Error("vault locked");
      },
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1"));
    try {
      parseGatewayConfig(raw, {}, options);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigInvalidError);
      expect((error as Error).message).not.toContain("vault locked");
      expect((error as ConfigInvalidError).message).toContain("apiKey");
    }
  });

  // 8. loadConfigFromFile forwards ParseGatewayConfigOptions to parseGatewayConfig.
  describe("loadConfigFromFile forwards options", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "keiko-secret-ref-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("resolves apiKeySecretRef via secretResolver injected through loadConfigFromFile options", () => {
      const configPath = join(dir, "config.json");
      writeFileSync(
        configPath,
        JSON.stringify({ providers: [secretRefProvider("vault-model", "cred:vm")] }),
        "utf8",
      );
      const options: ParseGatewayConfigOptions = {
        secretResolver: (ref) => (ref === "cred:vm" ? "injected-vault-key" : undefined),
      };
      const config = loadConfigFromFile(configPath, {}, options);
      expect(config.providers[0]?.apiKey).toBe("injected-vault-key");
    });
  });

  // 9. toSafeObject excludes apiKeySecretRef and the resolved key entirely.
  it("toSafeObject omits apiKeySecretRef, the credential reference value, and the resolved key", () => {
    const options: ParseGatewayConfigOptions = {
      secretResolver: (ref) => (ref === "cred:m1" ? "resolved-vault-key" : undefined),
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:m1"));
    const config = parseGatewayConfig(raw, {}, options);
    const serialised = JSON.stringify(toSafeObject(config));
    expect(serialised).not.toContain("apiKeySecretRef");
    expect(serialised).not.toContain("cred:");
    expect(serialised).not.toContain("resolved-vault-key");
  });

  // Mutation guard: verify the resolver is actually called with the exact reference string.
  it("calls secretResolver with the exact apiKeySecretRef string from the raw config", () => {
    const calls: string[] = [];
    const options: ParseGatewayConfigOptions = {
      secretResolver: (ref) => {
        calls.push(ref);
        return "spy-key";
      },
    };
    const raw = wrapProviders(secretRefProvider("m1", "cred:exact-ref"));
    parseGatewayConfig(raw, {}, options);
    expect(calls).toEqual(["cred:exact-ref"]);
  });

  // Mutation guard: empty string secretRef must not invoke the resolver (treated as absent).
  it("does not invoke secretResolver when apiKeySecretRef is an empty string", () => {
    let called = false;
    const options: ParseGatewayConfigOptions = {
      secretResolver: (_ref) => {
        called = true;
        return "should-not-be-used";
      },
    };
    const raw = wrapProviders({ ...fileKeyProvider("m1", "file-key"), apiKeySecretRef: "" });
    const config = parseGatewayConfig(raw, {}, options);
    expect(called).toBe(false);
    expect(config.providers[0]?.apiKey).toBe("file-key");
  });
});

// #2906 round 3 (KEIKO-0572 follow-up): keiko-ui's gatewayConfigParsing.ts cannot import this
// package directly (ADR-0019), so its own REBUILT_CIRCUIT_BREAKER literal used to be a
// hand-maintained copy of DEFAULT_CIRCUIT_BREAKER_CONFIG's VALUES, typed against the shared
// SafeCircuitBreakerConfig shape but with no check that the numbers actually matched. Both sides
// now import DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG from keiko-contracts/bff-wire -- this pins that
// this package's own exported defaults still equal the contracts-owned value, so a future edit to
// config.ts that reintroduces an independent literal for one of the three fields fails here rather
// than silently drifting apart from the value keiko-ui also reads.
describe("circuit breaker defaults stay pinned to the contracts-owned value", () => {
  it("derives DEFAULT_CIRCUIT_BREAKER_CONFIG and its three exported numbers from DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG", () => {
    expect(DEFAULT_CIRCUIT_BREAKER_CONFIG).toEqual(DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG);
    expect(DEFAULT_FAILURE_THRESHOLD).toBe(DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG.failureThreshold);
    expect(DEFAULT_COOLDOWN_MS).toBe(DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG.cooldownMs);
    expect(DEFAULT_HALF_OPEN_PROBES).toBe(DEFAULT_SAFE_CIRCUIT_BREAKER_CONFIG.halfOpenProbes);
  });
});

// Final-audit F13/F24: the ONE env-only provider-admission formula every caller (keiko-server's
// production Gateway composition, the #3390 real-model qualification harness) must share instead
// of restating a weaker copy that accepts the API key alone.
describe("hasConfiguredEnvModelProvider", () => {
  it("is false when only the API key half of the pair is set", () => {
    expect(
      hasConfiguredEnvModelProvider({
        KEIKO_MODEL_EXAMPLE_API_KEY: "sk-fixture-not-a-real-secret",
      }),
    ).toBe(false);
  });

  it("is false when only the base-URL half of the pair is set", () => {
    expect(
      hasConfiguredEnvModelProvider({
        KEIKO_MODEL_EXAMPLE_BASE_URL: "https://gateway.internal.example/v1",
      }),
    ).toBe(false);
  });

  it("is true only once both halves of the pair are set", () => {
    expect(
      hasConfiguredEnvModelProvider({
        KEIKO_MODEL_EXAMPLE_API_KEY: "sk-fixture-not-a-real-secret",
        KEIKO_MODEL_EXAMPLE_BASE_URL: "https://gateway.internal.example/v1",
      }),
    ).toBe(true);
  });

  it("checks one specific model id's token when given, ignoring an unrelated qualifying pair", () => {
    const env = {
      KEIKO_MODEL_OTHER_API_KEY: "sk-fixture-not-a-real-secret",
      KEIKO_MODEL_OTHER_BASE_URL: "https://gateway.internal.example/v1",
    };
    expect(hasConfiguredEnvModelProvider(env, "example")).toBe(false);
    expect(hasConfiguredEnvModelProvider(env, "other")).toBe(true);
  });

  it("is false on an empty environment", () => {
    expect(hasConfiguredEnvModelProvider({})).toBe(false);
  });
});

// User finding #3643: chatCompletionsUrl (openai-adapter.ts) and readinessChatCompletionsUrl
// (readiness-probe.ts) both appended the literal "/openai/deployments/..." segment without
// checking whether the configured base URL already ended in "/openai" — a shape Gateway Setup
// accepts and persists (gateway-setup.test.ts's "https://example.openai.azure.com/openai" case)
// — building "/openai/openai/deployments/...", a route no real Azure deployment answers.
describe("trimTrailingAzureOpenAiSegment (#3643)", () => {
  it("strips a single trailing /openai segment", () => {
    expect(trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/openai")).toBe(
      "https://example.openai.azure.com",
    );
  });

  it("strips a trailing /openai segment behind one or more trailing slashes", () => {
    expect(trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/openai/")).toBe(
      "https://example.openai.azure.com",
    );
    expect(trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/openai//")).toBe(
      "https://example.openai.azure.com",
    );
  });

  it("collapses a hand-crafted repeated /openai/openai suffix down to none", () => {
    expect(trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/openai/openai")).toBe(
      "https://example.openai.azure.com",
    );
    expect(
      trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/openai/openai/openai/"),
    ).toBe("https://example.openai.azure.com");
  });

  it("leaves a base URL that does not already end in /openai unchanged but for its own trailing slashes", () => {
    expect(trimTrailingAzureOpenAiSegment("https://example.openai.azure.com")).toBe(
      "https://example.openai.azure.com",
    );
    expect(trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/")).toBe(
      "https://example.openai.azure.com",
    );
  });

  it("is a safe no-op on an empty base URL", () => {
    expect(trimTrailingAzureOpenAiSegment("")).toBe("");
  });

  // validateBaseUrl already refuses a baseUrl carrying a query string at config-parse time, so
  // this shape can never reach production; the function must still not crash or mis-parse it —
  // the literal suffix simply does not match, so it passes through unstripped.
  it("does not strip a /openai suffix hidden behind a query string (hostile/unreachable input)", () => {
    expect(
      trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/openai?unexpected=1"),
    ).toBe("https://example.openai.azure.com/openai?unexpected=1");
  });

  // The segment is matched exactly, never case-folded — consistent with the hardcoded literal
  // "/openai/deployments/" it complements.
  it("does not strip a differently-cased /OpenAI suffix", () => {
    expect(trimTrailingAzureOpenAiSegment("https://example.openai.azure.com/OpenAI")).toBe(
      "https://example.openai.azure.com/OpenAI",
    );
  });
});

describe("independent prompt-input limit", () => {
  it("preserves a declared input limit beside the whole context window", () => {
    const capability = parseModelCapability(
      { ...validCapability(), maxInputTokens: 16_000 },
      "capability",
    );
    expect(capability.maxInputTokens).toBe(16_000);
    expect(capability.contextWindow).toBe(validCapability().contextWindow);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "16000"])(
    "rejects a malformed declared input limit: %s",
    (maxInputTokens) => {
      expect(() =>
        parseModelCapability({ ...validCapability(), maxInputTokens }, "capability"),
      ).toThrow(ConfigInvalidError);
    },
  );
});

// #3873: the coding-workbench outage window is an operator setting; absent keeps the gateway's
// default, 0 switches the policy off, and a typo cannot park a coding run for hours.
describe("parseGatewayConfig — codingOutageWindowMs", () => {
  function rawWithWindow(codingOutageWindowMs: unknown): unknown {
    return {
      ...(rawWithProvider((p) => ({ ...p })) as Record<string, unknown>),
      codingOutageWindowMs,
    };
  }

  it("is absent unless declared and keeps a declared value, including 0", () => {
    expect(parseGatewayConfig(rawWithProvider((p) => ({ ...p })))).not.toHaveProperty(
      "codingOutageWindowMs",
    );
    expect(parseGatewayConfig(rawWithWindow(120_000)).codingOutageWindowMs).toBe(120_000);
    expect(parseGatewayConfig(rawWithWindow(0)).codingOutageWindowMs).toBe(0);
  });

  it.each([-1, 1.5, "600000", 3_600_001])("rejects %s", (value) => {
    expect(() => parseGatewayConfig(rawWithWindow(value))).toThrow(/codingOutageWindowMs/);
  });
});

// Owner decision (2026-10-06): live coding streaming (lab ledger F2) and the model reasoning display
// (#3878) are on by default; an operator opts out with the closed value "off". Absent keeps the
// default, and anything outside the closed vocabulary fails at load instead of silently switching it.
describe.each(["codingStreaming", "codingReasoningDisplay"] as const)(
  "parseGatewayConfig — %s",
  (field) => {
    function rawWithSwitch(value: unknown): unknown {
      return { ...(rawWithProvider((p) => ({ ...p })) as Record<string, unknown>), [field]: value };
    }

    it("is absent unless declared, so the default stays on", () => {
      expect(parseGatewayConfig(rawWithProvider((p) => ({ ...p })))).not.toHaveProperty(field);
    });

    it.each(["on", "off"] as const)("keeps a declared %s", (value) => {
      expect(parseGatewayConfig(rawWithSwitch(value))[field]).toBe(value);
    });

    it.each([true, false, "OFF", "disabled", "", 0, null])("rejects %s", (value) => {
      expect(() => parseGatewayConfig(rawWithSwitch(value))).toThrow(
        new RegExp(`${field} must be one of on, off`, "u"),
      );
    });
  },
);

describe("automatic catalog origin", () => {
  it.each(["discovered", "explicit"])("retains the actual %s provider origin", (catalogOrigin) => {
    const parsed = parseGatewayConfig({ providers: [{ ...validProvider(), catalogOrigin }] });
    expect(parsed.providers[0]).toHaveProperty("catalogOrigin", catalogOrigin);
  });
  it("does not invent provenance for a legacy provider", () => {
    expect(parseGatewayConfig({ providers: [validProvider()] }).providers[0]).not.toHaveProperty(
      "catalogOrigin",
    );
  });
  it.each(["automatic", "", true, { origin: "discovered" }])(
    "refuses invalid supplied catalog provenance %j",
    (catalogOrigin) => {
      expect(() =>
        parseGatewayConfig({ providers: [{ ...validProvider(), catalogOrigin }] }),
      ).toThrow(ConfigInvalidError);
    },
  );
});

describe("exclusive native and shared reasoning owners", () => {
  it.each([
    { reasoningHistory: "required-with-tools" },
    { reasoningHistory: "current-turn" },
    { reasoningHistoryField: "reasoning" },
    { reasoningHistoryField: "reasoning_content" },
  ])("refuses mixed native policy %j", (shared) => {
    expect(() =>
      parseGatewayConfig(
        rawWithProvider((value) => ({
          ...value,
          reasoningContinuation: "required-with-tools",
          ...shared,
        })),
      ),
    ).toThrow(/cannot be combined/u);
  });
});

describe("isEgressOnlyConfigFile", () => {
  it.each([
    ['{"egress":{}}', true],
    ['{"egress":{},"providers":[]}', false],
    ['{"egress":"proxy"}', false],
    ["[]", false],
    ["not json", false],
  ])("answers %s with %s", (content, expected) => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-egress-only-"));
    try {
      const path = join(directory, "keiko.config.json");
      writeFileSync(path, content);
      expect(isEgressOnlyConfigFile(path)).toBe(expected);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
