import { describe, expect, it, vi } from "vitest";
import * as ownerPrivate from "./ownerPrivateStateFile.js";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __resetWorkspaceWalkCacheForTests,
  __workspaceWalkCacheEntryForTests,
  __workspaceWalkCacheSizeForTests,
  handleConfig,
  handleModels,
  handleVoiceCapability,
  handleWorkflows,
  handleWorkspace,
  handleEvidenceList,
  handleEvidenceDetail,
  isVoiceDictationCapable,
  isVoiceRealtimeCapable,
  workspaceErrorStatus,
  WORKSPACE_WALK_CACHE_MAX_ENTRIES,
  WORKSPACE_WALK_CACHE_TTL_MS,
} from "./read-handlers.js";
import * as keikoWorkspaceModule from "@oscharko-dev/keiko-workspace";
import { WORKSPACE_CODES } from "@oscharko-dev/keiko-workspace";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { DEFAULT_GROUNDING_LIMITS } from "@oscharko-dev/keiko-contracts/bff-wire";
import { createInMemoryUiStore } from "./store/index.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { STREAMING } from "./routes.js";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import {
  EvidenceReadError,
  EvidenceSchemaError,
  InvalidRunIdError,
  type EvidenceStore,
} from "@oscharko-dev/keiko-evidence";
import { probeVerifiedGatewayConfig } from "./_support.js";
import { selectEmbeddingModelId } from "./local-knowledge-handlers.js";

function ctx(path: string, params: Record<string, string> = {}): RouteContext {
  return {
    correlationId: undefined,
    req: {} as RouteContext["req"],
    res: {} as RouteContext["res"],
    params,
    url: new URL(`http://127.0.0.1${path}`),
  };
}

function asResult(outcome: RouteResult | typeof STREAMING): RouteResult {
  if (outcome === STREAMING) {
    throw new Error("expected a RouteResult, got STREAMING");
  }
  return outcome;
}

function emptyStore(): EvidenceStore {
  return { put: () => "", list: () => [], get: () => undefined, delete: () => undefined };
}

function redactTopSecret(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replaceAll("topsecret", "[REDACTED]");
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactTopSecret(entry));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = redactTopSecret(entry);
  }
  return out;
}

function createWorkspaceFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-ui-workspace-"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "topsecret",
      version: "1.0.0",
      devDependencies: { vitest: "^4.1.7" },
    }),
    "utf8",
  );
  writeFileSync(join(root, "src", "index.ts"), "export const x = 1;\n", "utf8");
  writeFileSync(join(root, "tests", "index.test.ts"), "it('ok', () => {});\n", "utf8");
  // Deliberately NOT realpath'd: a user selects the path the platform hands them, and on macOS
  // `os.tmpdir()` lives under the `/var` -> `/private/var` alias. Keeping the fixture lexical is
  // what proves an ordinary alias-reached project is still admitted rather than answered 403.
  return root;
}

// The workspace layer admits a root through realpath, so the detected root — the value every
// response reports and the key the walk cache uses — is the canonical one. Derive it from the
// production entry point instead of restating the platform alias rule as a second formula here.
function canonicalRootOf(dir: string): string {
  return keikoWorkspaceModule.detectWorkspace(dir).root;
}

function depsWith(overrides: Partial<UiHandlerDeps>): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: emptyStore(),
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    ...overrides,
  };
}

function depsWithRegisteredProject(
  root: string,
  overrides: Partial<UiHandlerDeps> = {},
): UiHandlerDeps {
  const store = createInMemoryUiStore();
  store.createProject(root);
  return depsWith({ store, ...overrides });
}

const SAMPLE_CONFIG: GatewayConfig = {
  providers: [
    {
      modelId: "example-chat-model",
      baseUrl: "https://api.example.com",
      apiKey: "example-test-token-1234567890",
      timeoutMs: 1000,
      maxRetries: 2,
      retryBaseDelayMs: 10,
    },
  ],
  circuitBreaker: { failureThreshold: 5, cooldownMs: 1000, halfOpenProbes: 1 },
  capabilities: [
    {
      id: "example-chat-model",
      kind: "chat",
      contextWindow: 8_192,
      maxOutputTokens: 1_024,
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "medium",
      latencyClass: "standard",
      throughputHint: "test fixture",
      preferredUseCases: ["UI tests"],
      knownLimitations: [],
      tokenAccounting: {
        source: "calibrated",
        counterId: "ui-test-provider-counter-v1",
        scaleMilli: 1_000,
        offsetTokens: 0,
      },
    },
  ],
};

describe("GET /api/config", () => {
  it("returns null config when none resolved", () => {
    const result = handleConfig(ctx("/api/config"), depsWith({}));
    expect(result.body).toMatchObject({ config: null, configPresent: false });
  });

  it("says that a model record is refused for its permissions, and only then", () => {
    const deps = depsWith({ config: SAMPLE_CONFIG, configPresent: true });
    expect(JSON.stringify(handleConfig(ctx("/api/config"), deps).body)).not.toContain(
      "modelMemoryRefused",
    );
    vi.spyOn(ownerPrivate, "hasRefusedModelFile").mockReturnValue(true);
    expect(handleConfig(ctx("/api/config"), deps).body).toMatchObject({
      config: { modelMemoryRefused: true },
    });
    vi.restoreAllMocks();
  });

  it("returns a safe config that never contains the apiKey or provider endpoint", () => {
    const result = handleConfig(
      ctx("/api/config"),
      depsWith({ config: SAMPLE_CONFIG, configPresent: true }),
    );
    const json = JSON.stringify(result.body);
    expect(json).not.toContain("example-test-token-1234567890");
    expect(json).not.toContain("https://api.example.com");
    expect(json).not.toContain("apiKey");
    expect(json).not.toContain("baseUrl");
    expect(result.body).toMatchObject({ configPresent: true });
  });

  it("redacts credential-shaped names in the unavailable model list", () => {
    const [working] = SAMPLE_CONFIG.providers;
    if (working === undefined) throw new Error("Missing sample provider");
    const config = {
      ...SAMPLE_CONFIG,
      modelsMissingCredentials: ["incomplete-chat", working.apiKey],
    };
    const result = handleConfig(ctx("/api/config"), depsWith({ config, configPresent: true }));
    expect(result.body).toMatchObject({
      config: { modelsMissingCredentials: ["incomplete-chat", expect.any(String)] },
    });
    expect(JSON.stringify(result.body)).not.toContain(working.apiKey);
  });

  it("returns effectiveGroundingLimits with defaults when no config is resolved", () => {
    const result = handleConfig(ctx("/api/config"), depsWith({}));
    const body = result.body as { effectiveGroundingLimits: typeof DEFAULT_GROUNDING_LIMITS };
    expect(body.effectiveGroundingLimits).toEqual(DEFAULT_GROUNDING_LIMITS);
  });

  it("returns effectiveGroundingLimits reflecting file config grounding block", () => {
    const configWithGrounding = {
      ...SAMPLE_CONFIG,
      grounding: { maxConnectedSources: 4, maxLocalKnowledgeSources: 4 },
    };
    const result = handleConfig(
      ctx("/api/config"),
      depsWith({ config: configWithGrounding, configPresent: true }),
    );
    const body = result.body as { effectiveGroundingLimits: { maxConnectedSources: number } };
    expect(body.effectiveGroundingLimits.maxConnectedSources).toBe(4);
  });
});

describe("GET /api/models", () => {
  // #4821: Settings → Models names the one embedding model in use. The expectation comes from the
  // resolver every pod, search and memory path binds, never a restated preference order.
  it("names the embedding model the shared resolver binds, and none without one", () => {
    const [chat] = SAMPLE_CONFIG.capabilities ?? [];
    const [chatProvider] = SAMPLE_CONFIG.providers;
    if (chat === undefined || chatProvider === undefined) throw new Error("fixture changed");
    type Capability = NonNullable<GatewayConfig["capabilities"]>[number];
    type Provider = GatewayConfig["providers"][number];
    const embeddingCapability = (id: string, costClass: "low" | "medium"): Capability => ({
      ...chat,
      id,
      kind: "embedding",
      toolCalling: false,
      structuredOutput: false,
      streaming: false,
      costClass,
    });
    const provider = (modelId: string): Provider => ({ ...chatProvider, modelId });
    const withEmbeddings: GatewayConfig = {
      ...SAMPLE_CONFIG,
      providers: [chatProvider, provider("embed-medium"), provider("embed-low")],
      capabilities: [
        chat,
        embeddingCapability("embed-medium", "medium"),
        embeddingCapability("embed-low", "low"),
      ],
    };
    const expected = selectEmbeddingModelId(withEmbeddings);
    expect(expected).toBeDefined();
    const body = handleModels(ctx("/api/models"), depsWith({ config: withEmbeddings }))
      .body as Record<string, unknown>;
    expect(body).toHaveProperty("embeddingModelId", expected);

    const chatOnly = handleModels(ctx("/api/models"), depsWith({ config: SAMPLE_CONFIG }))
      .body as Record<string, unknown>;
    expect(chatOnly).not.toHaveProperty("embeddingModelId");
  });

  it("retains checked readiness while a reload returns its local catalog synchronously", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T12:00:00.000Z"));
    try {
      const gatewayConfig = probeVerifiedGatewayConfig(SAMPLE_CONFIG);
      gatewayConfig.recordVerifiedCapability(
        "example-chat-model",
        { conversationReady: true },
        new Date().toISOString(),
      );
      vi.setSystemTime(new Date("2026-10-08T12:05:00.000Z"));
      const refreshGatewayCatalog = vi.fn();
      const result = handleModels(
        ctx("/api/models?refresh=1"),
        depsWith({ gatewayConfig, refreshGatewayCatalog }),
      );
      expect(result).toMatchObject({
        status: 200,
        body: { models: [{ id: "example-chat-model" }] },
      });
      const body = result.body as { models: Record<string, unknown>[] };
      expect(body.models[0]).toHaveProperty("conversationReady", true);
      expect(refreshGatewayCatalog).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // #3905 AC2: an expired successful observation used to collapse into the same absent
  // `conversationReady` as a model nobody probed. It still projects no readiness (unknown for
  // admission), but the wire now says it was ready once and needs a fresh check.
  it("distinguishes cached success, explicit failure and an unobserved configuration", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-08T12:00:00.000Z"));
    try {
      const gatewayConfig = probeVerifiedGatewayConfig(SAMPLE_CONFIG);
      gatewayConfig.clearVerifiedCapability("example-chat-model");
      const deps = depsWith({ gatewayConfig });
      const projected = (): Record<string, unknown> => {
        const body = handleModels(ctx("/api/models"), deps).body as {
          models: Record<string, unknown>[];
        };
        return body.models[0] ?? {};
      };

      // Never probed: unknown, and not stale either.
      expect(projected()).not.toHaveProperty("conversationReady");
      expect(projected()).not.toHaveProperty("conversationReadinessStale");

      gatewayConfig.recordVerifiedCapability(
        "example-chat-model",
        { conversationReady: true },
        new Date().toISOString(),
        gatewayConfig.generation(),
      );
      expect(projected()).toMatchObject({ conversationReady: true });
      expect(projected()).not.toHaveProperty("conversationReadinessStale");

      // Age alone never invalidates the startup result.
      vi.setSystemTime(new Date("2026-10-08T12:05:00.000Z"));
      expect(projected()).toHaveProperty("conversationReady", true);
      expect(projected()).not.toHaveProperty("conversationReadinessStale");

      // An observed failure is a statement, not staleness, however old it is.
      gatewayConfig.recordVerifiedCapability(
        "example-chat-model",
        { conversationReady: false },
        "2026-08-16T00:00:01.000Z",
        gatewayConfig.generation(),
      );
      expect(projected()).toMatchObject({ conversationReady: false });
      expect(projected()).not.toHaveProperty("conversationReadinessStale");

      // A configuration replacement invalidates the observation outright: unknown again.
      gatewayConfig.recordVerifiedCapability(
        "example-chat-model",
        { conversationReady: true },
        "2026-10-08T11:00:00.000Z",
        gatewayConfig.generation(),
      );
      expect(projected()).not.toHaveProperty("conversationReadinessStale");
      gatewayConfig.set(SAMPLE_CONFIG, true);
      expect(projected()).not.toHaveProperty("conversationReadinessStale");
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a requested background refresh and returns the existing catalog synchronously", () => {
    const refreshGatewayCatalog = vi.fn();
    const deps = depsWith({ config: SAMPLE_CONFIG, refreshGatewayCatalog });
    const result = handleModels(ctx("/api/models?refresh=1"), deps);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ models: [{ id: "example-chat-model" }] });
    expect(refreshGatewayCatalog).toHaveBeenCalledOnce();
    handleModels(ctx("/api/models"), deps);
    expect(refreshGatewayCatalog).toHaveBeenCalledOnce();
  });

  // Relocated pin (0.3.11 → 0.3.12): the invariant is unchanged — only a CURRENT-generation
  // observation may project readiness, and a config re-save structurally invalidates it. What
  // changed is the projection of "never probed": tri-state ABSENT instead of a hard false,
  // because collapsing unknown into not-ready emptied the UI's model picker after every process
  // restart until a manual probe plus reload (customer field incident). An OBSERVED not-ready
  // still projects false.
  it("projects unknown, true, false, then unknown as observations arrive and go stale", () => {
    const gatewayConfig = probeVerifiedGatewayConfig(SAMPLE_CONFIG);
    gatewayConfig.clearVerifiedCapability("example-chat-model");
    const deps = depsWith({ gatewayConfig });
    const projectedReady = (): boolean | undefined => {
      const result = handleModels(ctx("/api/models"), deps);
      const body = result.body as { models: { conversationReady?: boolean }[] };
      return body.models[0]?.conversationReady;
    };
    const projectedFieldPresent = (): boolean => {
      const result = handleModels(ctx("/api/models"), deps);
      const body = result.body as { models: Record<string, unknown>[] };
      return "conversationReady" in (body.models[0] ?? {});
    };

    // Never probed in this process: UNKNOWN — the field is absent, never a synthetic false.
    expect(projectedFieldPresent()).toBe(false);
    gatewayConfig.recordVerifiedCapability(
      "example-chat-model",
      { conversationReady: true },
      new Date().toISOString(),
      gatewayConfig.generation(),
    );
    expect(projectedReady()).toBe(true);

    // An OBSERVED not-ready projects an explicit false — tri-state, not fail-open.
    gatewayConfig.recordVerifiedCapability(
      "example-chat-model",
      { conversationReady: false },
      "2026-08-16T00:00:01.000Z",
      gatewayConfig.generation(),
    );
    expect(projectedReady()).toBe(false);
    expect(projectedFieldPresent()).toBe(true);

    // A config re-save bumps the generation: every observation is stale → back to UNKNOWN.
    gatewayConfig.set(SAMPLE_CONFIG, true);
    expect(projectedFieldPresent()).toBe(false);
  });

  it("returns only configured models", () => {
    const result = handleModels(
      ctx("/api/models"),
      depsWith({
        config: {
          ...SAMPLE_CONFIG,
          providers: [
            {
              modelId: "example-chat-model",
              baseUrl: "https://api.example.com",
              apiKey: "example-test-token-1234567890",
              timeoutMs: 1000,
              maxRetries: 2,
              retryBaseDelayMs: 10,
            },
          ],
        },
        configPresent: true,
      }),
    );
    const body = result.body as {
      models: { id: string; tokenAccounting?: { source: string; scaleMilli?: number } }[];
    };
    expect(body.models.map((model) => model.id)).toEqual(["example-chat-model"]);
    expect(body.models[0]?.tokenAccounting).toEqual({
      source: "calibrated",
      scaleMilli: 1_000,
      offsetTokens: 0,
    });
    expect(body.models[0]?.tokenAccounting).not.toHaveProperty("counterId");
  });

  it("returns runtime-declared configured models", () => {
    const result = handleModels(
      ctx("/api/models"),
      depsWith({ config: SAMPLE_CONFIG, configPresent: true }),
    );
    const body = result.body as { models: { id: string }[] };
    expect(body.models.map((model) => model.id)).toEqual(["example-chat-model"]);
  });

  it("returns no models when no config is resolved", () => {
    const result = handleModels(ctx("/api/models"), depsWith({}));
    const body = result.body as { models: unknown[] };
    expect(body.models).toEqual([]);
  });
});

// A configured STT-only voice provider shaped like the existing keiko-stt deployment (Issue #493).
const VOICE_STT_CONFIG: GatewayConfig = {
  providers: [
    {
      modelId: "keiko-stt",
      baseUrl: "https://keiko-stt.example.com",
      apiKey: "voice-secret-token-1234567890",
      timeoutMs: 1000,
      maxRetries: 2,
      retryBaseDelayMs: 10,
    },
  ],
  circuitBreaker: { failureThreshold: 5, cooldownMs: 1000, halfOpenProbes: 1 },
  capabilities: [
    {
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
      throughputHint: "azure foundry stt",
      preferredUseCases: ["Dictation"],
      knownLimitations: [],
    },
  ],
};

describe("GET /api/voice/capability", () => {
  it("reports unavailable (no-voice-provider) when no config is resolved (AC1)", () => {
    const result = handleVoiceCapability(ctx("/api/voice/capability"), depsWith({}));
    expect(result.body).toEqual({
      voice: {
        available: false,
        profile: "none",
        capabilities: { speechToText: false, speechOutput: false, realtimeVoice: false },
        transport: { websocketControl: false, webrtcMedia: false },
        // Issue #1557, ADR-0094 D2: the resolution always carries availableVoicePersonas (empty when
        // unavailable). The unavailable resolution offers no personas.
        availableVoicePersonas: [],
        reason: "no-voice-provider",
      },
    });
  });

  it("includes availableVoicePersonas (content-free) on every resolution (Issue #1557, AC3)", () => {
    const result = handleVoiceCapability(
      ctx("/api/voice/capability"),
      depsWith({ config: VOICE_STT_CONFIG, configPresent: true }),
    );
    const body = result.body as { voice: { availableVoicePersonas: readonly string[] } };
    // STT-only deployment: personas are OUTPUT voices, so none are available.
    expect(body.voice.availableVoicePersonas).toEqual([]);
  });

  it("reports dictation (speech-to-text) when keiko-stt is configured (AC2/AC6)", () => {
    const result = handleVoiceCapability(
      ctx("/api/voice/capability"),
      depsWith({ config: VOICE_STT_CONFIG, configPresent: true }),
    );
    const body = result.body as { voice: { available: boolean; profile: string } };
    expect(body.voice.available).toBe(true);
    expect(body.voice.profile).toBe("speech-to-text");
  });

  it("does not advertise WebRTC for a legacy Realtime config without transcription deployment", () => {
    const config = {
      ...VOICE_STT_CONFIG,
      capabilities: VOICE_STT_CONFIG.capabilities?.map((capability) => ({
        ...capability,
        supportsRealtimeVoice: true,
        supportsSpeechOutput: true,
        supportedVoicePersonas: ["neutral" as const],
      })),
    };
    const result = handleVoiceCapability(
      ctx("/api/voice/capability"),
      depsWith({ config, configPresent: true }),
    );
    const body = result.body as {
      voice: { capabilities: { realtimeVoice: boolean }; transport: { webrtcMedia: boolean } };
    };

    expect(body.voice.capabilities.realtimeVoice).toBe(false);
    expect(body.voice.transport.webrtcMedia).toBe(false);
  });

  it("never returns the provider base URL, credential, or model id (AC4/AC5)", () => {
    const result = handleVoiceCapability(
      ctx("/api/voice/capability"),
      depsWith({ config: VOICE_STT_CONFIG, configPresent: true }),
    );
    const json = JSON.stringify(result.body);
    expect(json).not.toContain("voice-secret-token-1234567890");
    expect(json).not.toContain("https://keiko-stt.example.com");
    expect(json).not.toContain("keiko-stt");
    expect(json).not.toContain("apiKey");
    expect(json).not.toContain("baseUrl");
  });

  it("reports policy-disabled when KEIKO_VOICE_DISABLED is set, even with a provider", () => {
    const result = handleVoiceCapability(
      ctx("/api/voice/capability"),
      depsWith({
        config: VOICE_STT_CONFIG,
        configPresent: true,
        env: { KEIKO_VOICE_DISABLED: "1" },
      }),
    );
    const body = result.body as { voice: { available: boolean; reason: string } };
    expect(body.voice.available).toBe(false);
    expect(body.voice.reason).toBe("policy-disabled");
  });
});

describe("isVoiceDictationCapable (Issue #495 — Permissions-Policy microphone scoping)", () => {
  it("is false when no config is resolved", () => {
    expect(isVoiceDictationCapable(depsWith({}))).toBe(false);
  });

  it("is false when only a chat provider is configured (no speech-to-text)", () => {
    expect(isVoiceDictationCapable(depsWith({ config: SAMPLE_CONFIG, configPresent: true }))).toBe(
      false,
    );
  });

  it("is true when a speech-to-text voice provider is configured", () => {
    expect(
      isVoiceDictationCapable(depsWith({ config: VOICE_STT_CONFIG, configPresent: true })),
    ).toBe(true);
  });

  it("is false when voice is disabled by policy, even with a voice provider", () => {
    expect(
      isVoiceDictationCapable(
        depsWith({
          config: VOICE_STT_CONFIG,
          configPresent: true,
          env: { KEIKO_VOICE_DISABLED: "1" },
        }),
      ),
    ).toBe(false);
  });
});

// A full-realtime voice provider (advertises realtime voice), the only profile that may open the
// WebSocket control plane (Issue #497).
const VOICE_REALTIME_CONFIG: GatewayConfig = {
  ...VOICE_STT_CONFIG,
  capabilities: (VOICE_STT_CONFIG.capabilities ?? []).map((capability) => ({
    ...capability,
    supportsRealtimeVoice: true,
    realtimeTranscriptionModel: "configured-realtime-transcription",
  })),
};

describe("isVoiceRealtimeCapable (Issue #497 — WebSocket control-plane + microphone gate)", () => {
  it("is false when no config is resolved", () => {
    expect(isVoiceRealtimeCapable(depsWith({}))).toBe(false);
  });

  it("is false for a chat-only deployment", () => {
    expect(isVoiceRealtimeCapable(depsWith({ config: SAMPLE_CONFIG, configPresent: true }))).toBe(
      false,
    );
  });

  it("is false for an STT-only deployment (dictation, not full realtime)", () => {
    expect(
      isVoiceRealtimeCapable(depsWith({ config: VOICE_STT_CONFIG, configPresent: true })),
    ).toBe(false);
  });

  it("is true for a full-realtime voice deployment", () => {
    expect(
      isVoiceRealtimeCapable(depsWith({ config: VOICE_REALTIME_CONFIG, configPresent: true })),
    ).toBe(true);
  });

  it("is false when a realtime deployment omits its provider-specific transcription alias", () => {
    const config = {
      ...VOICE_REALTIME_CONFIG,
      capabilities: VOICE_REALTIME_CONFIG.capabilities?.map((capability) => ({
        ...capability,
        realtimeTranscriptionModel: undefined,
      })),
    };

    expect(isVoiceRealtimeCapable(depsWith({ config, configPresent: true }))).toBe(false);
  });

  it("is false when voice is disabled by policy, even when realtime-capable", () => {
    expect(
      isVoiceRealtimeCapable(
        depsWith({
          config: VOICE_REALTIME_CONFIG,
          configPresent: true,
          env: { KEIKO_VOICE_DISABLED: "1" },
        }),
      ),
    ).toBe(false);
  });
});

describe("GET /api/workflows", () => {
  it("returns both descriptors and the explain-plan inputs", () => {
    const result = handleWorkflows();
    const body = result.body as {
      descriptors: { workflowId: string }[];
      explainPlan: { inputs: { name: string; required: boolean }[] };
    };
    expect(body.descriptors.map((d) => d.workflowId)).toEqual([
      "unit-test-generation",
      "bug-investigation",
    ]);
    expect(body.explainPlan.inputs[0]).toMatchObject({ name: "filePath", required: true });
    expect(body.explainPlan.inputs[1]).toMatchObject({ name: "question", required: false });
  });

  it("exposes a verify synth entry with workspaceRoot required and targetFiles optional", () => {
    const result = handleWorkflows();
    const body = result.body as {
      verify: {
        inputs: { name: string; type: string; required: boolean }[];
        defaultLimits: Record<string, unknown>;
      };
    };
    expect(body.verify.inputs).toHaveLength(2);
    expect(body.verify.inputs[0]).toMatchObject({
      name: "workspaceRoot",
      type: "string",
      required: true,
    });
    expect(body.verify.inputs[1]).toMatchObject({
      name: "targetFiles",
      type: "string[]",
      required: false,
    });
    expect(body.verify.defaultLimits).toEqual(expect.any(Object));
  });
});

describe("GET /api/workspace — walk cache (KEIKO-0253)", () => {
  it("reuses the previous walk within the TTL window instead of re-walking the tree", async () => {
    __resetWorkspaceWalkCacheForTests();
    const root = createWorkspaceFixture();
    try {
      const deps = depsWithRegisteredProject(root);
      const cacheKey = canonicalRootOf(root);
      await handleWorkspace(ctx(`/api/workspace?dir=${encodeURIComponent(root)}`), deps);
      // Cache populated after the first call.
      expect(__workspaceWalkCacheSizeForTests()).toBe(1);
      const firstWalk = __workspaceWalkCacheEntryForTests(cacheKey);
      expect(firstWalk).toBeDefined();
      await handleWorkspace(ctx(`/api/workspace?dir=${encodeURIComponent(root)}`), deps);
      // The second call must not repopulate the cache with a new walk — its cached entry stays
      // referentially identical, which is only true when the fs walk was skipped.
      const secondWalk = __workspaceWalkCacheEntryForTests(cacheKey);
      expect(secondWalk).toBe(firstWalk);
      expect(__workspaceWalkCacheSizeForTests()).toBe(1);
    } finally {
      __resetWorkspaceWalkCacheForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-walks the tree once the TTL window has elapsed", async () => {
    __resetWorkspaceWalkCacheForTests();
    const root = createWorkspaceFixture();
    const walkSpy = vi.spyOn(keikoWorkspaceModule, "discoverWithStatsAsync");
    let clock = 1_700_000_000_000;
    const now = (): number => clock;
    try {
      const deps = depsWithRegisteredProject(root);
      await handleWorkspace(ctx(`/api/workspace?dir=${encodeURIComponent(root)}`), deps, now);
      expect(walkSpy).toHaveBeenCalledTimes(1);
      // Cross the TTL boundary: the entry stored at `clock` expires at `clock + TTL`, so landing
      // one millisecond past that must be treated as expired, never reused.
      clock += WORKSPACE_WALK_CACHE_TTL_MS + 1;
      await handleWorkspace(ctx(`/api/workspace?dir=${encodeURIComponent(root)}`), deps, now);
      expect(walkSpy).toHaveBeenCalledTimes(2);
      // The cache still holds exactly one entry for this root — the stale one was replaced, not
      // appended alongside it.
      expect(__workspaceWalkCacheSizeForTests()).toBe(1);
    } finally {
      walkSpy.mockRestore();
      __resetWorkspaceWalkCacheForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never lets the cache grow past WORKSPACE_WALK_CACHE_MAX_ENTRIES distinct roots", async () => {
    __resetWorkspaceWalkCacheForTests();
    const roots: string[] = [];
    try {
      const extraRoots = 8;
      // One store registers every root: the subject is the walk cache, and each fresh store
      // replays the whole migration chain (#4287).
      const store = createInMemoryUiStore();
      const deps = depsWith({ store });
      for (let i = 0; i < WORKSPACE_WALK_CACHE_MAX_ENTRIES + extraRoots; i += 1) {
        const root = createWorkspaceFixture();
        roots.push(root);
        store.createProject(root);
        await handleWorkspace(ctx(`/api/workspace?dir=${encodeURIComponent(root)}`), deps);
        expect(__workspaceWalkCacheSizeForTests()).toBeLessThanOrEqual(
          WORKSPACE_WALK_CACHE_MAX_ENTRIES,
        );
      }
      expect(__workspaceWalkCacheSizeForTests()).toBeLessThanOrEqual(
        WORKSPACE_WALK_CACHE_MAX_ENTRIES,
      );
    } finally {
      __resetWorkspaceWalkCacheForTests();
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent cache misses into one asynchronous workspace walk", async () => {
    __resetWorkspaceWalkCacheForTests();
    const root = createWorkspaceFixture();
    const walkSpy = vi.spyOn(keikoWorkspaceModule, "discoverWithStatsAsync");
    try {
      const deps = depsWithRegisteredProject(root);
      const [first, second] = await Promise.all([
        handleWorkspace(ctx(`/api/workspace?dir=${encodeURIComponent(root)}`), deps),
        handleWorkspace(ctx(`/api/workspace?dir=${encodeURIComponent(root)}`), deps),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(walkSpy).toHaveBeenCalledTimes(1);
    } finally {
      walkSpy.mockRestore();
      __resetWorkspaceWalkCacheForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("GET /api/workspace", () => {
  it("returns a workspace summary and redacts the response body", async () => {
    const root = createWorkspaceFixture();
    try {
      const result = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(root)}`),
        depsWithRegisteredProject(root, { redactor: redactTopSecret }),
      );
      expect(result.status).toBe(200);
      const body = result.body as {
        summary: {
          root: string;
          name: string;
          context?: { entries: { path: string; excerpt: string }[] };
        };
      };
      // The summary is the client-facing projection, so it reports the path the caller registered
      // — the value a client may hand straight back as `dir` — not the canonical root that only
      // filesystem effects bind to.
      expect(body.summary.root).toBe(root);
      expect(body.summary.name).toBe("[REDACTED]");
      expect(body.summary.context).toBeUndefined();
      expect(JSON.stringify(result.body)).not.toContain("topsecret");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A user registers the path the platform handed them, which routinely differs from its realpath:
  // macOS resolves `/var` and `/tmp` under `/private`, and any project reached through a symlinked
  // parent behaves the same on every platform. The symlink here is explicit so the case is
  // falsifiable on Linux too, where `os.tmpdir()` is usually not aliased and the assertion would
  // otherwise be inert exactly where CI runs it.
  it("keeps the registered identity for a project reached through a symlinked root", async () => {
    const real = createWorkspaceFixture();
    const alias = `${real}-alias`;
    symlinkSync(real, alias, "dir");
    try {
      const deps = depsWithRegisteredProject(alias);
      // Guard against a silently inert case: the aliased root MUST differ from its canonical form,
      // otherwise the assertions below prove nothing about the two identities.
      expect(canonicalRootOf(alias)).not.toBe(alias);
      const result = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(alias)}`),
        deps,
      );
      expect(result.status).toBe(200);
      const body = result.body as { summary: { root: string } };
      expect(body.summary.root).toBe(alias);
      // The identity the response reports has to survive a round trip: a client that hands
      // `summary.root` straight back as `dir` must still be a registered project, which the
      // canonical root never is.
      const echoed = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(body.summary.root)}`),
        deps,
      );
      expect(echoed.status).toBe(200);
    } finally {
      rmSync(alias, { force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });

  it("includes a context pack when task or budget is provided", async () => {
    const root = createWorkspaceFixture();
    try {
      const result = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(root)}&task=src/index.ts&budget=128`),
        depsWithRegisteredProject(root, { redactor: redactTopSecret }),
      );
      expect(result.status).toBe(200);
      const body = result.body as {
        summary: {
          context: {
            budgetBytes: number;
            entries: { path: string; selectionReason: string }[];
            droppedForBudget: number;
          };
        };
      };
      expect(body.summary.context).toBeDefined();
      expect(body.summary.context.entries.length).toBeGreaterThan(0);
      expect(body.summary.context.budgetBytes).toBe(128);
      expect(body.summary.context.entries[0]?.selectionReason).toBe("entrypoint");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["0", "00", "1.5", "+1", "１２", "9007199254740992"])(
    "rejects invalid or unsafe budget syntax: %s",
    async (budget) => {
      const result = await handleWorkspace(
        ctx(`/api/workspace?budget=${encodeURIComponent(budget)}`),
        depsWith({}),
      );
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ error: { code: "BAD_REQUEST" } });
    },
  );

  it("requires an explicit workspace dir", async () => {
    const result = await handleWorkspace(ctx("/api/workspace"), depsWith({}));
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("rejects workspace reads for unregistered projects", async () => {
    const root = createWorkspaceFixture();
    try {
      const result = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(root)}`),
        depsWith({}),
      );
      expect(result.status).toBe(403);
      expect(result.body).toMatchObject({ error: { code: "WORKSPACE_NOT_REGISTERED" } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects non-local workspace path forms with BAD_REQUEST", async () => {
    const result = await handleWorkspace(
      ctx("/api/workspace?dir=https%3A%2F%2Fexample.test"),
      depsWith({}),
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("surfaces safe workspace errors for missing workspaces", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-ui-missing-"));
    try {
      const deps = depsWithRegisteredProject(root);
      rmSync(root, { recursive: true, force: true });
      const result = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(root)}`),
        deps,
      );
      expect(result.status).toBe(404);
      expect(result.body).toMatchObject({
        error: {
          code: "WORKSPACE_NOT_FOUND",
          message: "The workspace could not be found.",
        },
      });
      expect(JSON.stringify(result.body)).not.toContain(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a registered nested directory inside a parent workspace", async () => {
    const root = createWorkspaceFixture();
    const nested = join(root, "nested");
    mkdirSync(nested, { recursive: true });
    try {
      const result = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(nested)}`),
        depsWithRegisteredProject(nested),
      );
      expect(result.status).toBe(403);
      expect(result.body).toMatchObject({
        error: {
          code: "WORKSPACE_NOT_REGISTERED",
          message: "The workspace directory is not a registered project.",
        },
      });
      expect(JSON.stringify(result.body)).not.toContain(root);
      expect(JSON.stringify(result.body)).not.toContain("context");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Registration is a structural path check, so a user can register a directory that sits under an
  // always-denied segment. Root admission — not the registration record — decides that case, and it
  // must answer PATH_DENIED instead of summarizing the tree.
  it("denies a registered root that lives under an always-denied segment", async () => {
    const root = createWorkspaceFixture();
    const denied = join(root, "node_modules");
    mkdirSync(denied, { recursive: true });
    try {
      const result = await handleWorkspace(
        ctx(`/api/workspace?dir=${encodeURIComponent(denied)}`),
        depsWithRegisteredProject(denied),
      );
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({
        error: {
          code: "WORKSPACE_PATH_DENIED",
          message: "The workspace path is denied by policy.",
        },
      });
      expect(JSON.stringify(result.body)).not.toContain(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("workspaceErrorStatus", () => {
  it("maps NOT_FOUND to 404", () => {
    expect(workspaceErrorStatus(WORKSPACE_CODES.NOT_FOUND)).toBe(404);
  });

  it("maps FILE_TOO_LARGE and READ_FAILED to 422", () => {
    expect(workspaceErrorStatus(WORKSPACE_CODES.FILE_TOO_LARGE)).toBe(422);
    expect(workspaceErrorStatus(WORKSPACE_CODES.READ_FAILED)).toBe(422);
  });

  it("falls back to 400 for every other workspace error code", () => {
    expect(workspaceErrorStatus(WORKSPACE_CODES.PATH_ESCAPE)).toBe(400);
    expect(workspaceErrorStatus(WORKSPACE_CODES.PATH_DENIED)).toBe(400);
    expect(workspaceErrorStatus(WORKSPACE_CODES.REPO_SEARCH_INVALID_QUERY)).toBe(400);
  });
});

describe("GET /api/evidence", () => {
  function runIdOf(json: string): string {
    const parsed = JSON.parse(json) as { run: { runId: string } };
    return parsed.run.runId;
  }

  function storeFrom(entries: readonly string[]): EvidenceStore {
    const map = new Map(entries.map((json) => [runIdOf(json), json]));
    return {
      put: () => "",
      list: () => [...map.keys()].sort(),
      get: (runId) => map.get(runId),
      delete: () => undefined,
    };
  }

  function manifestJson(
    runId: string,
    taskType: string,
    outcome: string,
    startedAt: number,
    modelId = "m",
    workspaceRoot?: string,
  ): string {
    return JSON.stringify({
      evidenceSchemaVersion: "1",
      run: {
        runId,
        fingerprint: "fp",
        harnessVersion: "0.1.5",
        taskType,
        outcome,
        startedAt,
        finishedAt: startedAt + 100,
        durationMs: 100,
      },
      model: { modelId, costClass: "low" },
      usageTotals: { promptTokens: 0, completionTokens: 0, requestCount: 0, totalLatencyMs: 0 },
      ...(workspaceRoot === undefined
        ? {}
        : {
            context: {
              workspaceRoot,
              totalCandidates: 0,
              usedBytes: 0,
              budgetBytes: 0,
              droppedForBudget: 0,
              entries: [],
            },
          }),
      stateTransitions: [],
      toolCalls: [],
      commandExecutions: [],
    });
  }

  it("returns every entry when no filter is given", () => {
    const store = storeFrom([
      manifestJson("run-a", "generate-unit-tests", "completed", Date.parse("2026-05-01T10:00:00Z")),
      manifestJson("run-b", "investigate-bug", "failed", Date.parse("2026-05-02T10:00:00Z")),
    ]);
    const result = handleEvidenceList(ctx("/api/evidence"), depsWith({ evidenceStore: store }));
    expect((result.body as { entries: unknown[] }).entries).toHaveLength(2);
  });

  it.each([
    ["outcome=failed", "run-b"],
    ["workflow=generate-unit-tests", "run-a"],
    ["date=2026-05-02", "run-b"],
  ])("filters evidence by %s", (query, expectedRunId) => {
    const store = storeFrom([
      manifestJson("run-a", "generate-unit-tests", "completed", Date.parse("2026-05-01T10:00:00Z")),
      manifestJson("run-b", "investigate-bug", "failed", Date.parse("2026-05-02T10:00:00Z")),
    ]);
    const result = handleEvidenceList(
      ctx(`/api/evidence?${query}`),
      depsWith({ evidenceStore: store }),
    );
    const entries = (result.body as { entries: { runId: string }[] }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.runId).toBe(expectedRunId);
  });

  it("still serves the healthy runs when one stored manifest is unreadable", () => {
    // The ledger is the product's primary governance surface; one foreign file in the evidence
    // directory must not turn it into an empty page or an opaque 500 (KEIKO-0106).
    const store = storeFrom([
      manifestJson("run-a", "generate-unit-tests", "completed", Date.parse("2026-05-01T10:00:00Z")),
      manifestJson("run-b", "investigate-bug", "failed", Date.parse("2026-05-02T10:00:00Z")),
    ]);
    const withBadEntry: EvidenceStore = {
      ...store,
      list: () => ["run-a", "run-b", "run-legacy"],
      get: (runId) =>
        runId === "run-legacy" ? JSON.stringify({ evidenceSchemaVersion: "2" }) : store.get(runId),
    };
    const result = handleEvidenceList(
      ctx("/api/evidence"),
      depsWith({ evidenceStore: withBadEntry }),
    );
    expect(result.status).toBe(200);
    const entries = (result.body as { entries: { runId: string }[] }).entries;
    expect(entries.map((entry) => entry.runId)).toEqual(["run-a", "run-b"]);
  });

  it.each([
    ["EvidenceReadError", new EvidenceReadError("store I/O failure"), "EVIDENCE_READ"],
    ["EvidenceSchemaError", new EvidenceSchemaError("unsupported version", "9"), "EVIDENCE_SCHEMA"],
  ])(
    "maps an unexpected %s from the store itself to a 422, as defense in depth",
    (_label, thrown, code) => {
      // listEvidence already skips a single bad MANIFEST (the case above): this proves the
      // route's OWN mapping fires for a fault listEvidence's per-entry skip does not cover — an
      // error the store itself raises (e.g. a directory-listing I/O failure), matching what the
      // sibling handleEvidenceDetail already guarantees.
      const failingStore: EvidenceStore = {
        put: () => "",
        list: () => {
          throw thrown;
        },
        get: () => undefined,
        delete: () => undefined,
      };
      const result = handleEvidenceList(
        ctx("/api/evidence"),
        depsWith({ evidenceStore: failingStore }),
      );
      expect(result.status).toBe(422);
      expect(result.body).toMatchObject({ error: { code } });
    },
  );

  it("never echoes the underlying fs error's absolute path back to the client", () => {
    // EvidenceReadError wraps whatever the real fs call raised (e.g. store.ts's getManifest:
    // "cannot read evidence manifest: " + error.message), and a raw EACCES/ENOENT message quotes
    // the path it failed on — .keiko/evidence's absolute location must never leave the server.
    const secretPath = "/Users/realuser/secret-workspace/.keiko/evidence/run-x.json";
    const leaking = (): never => {
      throw new EvidenceReadError(`cannot read evidence manifest: EACCES, open '${secretPath}'`);
    };
    const failingStore: EvidenceStore = {
      put: () => "",
      list: leaking,
      get: leaking,
      delete: () => undefined,
    };
    const listResult = handleEvidenceList(
      ctx("/api/evidence"),
      depsWith({ evidenceStore: failingStore }),
    );
    expect(listResult.status).toBe(422);
    expect(JSON.stringify(listResult.body)).not.toContain(secretPath);

    const detailResult = handleEvidenceDetail(
      ctx("/api/evidence/run-x", { runId: "run-x" }),
      depsWith({ evidenceStore: failingStore }),
    );
    expect(detailResult.status).toBe(422);
    expect(JSON.stringify(detailResult.body)).not.toContain(secretPath);
  });

  it("filters by model and workspace metadata", () => {
    const store = storeFrom([
      manifestJson(
        "run-a",
        "generate-unit-tests",
        "completed",
        Date.parse("2026-05-01T10:00:00Z"),
        "model-a",
        "/workspaces/customer-a",
      ),
      manifestJson(
        "run-b",
        "investigate-bug",
        "completed",
        Date.parse("2026-05-02T10:00:00Z"),
        "model-b",
        "/workspaces/customer-b",
      ),
    ]);
    const result = handleEvidenceList(
      ctx("/api/evidence?model=model-b&workspace=customer-b"),
      depsWith({ evidenceStore: store }),
    );
    const entries = (result.body as { entries: { runId: string; modelId: string }[] }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ runId: "run-b", modelId: "model-b" });
  });
});

describe("GET /api/evidence/:runId", () => {
  it("rejects an invalid runId with 400", () => {
    const result = handleEvidenceDetail(
      ctx("/api/evidence/..%2f", { runId: "../etc" }),
      depsWith({}),
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("returns 404 when the manifest is absent", () => {
    const result = handleEvidenceDetail(
      ctx("/api/evidence/run-x", { runId: "run-x" }),
      depsWith({}),
    );
    expect(result.status).toBe(404);
  });

  it("returns 422 on a schema error with a safe message", () => {
    const store: EvidenceStore = {
      put: () => "",
      list: () => ["run-x"],
      get: () => {
        throw new EvidenceSchemaError("manifest schema version mismatch", "0");
      },
      delete: () => undefined,
    };
    const result = handleEvidenceDetail(
      ctx("/api/evidence/run-x", { runId: "run-x" }),
      depsWith({ evidenceStore: store }),
    );
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ error: { code: "EVIDENCE_SCHEMA" } });
  });

  it("returns 422 on a read error", () => {
    const store: EvidenceStore = {
      put: () => "",
      list: () => ["run-x"],
      get: () => {
        throw new EvidenceReadError("manifest could not be read");
      },
      delete: () => undefined,
    };
    const result = handleEvidenceDetail(
      ctx("/api/evidence/run-x", { runId: "run-x" }),
      depsWith({ evidenceStore: store }),
    );
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ error: { code: "EVIDENCE_READ" } });
  });

  it("maps an over-long runId to 400 with no filesystem path leaked (#622)", () => {
    const store: EvidenceStore = {
      put: () => "",
      list: () => [],
      get: () => {
        throw new InvalidRunIdError("runId produces a filename that exceeds the filesystem limit");
      },
      delete: () => undefined,
    };
    const result = handleEvidenceDetail(
      ctx("/api/evidence/run-x", { runId: "run-x" }),
      depsWith({ evidenceStore: store }),
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "BAD_REQUEST" } });
    const message = (result.body as { error: { message: string } }).error.message;
    expect(message).not.toMatch(/[/\\]/);
  });

  it("serves a present manifest as-is", () => {
    const json = JSON.stringify({
      evidenceSchemaVersion: "1",
      run: {
        runId: "run-x",
        fingerprint: "fp",
        harnessVersion: "0.1.5",
        taskType: "explain-plan",
        outcome: "completed",
        startedAt: 1,
        finishedAt: 2,
        durationMs: 1,
      },
      model: { modelId: "m", costClass: "unknown" },
      usageTotals: {
        promptTokens: 0,
        completionTokens: 0,
        requestCount: 0,
        totalLatencyMs: 0,
      },
      stateTransitions: [],
      toolCalls: [],
      commandExecutions: [],
    });
    const store: EvidenceStore = {
      put: () => "",
      list: () => ["run-x"],
      get: (runId) => (runId === "run-x" ? json : undefined),
      delete: () => undefined,
    };
    const result = asResult(
      handleEvidenceDetail(
        ctx("/api/evidence/run-x", { runId: "run-x" }),
        depsWith({ evidenceStore: store }),
      ),
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ manifest: { evidenceSchemaVersion: "1" } });
  });
});
