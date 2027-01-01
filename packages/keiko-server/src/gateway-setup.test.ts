import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerResponse, type IncomingMessage } from "node:http";
import { activityLogEventRegistration } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { codingWorkbenchModelEligibility } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { deriveContextProfileFromCapability } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import type { GatewaySetupEmbeddingChangeResponse } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import { FigmaConnectorError } from "./qualityIntelligence/figma/figmaConnectorErrors.js";
import {
  currentConversationReadinessObservation,
  currentGatewayConfig,
  currentContextProfileForModel,
} from "./deps.js";
import { readChatContextStatus } from "./chat-context-status.js";
import { modelWindowAwareBudget } from "./grounded-qa.js";
import { buildUiHandlerDeps as createUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { gatewaySetupTargetClass } from "./gateway-setup.js";
import { admitCodingRunModel } from "./coding-sidecar-gateway.js";
import { CodingRuntimeLaunchRejectedError } from "./coding-runtime/launchFailure.js";
import {
  captureConversationReadinessAdmission,
  validateConversationReadinessAdmission,
} from "./conversation-readiness-admission.js";
import { openProviderCredentialVault, providerSecretRef } from "./credentialVault.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  ERROR_CODES,
  assumedChatCapability,
  createDefaultChatCapability,
  parseGatewayConfig,
  resolveCodingSafeSidecarGatewayProfile,
  resolveVoiceCapability,
  toolCallingConfigurationFingerprint,
} from "@oscharko-dev/keiko-model-gateway";
import type {
  GatewayConfig,
  LiteLLMRerankRequest,
  ModelCapability,
  ModelProviderConfig,
  RerankOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import {
  admitChatSmokeCandidates,
  candidateSmokeDeadlineMs,
  handleApplyGatewayVerifiedCapabilities,
  handleGatewaySetup,
  defaultGatewayEmbeddingProbe,
  CHAT_SMOKE_ROUND_DEADLINE_MS,
  DISCOVERED_MODEL_SMOKE_TIMEOUT_MS,
  MAX_DISCOVERED_MODELS,
  isExplicitlyNonChatModel,
  modelIdFromDiscoveryItem,
  normalizeDiscoveryPayload,
  normalizeDiscoveryPayloadForSetup,
  parseModelDiscovery,
  rawConfigFromCurrent,
  smokeTestCandidates,
  stripTrailingSlashes,
} from "./gateway-setup.js";
import {
  QUALIFICATION_SPEND_BUDGET_USD_ENV,
  QUALIFICATION_SPEND_LEDGER_PATH_ENV,
} from "./gateway-spend-budget.js";
import { MODEL_ACTIVATION_FILE, createModelActivationMemory } from "./model-activation-memory.js";
import { selectEmbeddingModelId } from "./local-knowledge-handlers.js";
import {
  EXPLICIT_CHECK_TIMEOUT_FLOOR_MS,
  probeProvider,
  runGatewayReadiness,
  stopConfiguredConversationReadiness,
} from "./gateway-readiness.js";
import { recommendQiModelPolicy } from "./qualityIntelligence/modelSelection.js";
import type { RouteContext } from "./routes.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const tmpDirs: string[] = [];
const handlerDeps: UiHandlerDeps[] = [];

function buildUiHandlerDeps(
  options: Parameters<typeof createUiHandlerDeps>[0],
): ReturnType<typeof createUiHandlerDeps> {
  // Smoke-only unit fixtures do not leave optional metadata enrichment doing real network I/O.
  // Tests of the actual discovery transport use the real tester or inject discovery explicitly.
  const isolatedOptions =
    options.gatewaySetupTester !== undefined && options.gatewayModelDiscovery === undefined
      ? {
          ...options,
          gatewayModelDiscovery: (): Promise<readonly string[]> =>
            Promise.reject(new Error("Fixture has no discovery endpoint")),
        }
      : options;
  const deps = createUiHandlerDeps(isolatedOptions);
  handlerDeps.push(deps);
  return deps;
}

// Issue #1320: pin both local vaults (provider credentials + Figma PAT) to the explicit env-key tier
// so tests never touch the real macOS keychain — deterministic, side-effect-free, and identical on
// CI (Linux keyfile tier) and developer machines. The values are throwaway 32-byte base64 keys.
const VAULT_ENV: Readonly<Record<string, string>> = {
  KEIKO_PROVIDER_CREDENTIALS_KEY: Buffer.alloc(32, 0x21).toString("base64"),
  KEIKO_FIGMA_KEY: Buffer.alloc(32, 0x42).toString("base64"),
};
const MOCK_FETCH_EGRESS_ENV: Readonly<Record<string, string>> = {
  ...VAULT_ENV,
  KEIKO_ALLOW_PRIVATE_EGRESS: "1",
};
const VOICE_STRING_SETUP_FIELDS = [
  "voiceBaseUrl",
  "voiceApiKey",
  "voiceApiKeyHeaderName",
  "voiceModelId",
  "voiceSpeechToTextModelId",
  "voiceRealtimeModelId",
  "voiceRealtimeTranscriptionModelId",
  "voiceSpeechOutputModelId",
  "voiceOutputVoiceId",
  "voiceProviderLocality",
] as const;
const INVALID_VOICE_STRING_VALUES: readonly unknown[] = [null, 42, {}, []];
const INVALID_VOICE_STRING_CASES = VOICE_STRING_SETUP_FIELDS.flatMap((field) =>
  INVALID_VOICE_STRING_VALUES.map((value) => ({ field, value })),
);

afterEach(async () => {
  // The graph's own dispose stops everything it started, including the background catalog check a
  // saved configuration schedules. Stopping only the conversation readiness left that check running
  // into the next test, where it read that test's fetch stub and logged its own metadata outcome.
  await Promise.all(
    handlerDeps.splice(0).map(async (deps) => {
      if (deps.dispose === undefined) await stopConfiguredConversationReadiness(deps);
      else await deps.dispose();
    }),
  );
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(realpathSync(tmpdir()), prefix));
  tmpDirs.push(dir);
  return dir;
}

function ctx(body: unknown, correlationId?: string): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.complete = true;
  return {
    req,
    res: new ServerResponse(req),
    params: {},
    url: new URL("http://127.0.0.1/api/gateway/setup"),
    correlationId,
  };
}

function fetchInputUrl(url: Parameters<typeof fetch>[0]): string {
  if (typeof url === "string") return url;
  return url instanceof URL ? url.href : url.url;
}

function requestModel(init: RequestInit | undefined): string | undefined {
  const raw = init?.body ?? "{}";
  if (typeof raw !== "string") throw new TypeError("expected JSON string request body");
  return (JSON.parse(raw) as { model?: string }).model;
}

const NON_CONVERSATION_DEPLOYMENTS = new Set(["Mistral-Large-3", "text-embedding-3-large"]);

function nonConversationRejection(modelId: string | undefined): Promise<Response> | undefined {
  if (!NON_CONVERSATION_DEPLOYMENTS.has(modelId ?? "")) return undefined;
  return Promise.resolve(
    new Response(JSON.stringify({ error: { message: "not Keiko conversation compatible" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    }),
  );
}

// Shared stub for the setup-time embedding probe: in a hermetic test the endpoint answers, so
// every declared embedding candidate is admitted. One constant instead of ~100 identical closures.
const PASSTHROUGH_EMBEDDING_PROBE = (
  _config: GatewayConfig,
  ids: readonly string[],
): Promise<readonly string[]> => Promise.resolve(ids);

// Shared stub: a gateway answers /embeddings even for a model that rejects chat. Extracted so the
// individual fetch stubs stay within the complexity bar.
function fakeEmbeddingProbeResponse(
  url: Parameters<typeof fetch>[0],
): Promise<Response> | undefined {
  if (!fetchInputUrl(url).includes("/embeddings")) return undefined;
  return Promise.resolve(
    new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
}

function fakeAzureNonChatResponse(
  url: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): Promise<Response> | undefined {
  if (init?.method === "GET") {
    return Promise.resolve(new Response("{}", { status: 404 }));
  }
  return fakeEmbeddingProbeResponse(url);
}

// Reads the first provider's resolved apiKey from the in-memory runtime config (Issue #1320 keeps the
// real credential live in memory while the persisted file holds only a reference). Extracted so the
// optional-chain access does not inflate the calling test's cyclomatic complexity.
function firstProviderApiKey(deps: Parameters<typeof currentGatewayConfig>[0]): string | undefined {
  return currentGatewayConfig(deps)?.providers[0]?.apiKey;
}

function requiredGatewayConfig(deps: Parameters<typeof currentGatewayConfig>[0]): GatewayConfig {
  const config = currentGatewayConfig(deps);
  if (config === undefined) throw new Error("expected saved gateway config");
  return config;
}

function requiredCapability(config: GatewayConfig, modelId: string): ModelCapability {
  const capability = config.capabilities?.find((candidate) => candidate.id === modelId);
  if (capability === undefined) throw new Error(`expected capability for ${modelId}`);
  return capability;
}

function requiredProvider(config: GatewayConfig, modelId: string): ModelProviderConfig {
  const provider = config.providers.find((candidate) => candidate.modelId === modelId);
  if (provider === undefined) throw new Error(`expected provider for ${modelId}`);
  return provider;
}

function seedSemanticRealtimeGateway(deps: Parameters<typeof currentGatewayConfig>[0]): void {
  const gatewayConfig = deps.gatewayConfig;
  if (gatewayConfig === undefined) throw new Error("expected gateway config store");
  gatewayConfig.set(
    parseGatewayConfig({
      providers: [
        {
          modelId: "example-chat-model",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "chat-token",
        },
        {
          modelId: "realtime-model",
          baseUrl: "https://audio.example.com/v1",
          apiKey: "audio-token",
          capability: {
            kind: "voice",
            supportsRealtimeVoice: true,
            supportsSemanticTurnDetection: true,
            realtimeTranscriptionModel: "realtime-transcription",
            voiceProviderLocality: "azure-foundry",
          },
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    }),
    true,
  );
}

function seedSeparatedVoiceGateway(deps: Parameters<typeof currentGatewayConfig>[0]): void {
  const gatewayConfig = deps.gatewayConfig;
  if (gatewayConfig === undefined) throw new Error("expected gateway config store");
  gatewayConfig.set(
    parseGatewayConfig({
      providers: [
        {
          modelId: "example-chat-model",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "chat-token",
        },
        ...voiceElectionProviders().filter((provider) =>
          ["stt-low", "tts-low", "realtime-low"].includes(String(provider.modelId)),
        ),
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    }),
    true,
  );
}

function seedSpeechInputVoiceGateway(deps: Parameters<typeof currentGatewayConfig>[0]): void {
  const gatewayConfig = deps.gatewayConfig;
  if (gatewayConfig === undefined) throw new Error("expected gateway config store");
  gatewayConfig.set(
    parseGatewayConfig({
      providers: [
        {
          modelId: "example-chat-model",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "chat-token",
        },
        ...voiceElectionProviders().filter((provider) => provider.modelId === "stt-low"),
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    }),
    true,
  );
}

type SharedVoiceConnectionMode = "shared" | "different-credentials" | "different-headers";

function sharedVoiceConnection(
  provider: Readonly<Record<string, unknown>>,
  mode: SharedVoiceConnectionMode,
): Readonly<Record<string, unknown>> {
  const modelId = String(provider.modelId);
  return {
    ...provider,
    baseUrl: "https://shared-audio.example.com/v1",
    apiKey: mode === "different-credentials" ? `${modelId}-token` : "shared-audio-token",
    apiKeyHeaderName:
      mode === "different-headers" && modelId === "tts-low" ? "api-key" : "authorization",
  };
}

function seedSharedEndpointVoiceGateway(
  deps: Parameters<typeof currentGatewayConfig>[0],
  mode: SharedVoiceConnectionMode = "shared",
): void {
  const gatewayConfig = deps.gatewayConfig;
  if (gatewayConfig === undefined) throw new Error("expected gateway config store");
  const voiceProviders = voiceElectionProviders()
    .filter((provider) => ["stt-low", "tts-low", "realtime-low"].includes(String(provider.modelId)))
    .map((provider) => sharedVoiceConnection(provider, mode));
  gatewayConfig.set(
    parseGatewayConfig({
      providers: [
        {
          modelId: "example-chat-model",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "chat-token",
        },
        ...voiceProviders,
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    }),
    true,
  );
}

function seedMultiRoleVoiceGateway(deps: Parameters<typeof currentGatewayConfig>[0]): void {
  const gatewayConfig = deps.gatewayConfig;
  if (gatewayConfig === undefined) throw new Error("expected gateway config store");
  gatewayConfig.set(
    parseGatewayConfig({
      providers: [
        {
          modelId: "example-chat-model",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "chat-token",
        },
        {
          modelId: "multi-role",
          baseUrl: "https://multi-role.example.com/v1",
          apiKey: "multi-role-token",
          capability: {
            kind: "voice",
            supportsSpeechInput: true,
            supportsSpeechOutput: true,
            supportsRealtimeVoice: true,
            supportsSemanticTurnDetection: true,
            realtimeTranscriptionModel: "multi-role-transcription",
            voiceProviderLocality: "customer-hosted",
          },
          voiceProfiles: [{ persona: "neutral", voiceId: "multi-role-voice" }],
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    }),
    true,
  );
}

function voiceElectionProviders(): readonly Record<string, unknown>[] {
  const provider = (
    modelId: string,
    costClass: "low" | "high",
    capability: Record<string, unknown>,
  ): Record<string, unknown> => ({
    modelId,
    baseUrl: `https://${modelId}.example.com/v1`,
    apiKey: `${modelId}-token`,
    timeoutMs: 10_000,
    capability: {
      kind: "voice",
      costClass,
      voiceProviderLocality: "customer-hosted",
      ...capability,
    },
    ...(capability.supportsSpeechOutput === true
      ? { voiceProfiles: [{ persona: "neutral", voiceId: `${modelId}-voice` }] }
      : {}),
  });
  return [
    provider("stt-high", "high", { supportsSpeechInput: true }),
    provider("stt-low", "low", { supportsSpeechInput: true }),
    provider("tts-high", "high", { supportsSpeechOutput: true }),
    provider("tts-low", "low", { supportsSpeechOutput: true }),
    provider("realtime-high", "high", {
      supportsRealtimeVoice: true,
      realtimeTranscriptionModel: "realtime-high-transcription",
    }),
    provider("realtime-low", "low", {
      supportsRealtimeVoice: true,
      supportsSemanticTurnDetection: true,
      realtimeTranscriptionModel: "realtime-low-transcription",
    }),
  ];
}

function expectListedModelsReportedUnverified(deps: UiHandlerDeps, body: unknown): void {
  expect((body as { unverifiedChatModelIds?: readonly string[] }).unverifiedChatModelIds).toEqual([
    "example-chat-model-fast",
    "example-vision-model",
  ]);
  const verification = currentGatewayConfig(deps)?.capabilities?.find(
    (capability) => capability.id === "example-chat-model-fast",
  )?.toolCallingVerification;
  expect(verification?.status).toBe("unverified");
}

function verifiedLiteLlmModels(explicit: boolean): readonly string[] {
  return explicit
    ? ["litellm-chat-large", "litellm-vision-chat", "litellm-unknown-mode"]
    : ["litellm-chat-large"];
}

describe("handleGatewaySetup", () => {
  it("applies only a generation-current live capability observation after an explicit request", async () => {
    const uiDir = await tempDir("keiko-gw-capability-apply-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-apply-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    const rawConfig = {
      providers: [
        {
          modelId: "model/one",
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          timeoutMs: 45_678,
          capability: {
            kind: "chat",
            contextWindow: 8_192,
            toolCalling: true,
            structuredOutput: true,
            supportsResponseFormat: true,
          },
        },
      ],
      egress: {
        httpsProxy: "http://proxy.internal.example:8443",
        noProxy: "localhost,.corp.example",
        allowPrivateNetwork: false,
      },
    };
    gatewayConfig.set(parseGatewayConfig(rawConfig), true);
    writeFileSync(gatewayConfig.storagePath, JSON.stringify(rawConfig), "utf8");
    gatewayConfig.recordVerifiedCapability(
      "model/one",
      { streaming: true, toolCalling: false, structuredOutput: false },
      "2026-08-02T08:00:00.000Z",
      gatewayConfig.generation(),
    );

    const rejected = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: true } }), params: { modelId: "model%2Fone" } },
      deps,
    );
    expect(rejected.status).toBe(409);
    expect(requiredCapability(requiredGatewayConfig(deps), "model/one").toolCalling).toBe(false);

    const result = await handleApplyGatewayVerifiedCapabilities(
      {
        ...ctx({ fields: { streaming: true, toolCalling: false, structuredOutput: false } }),
        params: { modelId: "model%2Fone" },
      },
      deps,
    );

    expect(result.status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "model/one").toolCalling).toBe(false);
    expect(requiredCapability(requiredGatewayConfig(deps), "model/one")).toMatchObject({
      structuredOutput: false,
      supportsResponseFormat: false,
    });
    expect(gatewayConfig.verifiedCapability("model/one")).toBeUndefined();
    const persisted = readFileSync(gatewayConfig.storagePath, "utf8");
    expect(persisted).toContain('"toolCalling": false');
    expect(persisted).toContain('"supportsResponseFormat": false');
    expect(JSON.parse(persisted)).toMatchObject({
      providers: [expect.objectContaining({ timeoutMs: 45_678 })],
      egress: rawConfig.egress,
    });
    expect(persisted).not.toContain("example-secret-token");
    const replay = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: false } }), params: { modelId: "model%2Fone" } },
      deps,
    );
    expect(replay.status).toBe(409);
    deps.store.close();
  });

  it("preserves conversation readiness across an applied capability update", async () => {
    const uiDir = await tempDir("keiko-gw-capability-readiness-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-readiness-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    const rawConfig = {
      providers: [
        {
          modelId: "model/ready",
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          capability: {
            kind: "chat",
            contextWindow: 8_192,
            toolCalling: true,
            structuredOutput: true,
          },
        },
      ],
    };
    gatewayConfig.set(parseGatewayConfig(rawConfig), true);
    writeFileSync(gatewayConfig.storagePath, JSON.stringify(rawConfig), "utf8");
    gatewayConfig.recordVerifiedCapability(
      "model/ready",
      { conversationReady: true, toolCalling: false },
      "2026-08-17T08:00:00.000Z",
      gatewayConfig.generation(),
    );

    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: false } }), params: { modelId: "model%2Fready" } },
      deps,
    );

    expect(result.status).toBe(200);
    // The capability FIELD is consumed into config (consume-once apply), but the probe-only
    // readiness evidence survives at the NEW generation — without it the just-verified model
    // disappears from every chat picker until the operator re-runs the identical probe.
    const observation = gatewayConfig.verifiedCapability("model/ready");
    expect(observation).toMatchObject({ fields: { conversationReady: true } });
    expect(observation?.fields.toolCalling).toBeUndefined();
    expect(observation?.generation).toBe(gatewayConfig.generation());
    deps.store.close();
  });

  it("persists only the settled activation set once when a capability update is applied", async () => {
    const uiDir = await tempDir("keiko-gw-capability-settle-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-settle-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    const modelIds = ["model/a", "model/b", "model/c"];
    const rawConfig = {
      providers: modelIds.map((modelId) => ({
        modelId,
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        capability: { kind: "chat", contextWindow: 8_192, toolCalling: true },
      })),
    };
    gatewayConfig.set(parseGatewayConfig(rawConfig), true);
    writeFileSync(gatewayConfig.storagePath, JSON.stringify(rawConfig), "utf8");
    const events: ServerLogEvent[] = [];
    const record = join(uiDir, MODEL_ACTIVATION_FILE);
    const real = createModelActivationMemory({
      path: record,
      installationId: "installation-settle",
      productVersion: "1.5.10",
      log: { write: (event): void => void events.push(event) },
    });
    const synced: string[][] = [];
    gatewayConfig.rememberActivations?.(
      {
        restore: (providers, correlationId) => real.restore(providers, correlationId),
        recorded: () => real.recorded(),
        unread: () => real.unread(),
        forget: (modelId, reason): void => {
          real.forget(modelId, reason);
        },
        settle: (reason, correlationId) => real.settle(reason, correlationId),
        sync: (activated, reason, correlationId, removalReasons): void => {
          synced.push(activated.map((entry) => entry.provider.modelId));
          real.sync(activated, reason, correlationId, removalReasons);
        },
      },
      "corr-settle-restore",
    );
    for (const modelId of modelIds)
      gatewayConfig.recordVerifiedCapability(
        modelId,
        { conversationReady: true, toolCalling: false },
        "2026-08-17T08:00:00.000Z",
        gatewayConfig.generation(),
      );
    const before = readFileSync(record, "utf8");
    synced.length = 0;
    events.length = 0;

    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: false } }), params: { modelId: "model%2Fa" } },
      deps,
    );

    expect(result.status).toBe(200);
    // One change, one settled set: no intermediate set with a model missing ever reaches the record.
    expect(synced).toEqual([modelIds]);
    expect(readFileSync(record, "utf8")).toBe(before);
    expect(events.filter((event) => event.op === "gateway.activation.persistence")).toEqual([]);
    deps.store.close();
  });

  it("keeps an admitted conversation generation across a capability-only update (#4175)", async () => {
    const uiDir = await tempDir("keiko-gw-capability-generation-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-generation-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig?.replaceCatalog === undefined) throw new Error("expected catalog owner");
    const rawConfig = {
      providers: [
        {
          modelId: "model/turn",
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          capability: { kind: "chat", contextWindow: 8_192, toolCalling: false },
        },
      ],
    };
    gatewayConfig.set(parseGatewayConfig(rawConfig), true);
    writeFileSync(gatewayConfig.storagePath, JSON.stringify(rawConfig), "utf8");
    const admitted = gatewayConfig.generation();
    gatewayConfig.recordVerifiedCapability(
      "model/turn",
      { conversationReady: true, toolCalling: true },
      new Date().toISOString(),
      admitted,
    );
    const admission = captureConversationReadinessAdmission(deps, "model/turn");
    if ("status" in admission) throw new Error("expected an admitted conversation");

    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: true } }), params: { modelId: "model%2Fturn" } },
      deps,
    );

    // A readiness probe that only refines capability metadata of an unchanged connection must not
    // invalidate a conversation turn admitted against that same connection.
    expect(result.status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "model/turn").toolCalling).toBe(true);
    expect(gatewayConfig.generation()).toBe(admitted);
    expect(gatewayConfig.verifiedCapability("model/turn")).toMatchObject({
      fields: { conversationReady: true },
      generation: admitted,
    });
    // The 2026-10-31 refusal: this catalog refresh during an admitted turn ended it as not ready.
    expect(validateConversationReadinessAdmission(deps, admission, "model/turn")).toBeUndefined();
    const current = requiredGatewayConfig(deps);
    expect(
      gatewayConfig.replaceCatalog(
        {
          ...current,
          providers: current.providers.map((provider) => ({
            ...provider,
            baseUrl: "https://replacement.example.invalid/v1",
          })),
        },
        admitted,
      ),
    ).toBe(true);
    expect(gatewayConfig.generation()).toBe(admitted + 1);
    expect(gatewayConfig.verifiedCapability("model/turn")).toBeUndefined();
    expect(validateConversationReadinessAdmission(deps, admission, "model/turn")).toMatchObject({
      status: 400,
    });
    deps.store.close();
  });

  it("reconciles readiness tool-calling proof into the durable capability", async () => {
    const uiDir = await tempDir("keiko-gw-readiness-proof-ui-");
    const readinessFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), {
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  tool_calls: [
                    { function: { name: "report_readiness", arguments: '{"status":"ok"}' } },
                  ],
                },
              },
            ],
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ) as typeof fetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-readiness-proof-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    const rawConfig = {
      providers: [
        {
          modelId: "verified-by-readiness",
          baseUrl: "https://gateway.example.com/v1",
          apiKey: "test-token",
        },
      ],
    };
    gatewayConfig.set(parseGatewayConfig(rawConfig), true);
    writeFileSync(gatewayConfig.storagePath, JSON.stringify(rawConfig), "utf8");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const report = await runGatewayReadiness(
        { modelId: "verified-by-readiness", options: { probes: ["tool_calling"] } },
        { ...deps, gatewayReadinessFetch: readinessFetch },
        "corr-tool-proof",
      );

      expect("status" in report).toBe(false);
      expect(
        requiredCapability(requiredGatewayConfig(deps), "verified-by-readiness"),
      ).toMatchObject({
        toolCalling: true,
        toolCallingVerification: {
          status: "verified",
          probe: "gateway-tool-calling-v1",
        },
      });
      expect(readFileSync(gatewayConfig.storagePath, "utf8")).toContain("toolCallingVerification");
      const verificationEvent = sink.events.find(
        (event) => event.op === "gateway.tool-calling.verification",
      );
      expect(verificationEvent).toMatchObject({
        category: "gateway",
        correlationId: "corr-tool-proof",
        extra: {
          verificationStatus: "verified",
          completeness: "complete",
          loss: "none",
        },
      });
      expect(
        activityLogEventRegistration(
          verificationEvent as unknown as Readonly<Record<PropertyKey, unknown>>,
        ),
      ).toBeDefined();
      const persisted = expectActivityLogProof(
        "gateway.tool-calling.verification.line",
        formatActivityLogProofLine(verificationEvent ?? {}),
      );
      expect(persisted).toMatchObject({
        correlationId: "corr-tool-proof",
        verificationStatus: "verified",
      });
    } finally {
      resetServerLogger();
      deps.store.close();
    }
  });

  it("preserves a verified tool proof when an unrelated readiness chat probe fails", async () => {
    const uiDir = await tempDir("keiko-gw-readiness-failure-proof-ui-");
    const provider: ModelProviderConfig = {
      modelId: "verified-before-chat-failure",
      baseUrl: "https://gateway.example.com/v1",
      apiKey: "test-token",
      timeoutMs: 30_000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
    };
    const proof = {
      status: "verified" as const,
      checkedAt: "2026-08-28T10:00:00.000Z",
      probe: "gateway-tool-calling-v1" as const,
      configurationFingerprint: toolCallingConfigurationFingerprint(provider),
    };
    const readinessFetch: typeof fetch = (): Promise<Response> =>
      Promise.resolve(
        new Response(JSON.stringify({ choices: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-readiness-failure-proof-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [provider],
        capabilities: [
          {
            id: provider.modelId,
            kind: "chat",
            contextWindow: 32_000,
            maxOutputTokens: 4_096,
            toolCalling: true,
            toolCallingVerification: proof,
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: true,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "test",
            preferredUseCases: [],
            knownLimitations: [],
          },
        ],
      }),
      true,
    );
    gatewayConfig.recordVerifiedCapability(
      provider.modelId,
      { toolCalling: true },
      proof.checkedAt,
      gatewayConfig.generation(),
    );

    const report = await runGatewayReadiness(
      { modelId: provider.modelId, options: { probes: ["chat", "tool_calling"] } },
      { ...deps, gatewayReadinessFetch: readinessFetch },
      "corr-preserve-tool-proof",
    );

    expect("status" in report).toBe(false);
    if ("status" in report) throw new TypeError("Expected actual readiness report.");
    expect(
      requiredCapability(requiredGatewayConfig(deps), provider.modelId).toolCallingVerification,
    ).toEqual(proof);
    expect(gatewayConfig.verifiedCapability(provider.modelId)).toEqual({
      modelId: provider.modelId,
      generation: gatewayConfig.generation(),
      checkedAt: proof.checkedAt,
      conversationCheckedAt: report.checkedAt,
      fields: { toolCalling: true, conversationReady: false },
    });
    deps.store.close();
  });

  it("keeps a temporarily unreachable chat deployment configured but tool-unverified", async () => {
    const uiDir = await tempDir("keiko-gw-transient-setup-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-transient-setup-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () =>
        Promise.reject(Object.assign(new Error("provider unavailable"), { code: "ETIMEDOUT" })),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://gateway.example.com/v1",
        apiKey: "test-token",
        deploymentNames: ["temporarily-offline"],
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ unverifiedChatModelIds: ["temporarily-offline"] });
    expect(requiredCapability(requiredGatewayConfig(deps), "temporarily-offline")).toMatchObject({
      toolCalling: false,
      toolCallingVerification: { status: "unverified", probe: "gateway-tool-calling-v1" },
    });
    deps.store.close();
  });

  // #3591: the WHOLE-gateway defer above (`temporaryChatAdmission`) fires when EVERY candidate's
  // probe fails to answer. This is the individual, per-candidate counterpart: the base URL is
  // known-reachable here (one candidate DID answer normally), so a lone slow candidate must be kept
  // unverified rather than silently dropped — mirroring the shape `admitEmbeddingCandidates` already
  // gives embedding models that fail their probe but stay configured.
  it("keeps a chat deployment the smoke probe never got an answer from, alongside one that answered normally", async () => {
    const uiDir = await tempDir("keiko-gw-partial-timeout-ui-");
    const evidenceDir = await tempDir("keiko-gw-partial-timeout-ev-");
    const originalFetch = globalThis.fetch;
    const seenModels: string[] = [];
    const fakeFetch: typeof fetch = (_url, init) => {
      const body = JSON.parse((init?.body as string | undefined) ?? "{}") as { model?: string };
      if (body.model !== undefined) seenModels.push(body.model);
      if (body.model === "slow-model") {
        // The exact shape a fired internal AbortSignal.timeout produces (openai-adapter.ts's
        // requestAbortError / mapDispatchError): a DOMException named "TimeoutError".
        return Promise.reject(new DOMException("simulated smoke-probe timeout", "TimeoutError"));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["slow-model", "fast-model"],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(seenModels).toContain("slow-model");
      expect(seenModels).toContain("fast-model");
      expect(result.body).toMatchObject({
        testedModelIds: ["fast-model"],
        unverifiedChatModelIds: ["slow-model"],
      });
      expect(result.body).not.toHaveProperty("droppedChatModelIds");
      const config = requiredGatewayConfig(deps);
      // Both stay CONFIGURED — a slow candidate is not lost, only unverified.
      expect(config.providers.map((provider) => provider.modelId).sort()).toEqual([
        "fast-model",
        "slow-model",
      ]);
      expect(requiredCapability(config, "slow-model")).toMatchObject({
        toolCalling: false,
        toolCallingVerification: { status: "unverified", probe: "gateway-tool-calling-v1" },
      });
      expect(requiredCapability(config, "fast-model")).toMatchObject({ toolCalling: false });
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  // #3591 review (PR #3602): the mixed case exercises all three outcomes of a single smoke round
  // together — kept-unverified, dropped-rejected, and genuinely-tested — and confirms the
  // `gateway-setup.discovery` diagnostic reports only counts, never a model id.
  it("keeps a slow candidate unverified, drops a rejected one, and tests a fast one in one round", async () => {
    const uiDir = await tempDir("keiko-gw-mixed-smoke-ui-");
    const evidenceDir = await tempDir("keiko-gw-mixed-smoke-ev-");
    const originalFetch = globalThis.fetch;
    const fakeFetch: typeof fetch = (_url, init) => {
      const body = JSON.parse((init?.body as string | undefined) ?? "{}") as { model?: string };
      if (body.model === "slow-model") {
        return Promise.reject(new DOMException("simulated smoke-probe timeout", "TimeoutError"));
      }
      if (body.model === "rejected-model") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "bad request" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      gatewayModelDiscovery: () => Promise.reject(new Error("Fixture has no discovery endpoint")),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["slow-model", "fast-model", "rejected-model"],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        testedModelIds: ["fast-model"],
        unverifiedChatModelIds: ["slow-model"],
        droppedChatModelIds: ["rejected-model"],
      });
      const config = requiredGatewayConfig(deps);
      expect(config.providers.map((provider) => provider.modelId).sort()).toEqual([
        "fast-model",
        "slow-model",
      ]);

      const discoveryDiagnostic = diagnostics.find(
        (record) => record.source === "gateway-setup.discovery",
      );
      expect(discoveryDiagnostic).toMatchObject({
        code: "GATEWAY_DISCOVERY_UNUSABLE_MODELS",
        unverifiedChatModelCount: 1,
        droppedChatModelCount: 1,
        // The slow candidate was tried and timed out; nothing was skipped by the round deadline.
        skippedChatModelCount: 0,
        chatSmokeRoundDeadlineMs: CHAT_SMOKE_ROUND_DEADLINE_MS,
      });
      // Body-free: the diagnostic carries counts only, never the rejected/unverified model ids.
      const serializedDiagnostic = JSON.stringify(discoveryDiagnostic);
      expect(serializedDiagnostic).not.toContain("rejected-model");
      expect(serializedDiagnostic).not.toContain("slow-model");
      expect(serializedDiagnostic).not.toContain("fast-model");
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  // The other half of the same branch `smokeTestCandidates`'s "throws when every probe rejects" test
  // pins directly: when NOTHING survives the round, `defaultGatewaySetupTester` throws exactly as it
  // always did, and a non-transient rejection (never RATE_LIMIT/a network code) must fail setup
  // closed rather than being deferred as a whole-gateway temporary admission (#3591).
  //
  // PR #3602 review: this fixture answers every candidate with HTTP 400 — an ANSWERED rejection, not
  // an unanswered one — so it only covers the all-REJECTED path. `isUnverifiedSmokeFailure` never
  // sees this failure as kept-unverified (400 is not `transientGatewayStatus`, and the error carries
  // no `SETUP_NETWORK_ERROR_CODES`/`RATE_LIMIT`/`CANCELLED` code), so every candidate lands in
  // `droppedRejected`. The two tests below are this test's siblings for the all-UNANSWERED path
  // (every candidate times out or is cancelled instead of being answered and refused).
  it("fails setup and persists nothing when every chat candidate is answered and rejected", async () => {
    const uiDir = await tempDir("keiko-gw-all-rejected-ui-");
    const evidenceDir = await tempDir("keiko-gw-all-rejected-ev-");
    const originalFetch = globalThis.fetch;
    const fakeFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "bad request" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      );
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["rejected-one", "rejected-two"],
        }),
        deps,
      );
      expect(result.status).toBe(502);
      expect(currentGatewayConfig(deps)).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  // PR #3602 review: the all-UNANSWERED sibling of the all-rejected test above — every candidate's
  // smoke call never gets an answer at all; the fetch itself rejects with a
  // `DOMException("…", "TimeoutError")`, the exact shape `openai-adapter.ts`'s
  // `requestAbortError`/`mapDispatchError` already classifies as the gateway's own retryable
  // `TimeoutError` (`ERROR_CODES.TIMEOUT`) — the same fixture the "keeps a chat deployment…" test
  // above uses for a single candidate, applied to every candidate in the round.
  //
  // Derived from gateway-setup.ts, not asserted from memory:
  //  - `isUnverifiedSmokeFailure` keeps a TIMEOUT-coded failure "unverified", not "dropped"
  //    (`SETUP_NETWORK_ERROR_CODES` includes `ERROR_CODES.TIMEOUT`). With every candidate unanswered,
  //    `admitChatSmokeCandidates` still returns `tested: []` (nothing was ever ANSWERED), so
  //    `defaultGatewaySetupTester` throws exactly as `smokeTestCandidates` always did —
  //    `allProbesFailedError(chatSmoke.allFailures)`.
  //  - `mostSevereProbeFailure`/`probeCodeSeverity` classify a TIMEOUT code at severity 2 (it is in
  //    `SETUP_NETWORK_ERROR_CODES`), so the thrown aggregate error carries `.code = GATEWAY_TIMEOUT`.
  //  - `admitChatCandidatesOrDefer` feeds that error to `temporaryGatewaySetupFailure`, whose
  //    `TEMPORARY_SETUP_ERROR_CODES` set includes `ERROR_CODES.TIMEOUT` — so, UNLIKE the all-rejected
  //    case above, it DEFERS via `DeferredTemporaryChatAdmission` instead of failing closed.
  //  - `temporaryAdmissionOrFailure` resumes that deferral through `temporaryChatAdmission`: every
  //    candidate stays CONFIGURED but unverified — status 200, `unverifiedChatModelIds` holds every
  //    candidate, no `droppedChatModelIds` — the same whole-gateway temporary admission the
  //    `gatewaySetupTester`-faked ETIMEDOUT case above already proves for a single injected error.
  //  - The resumed path never reaches `verifySetupCandidate`'s `reportChatSmokeAdmission` call (that
  //    call sits AFTER the non-deferred `await admitChatCandidatesOrDefer`, so only the immediate,
  //    non-deferred branch reaches it — see that function's "Emitted BEFORE the chat smoke test"
  //    comment), so no `gateway-setup.discovery` diagnostic fires for this round; only the
  //    per-candidate `gateway.setup.chat-smoke-probe` diagnostics (`recordChatSmokeFailure`, one per
  //    candidate) and the aggregate `gateway.setup.provider-verify` diagnostic fire, both body-free
  //    by construction (`bodyFreeVerificationFailure`/`describeError` never carry a model id).
  it("keeps every chat candidate configured but unverified when every smoke call times out unanswered", async () => {
    const uiDir = await tempDir("keiko-gw-all-timeout-ui-");
    const evidenceDir = await tempDir("keiko-gw-all-timeout-ev-");
    const originalFetch = globalThis.fetch;
    const fakeFetch: typeof fetch = () =>
      Promise.reject(new DOMException("simulated smoke-probe timeout", "TimeoutError"));
    globalThis.fetch = fakeFetch;
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["timed-out-one", "timed-out-two"],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        testedModelIds: [],
        unverifiedChatModelIds: ["timed-out-one", "timed-out-two"],
      });
      expect(result.body).not.toHaveProperty("droppedChatModelIds");
      const config = requiredGatewayConfig(deps);
      expect(config.providers.map((provider) => provider.modelId).sort()).toEqual([
        "timed-out-one",
        "timed-out-two",
      ]);
      for (const modelId of ["timed-out-one", "timed-out-two"]) {
        expect(requiredCapability(config, modelId)).toMatchObject({
          toolCalling: false,
          toolCallingVerification: { status: "unverified", probe: "gateway-tool-calling-v1" },
        });
      }
      // The whole-gateway deferral resumes straight through `temporaryChatAdmission` and never
      // reaches `reportChatSmokeAdmission` — no `gateway-setup.discovery` line for this round.
      expect(
        diagnostics.find((record) => record.source === "gateway-setup.discovery"),
      ).toBeUndefined();
      const smokeProbeDiagnostics = diagnostics.filter(
        (record) => record.source === "gateway.setup.chat-smoke-probe",
      );
      expect(smokeProbeDiagnostics).toHaveLength(2);
      const verificationDiagnostic = diagnostics.find(
        (record) => record.source === "gateway.setup.provider-verify",
      );
      expect(verificationDiagnostic).toMatchObject({
        errorClass: "Error",
        code: ERROR_CODES.TIMEOUT,
      });
      // Body-free: none of this round's diagnostics may name the candidates they classified.
      const serializedDiagnostics = JSON.stringify(diagnostics);
      expect(serializedDiagnostics).not.toContain("timed-out-one");
      expect(serializedDiagnostics).not.toContain("timed-out-two");
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  // PR #3602 review: the OTHER all-UNANSWERED sibling — every candidate's smoke call is CANCELLED
  // rather than timed out. This reuses the exact "hung provider" fixture the discovery test below
  // uses for ONE candidate (settle only when the dispatched request's OWN abort signal fires, never a
  // bare rejection), applied to every candidate, with the SAME `AbortSignal.timeout` spy shortening
  // only the candidate's own smoke deadline (`DISCOVERED_MODEL_SMOKE_TIMEOUT_MS` — every deployment
  // name resolves to it too, since `candidateSmokeDeadlineMs` is `Math.max(provider.timeoutMs,
  // DISCOVERED_MODEL_SMOKE_TIMEOUT_MS)` and the deployment probe timeout is the smaller of the two).
  // That fixture already produces a genuine `CancelledError` in production, not a simulated one: once
  // the shortened deadline fires, the dispatched attempt fails, and `resilience.ts`'s retry loop finds
  // its OWN `cancellationSignal` (the same, now-permanently-aborted signal) already `aborted` the next
  // time it checks — `assertNotAborted`, called unconditionally on `signal.aborted` before every
  // attempt and before every backoff sleep — and throws `CancelledError` regardless of why the signal
  // fired (see the `isUnverifiedSmokeFailure` doc comment above: "the deadline, not a real cancel, is
  // what fired it"). No real backoff wait is involved: the very next check after the first failure
  // already sees the signal aborted, so this is deterministic, not a timing race.
  //
  // Derived from gateway-setup.ts, not asserted from memory (PR #3602 review):
  //  - With every candidate unanswered, `admitChatSmokeCandidates` returns `tested: []`, so
  //    `defaultGatewaySetupTester` throws `allProbesFailedError(chatSmoke.allFailures)`.
  //  - `probeCodeSeverity` ranks `ERROR_CODES.CANCELLED` like the network/timeout codes and
  //    `TEMPORARY_SETUP_ERROR_CODES` lists it: the candidate's own smoke deadline surfacing as a
  //    cancellation is the same "never answered" fact as a timeout, so the aggregate error carries
  //    `.code = GATEWAY_CANCELLED` and `temporaryGatewaySetupFailure` defers the round exactly as the
  //    all-timeout test above does — 200, every candidate configured but unverified, nothing dropped.
  //    Before that repair the round failed closed with 502 although `isUnverifiedSmokeFailure`, the
  //    per-candidate gate, already treated CANCELLED and TIMEOUT identically.
  it("keeps every chat candidate configured but unverified when every smoke round is cancelled by its own deadline", async () => {
    const uiDir = await tempDir("keiko-gw-all-cancelled-ui-");
    const evidenceDir = await tempDir("keiko-gw-all-cancelled-ev-");
    const originalFetch = globalThis.fetch;
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        nativeTimeout(ms === DISCOVERED_MODEL_SMOKE_TIMEOUT_MS ? 20 : ms),
      );
    const fakeFetch: typeof fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null) return;
        // Mirrors the discovery test's own "hung provider" shape: settle only when the dispatched
        // request's OWN signal fires, exactly like a real `fetch()` under an `AbortController`.
        if (signal.aborted) {
          reject(new Error("simulated smoke-probe cancellation"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("simulated smoke-probe cancellation"));
          },
          { once: true },
        );
      });
    globalThis.fetch = fakeFetch;
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      gatewayModelDiscovery: () => Promise.reject(new Error("Fixture has no discovery endpoint")),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["cancelled-one", "cancelled-two"],
        }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        testedModelIds: [],
        unverifiedChatModelIds: ["cancelled-one", "cancelled-two"],
      });
      expect(result.body).not.toHaveProperty("droppedChatModelIds");
      const config = requiredGatewayConfig(deps);
      expect(config.providers.map((provider) => provider.modelId).sort()).toEqual([
        "cancelled-one",
        "cancelled-two",
      ]);
      for (const modelId of ["cancelled-one", "cancelled-two"]) {
        expect(requiredCapability(config, modelId)).toMatchObject({
          toolCalling: false,
          toolCallingVerification: { status: "unverified", probe: "gateway-tool-calling-v1" },
        });
      }
      const smokeProbeDiagnostics = diagnostics.filter(
        (record) => record.source === "gateway.setup.chat-smoke-probe",
      );
      expect(smokeProbeDiagnostics).toHaveLength(2);
      for (const diagnostic of smokeProbeDiagnostics) {
        expect(diagnostic).toMatchObject({
          errorClass: "CallerDeadlineError",
          code: ERROR_CODES.CALLER_DEADLINE,
        });
      }
      const verificationDiagnostic = diagnostics.find(
        (record) => record.source === "gateway.setup.provider-verify",
      );
      // The aggregate error carries the deadline's own timeout code, so the whole round is deferred
      // instead of failed closed (see the derivation above).
      expect(verificationDiagnostic).toMatchObject({
        errorClass: "Error",
        code: ERROR_CODES.CALLER_DEADLINE,
      });
      expect(
        diagnostics.find((record) => record.source === "gateway-setup.discovery"),
      ).toBeUndefined();
      // Body-free: none of this round's diagnostics may name the candidates they classified.
      const serializedDiagnostics = JSON.stringify(diagnostics);
      expect(serializedDiagnostics).not.toContain("cancelled-one");
      expect(serializedDiagnostics).not.toContain("cancelled-two");
    } finally {
      timeoutSpy.mockRestore();
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  // PR #3602 review: proves the per-candidate `cancellationSignal` actually bounds a DISCOVERED
  // (not manually entered) candidate at `DISCOVERED_MODEL_SMOKE_TIMEOUT_MS` — not at Gateway's own
  // multi-minute attempt floor. `AbortSignal.timeout` is spied so only the EXACT value this
  // candidate's own smoke config uses resolves to a short real timer; every other caller of
  // `AbortSignal.timeout` (Gateway's own internal attempt deadline, several minutes) is untouched
  // and never fires before the test completes — so a passing test is proof this candidate's own
  // timeout, and nothing else, is what classified it.
  it("classifies a hung discovered chat candidate within its own smoke timeout, not Gateway's attempt floor", async () => {
    const uiDir = await tempDir("keiko-gw-discovery-hang-ui-");
    const evidenceDir = await tempDir("keiko-gw-discovery-hang-ev-");
    const originalFetch = globalThis.fetch;
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        nativeTimeout(ms === DISCOVERED_MODEL_SMOKE_TIMEOUT_MS ? 20 : ms),
      );
    const fakeFetch: typeof fetch = (url, init) => {
      const href = fetchInputUrl(url);
      if (href.endsWith("/model/info")) {
        return Promise.resolve(new Response("{}", { status: 404 }));
      }
      if (href.endsWith("/models")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ data: [{ id: "discovered-slow" }, { id: "discovered-fast" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      const body = JSON.parse((init?.body as string | undefined) ?? "{}") as { model?: string };
      if (body.model === "discovered-slow") {
        // A hung provider: settles only when the dispatched request's OWN abort signal fires,
        // exactly like a real `fetch()` under an `AbortController` — never a bare rejection.
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal === undefined || signal === null) return;
          // `mapDispatchError` classifies purely from `deadline.signal.aborted`/`.reason` (see
          // openai-adapter.ts) once the dispatched fetch rejects at all — the rejection VALUE
          // itself is irrelevant, so a plain Error (not `signal.reason`, a `DOMException`) keeps
          // this fixture lint-clean without weakening what it proves.
          if (signal.aborted) {
            reject(new Error("simulated smoke-probe cancellation"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("simulated smoke-probe cancellation"));
            },
            { once: true },
          );
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      // #4351: setup verifies the model that becomes the default. The hung default is classified
      // within its own smoke timeout; the listed model behind it received no request at all.
      expect(result.body).toMatchObject({
        testedModelIds: [],
        unverifiedChatModelIds: ["discovered-slow", "discovered-fast"],
      });
      const config = requiredGatewayConfig(deps);
      expect(config.providers.map((provider) => provider.modelId).sort()).toEqual([
        "discovered-fast",
        "discovered-slow",
      ]);
    } finally {
      timeoutSpy.mockRestore();
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("rejects DNS setup failures without persisting an unverified chat deployment", async () => {
    const uiDir = await tempDir("keiko-gw-dns-setup-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-dns-setup-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () =>
        Promise.reject(
          Object.assign(new Error("provider hostname not found"), { code: "ENOTFOUND" }),
        ),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://gateway.example.com/v1",
        apiKey: "test-token",
        deploymentNames: ["unresolvable-deployment"],
      }),
      deps,
    );

    expect(result.status).toBe(502);
    expect(currentGatewayConfig(deps)).toBeUndefined();
    deps.store.close();
  });

  it("rejects temporary chat admission when its workflow model ids are not configured", async () => {
    const uiDir = await tempDir("keiko-gw-transient-workflow-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-transient-workflow-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () =>
        Promise.reject(Object.assign(new Error("provider unavailable"), { code: "ETIMEDOUT" })),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://gateway.example.com/v1",
        apiKey: "test-token",
        deploymentNames: ["temporarily-offline"],
        workflowEligibleModelIds: ["missing-chat"],
      }),
      deps,
    );

    expect(result).toMatchObject({
      status: 400,
      body: {
        error: { message: "workflowEligibleModelIds must reference configured chat models." },
      },
    });
    deps.store.close();
  });

  it("logs the original temporary chat-admission failure", async () => {
    const uiDir = await tempDir("keiko-gw-transient-diagnostic-ui-");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-transient-diagnostic-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () =>
        Promise.reject(Object.assign(new Error("provider unavailable"), { code: "ETIMEDOUT" })),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    try {
      await handleGatewaySetup(
        ctx({
          baseUrl: "https://gateway.example.com/v1",
          apiKey: "test-token",
          deploymentNames: ["temporarily-offline"],
        }),
        deps,
      );

      const verificationDiagnostic = diagnostics.find(
        (record) => record.source === "gateway.setup.provider-verify",
      );
      expect(verificationDiagnostic).toMatchObject({
        errorClass: "Error",
        code: "ETIMEDOUT",
      });
    } finally {
      deps.store.close();
    }
  });

  it("replaces an older partial capability observation instead of refreshing its fields", async () => {
    const uiDir = await tempDir("keiko-gw-capability-replace-observation-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-replace-observation-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "model-one",
            baseUrl: "https://gateway.example.invalid/v1",
            apiKey: "synthetic-observation-credential",
            timeoutMs: 1000,
            maxRetries: 0,
            retryBaseDelayMs: 1,
          },
        ],
      }),
      true,
    );
    gatewayConfig.recordVerifiedCapability(
      "model-one",
      { toolCalling: true },
      "2026-08-02T08:00:00.000Z",
    );
    gatewayConfig.recordVerifiedCapability(
      "model-one",
      { streaming: true },
      "2026-08-02T08:01:00.000Z",
    );

    expect(gatewayConfig.verifiedCapability("model-one")).toEqual({
      modelId: "model-one",
      generation: gatewayConfig.generation(),
      checkedAt: "2026-08-02T08:01:00.000Z",
      fields: { streaming: true },
    });
    deps.store.close();
  });

  // Customer report on 1.1.0: a gateway that declares no token limits left the 4,096 setup
  // placeholder in place, and the Coding Workbench refused every model under 32,000 although the
  // long-context probe had verified 32,000 tokens. Nothing could write that proof back.
  it("raises the stored context window to the verified long-context size and never shrinks it", async () => {
    const uiDir = await tempDir("keiko-gw-capability-context-window-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-context-window-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          { modelId: "model-one", baseUrl: "https://gateway.example.com/v1", apiKey: "token" },
        ],
      }),
      true,
    );
    const contextWindow = (): number | undefined =>
      requiredGatewayConfig(deps).capabilities?.find((capability) => capability.id === "model-one")
        ?.contextWindow;
    const apply = async (tokens: number): Promise<number> => {
      gatewayConfig.recordVerifiedCapability(
        "model-one",
        { contextWindow: tokens },
        "2026-09-21T06:00:00.000Z",
        gatewayConfig.generation(),
      );
      const result = await handleApplyGatewayVerifiedCapabilities(
        { ...ctx({ fields: { contextWindow: tokens } }), params: { modelId: "model-one" } },
        deps,
      );
      return result.status;
    };

    expect(await apply(32_000)).toBe(200);
    expect(contextWindow()).toBe(32_000);
    expect(await apply(8_000)).toBe(200);
    expect(contextWindow()).toBe(32_000);
    deps.store.close();
  });

  // PR #3678 review: the long-context proof is a lower bound. On an undeclared window it raises the
  // stored floor the Coding Workbench reads, but the window stays assumed, so conversations keep
  // the default geometry and the provider's own statement can still replace it.
  it("raises an assumed window's proven floor without ending the assumption", async () => {
    const uiDir = await tempDir("keiko-gw-capability-assumed-floor-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-assumed-floor-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          { modelId: "model-one", baseUrl: "https://gateway.example.com/v1", apiKey: "token" },
        ],
        capabilities: [assumedChatCapability("model-one")],
      }),
      true,
    );
    gatewayConfig.recordVerifiedCapability(
      "model-one",
      { contextWindow: 32_000 },
      "2026-09-30T06:00:00.000Z",
      gatewayConfig.generation(),
    );
    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { contextWindow: 32_000 } }), params: { modelId: "model-one" } },
      deps,
    );
    expect(result.status).toBe(200);
    const capability = requiredGatewayConfig(deps).capabilities?.find(
      (candidate) => candidate.id === "model-one",
    );
    expect(capability?.contextWindow).toBe(32_000);
    expect(capability?.contextWindowAssumed).toBe(true);
    deps.store.close();
  });

  it("materializes only the selected registry-default capability as an explicit override", async () => {
    const uiDir = await tempDir("keiko-gw-capability-single-override-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-single-override-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          { modelId: "model-one", baseUrl: "https://gateway.example.com/v1", apiKey: "token" },
          { modelId: "model-two", baseUrl: "https://gateway.example.com/v1", apiKey: "token" },
        ],
      }),
      true,
    );
    gatewayConfig.recordVerifiedCapability(
      "model-one",
      { toolCalling: false },
      "2026-08-02T08:00:00.000Z",
      gatewayConfig.generation(),
    );

    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: false } }), params: { modelId: "model-one" } },
      deps,
    );

    expect(result.status).toBe(200);
    expect(requiredGatewayConfig(deps).capabilities?.map((capability) => capability.id)).toEqual([
      "model-one",
    ]);
    deps.store.close();
  });

  it("rejects malformed capability patches before mutating configuration", async () => {
    const uiDir = await tempDir("keiko-gw-capability-invalid-patch-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-invalid-patch-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          { modelId: "model-one", baseUrl: "https://gateway.example.com/v1", apiKey: "token" },
        ],
      }),
      true,
    );
    const before = gatewayConfig.current();

    for (const body of [
      {},
      { fields: {} },
      { fields: { unknown: true } },
      { fields: { toolCalling: "true" } },
      { fields: { contextWindow: 0 } },
    ]) {
      const result = await handleApplyGatewayVerifiedCapabilities(
        { ...ctx(body), params: { modelId: "model-one" } },
        deps,
      );
      expect(result.status).toBe(400);
      expect(gatewayConfig.current()).toBe(before);
    }
    const unknown = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: true } }), params: { modelId: "missing-model" } },
      deps,
    );
    expect(unknown.status).toBe(404);
    deps.store.close();
  });

  it("rejects a capability patch when configuration changes while its body is being read", async () => {
    const uiDir = await tempDir("keiko-gw-capability-generation-race-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-generation-race-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    const initial = parseGatewayConfig({
      providers: [
        { modelId: "model-one", baseUrl: "https://gateway.example.com/v1", apiKey: "token" },
      ],
    });
    gatewayConfig.set(initial, true);
    gatewayConfig.recordVerifiedCapability(
      "model-one",
      { toolCalling: false },
      "2026-08-02T08:00:00.000Z",
      gatewayConfig.generation(),
    );
    const body = new PassThrough();
    const pending = handleApplyGatewayVerifiedCapabilities(
      {
        ...ctx({}),
        req: body as unknown as IncomingMessage,
        params: { modelId: "model-one" },
      },
      deps,
    );
    const replacement = parseGatewayConfig({
      providers: [
        { modelId: "model-one", baseUrl: "https://replacement.example.com/v1", apiKey: "token" },
      ],
    });
    gatewayConfig.set(replacement, true);
    body.end(JSON.stringify({ fields: { toolCalling: false } }));

    await expect(pending).resolves.toMatchObject({
      status: 409,
      body: { error: { code: "GATEWAY_CAPABILITY_OBSERVATION_STALE" } },
    });
    expect(gatewayConfig.current()).toBe(replacement);
    deps.store.close();
  });

  it("retains the live observation when capability persistence fails", async () => {
    const uiDir = await tempDir("keiko-gw-capability-persist-failure-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-capability-persist-failure-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          { modelId: "model-one", baseUrl: "https://gateway.example.com/v1", apiKey: "token" },
        ],
      }),
      true,
    );
    gatewayConfig.recordVerifiedCapability(
      "model-one",
      { toolCalling: false },
      "2026-08-02T08:00:00.000Z",
      gatewayConfig.generation(),
    );
    const failingGatewayConfig = { ...gatewayConfig, storagePath: uiDir };

    await expect(
      handleApplyGatewayVerifiedCapabilities(
        { ...ctx({ fields: { toolCalling: false } }), params: { modelId: "model-one" } },
        { ...deps, gatewayConfig: failingGatewayConfig },
      ),
    ).rejects.toThrow();
    expect(gatewayConfig.verifiedCapability("model-one")).toMatchObject({
      fields: { toolCalling: false },
    });
    expect(gatewayConfig.current()?.providers[0]?.baseUrl).toBe("https://gateway.example.com/v1");
    deps.store.close();
  });

  it("persists verified response-format support and makes it available to QI immediately", async () => {
    const uiDir = await tempDir("keiko-gw-response-format-ui-");
    const evidenceDir = await tempDir("keiko-gw-response-format-ev-");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (_url, init): Promise<Response> => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        readonly model?: string;
        readonly response_format?: unknown;
      };
      if (body.response_format !== undefined && body.model === "plain-chat") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "unsupported" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      const content =
        body.response_format === undefined
          ? "OK"
          : JSON.stringify({
              dimensions: [
                { name: "verifiability", score: 90, rationale: "ok" },
                { name: "atomicity", score: 90, rationale: "ok" },
                { name: "determinism", score: 90, rationale: "ok" },
                { name: "ac-fidelity", score: 90, rationale: "ok" },
              ],
              overallRationale: "ok",
            });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });

    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["schema-capable", "plain-chat"],
        }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(requiredCapability(requiredGatewayConfig(deps), "schema-capable")).toMatchObject({
        structuredOutput: true,
        supportsResponseFormat: true,
      });
      expect(requiredCapability(requiredGatewayConfig(deps), "plain-chat")).toMatchObject({
        structuredOutput: false,
        supportsResponseFormat: false,
      });
      expect(recommendQiModelPolicy(deps).judgeModelId).toBe("schema-capable");
      const persisted = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
      expect(persisted).toContain('"supportsResponseFormat": true');
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("KEIKO-0691: fails deterministically instead of crashing when the smoke-test fetch rejects with an ECONNREFUSED-shaped error", async () => {
    // Unreachable proxy simulation: every gateway fetch fails with an ECONNREFUSED-shaped
    // Error. handleGatewaySetup must return a deterministic RouteResult (non-2xx, non-crashing);
    // it must NEVER let the underlying fetch rejection propagate as an uncaught throw.
    const uiDir = await tempDir("keiko-gw-unreachable-ui-");
    const evidenceDir = await tempDir("keiko-gw-unreachable-ev-");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (): Promise<Response> => {
      const error = new Error("connect ECONNREFUSED 127.0.0.1:80") as Error & { code?: string };
      error.code = "ECONNREFUSED";
      return Promise.reject(error);
    };
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx(
          { baseUrl: "https://unreachable-proxy.example.invalid", apiKey: "example-secret-token" },
          "corr-unreachable-proxy",
        ),
        deps,
      );
      // The exact failure code is a downstream classification concern; the invariant this test
      // pins is that the handler completes with a deterministic 4xx/5xx RouteResult carrying an
      // error body (never an uncaught throw / 2xx-plus-empty body).
      expect(result.status).toBeGreaterThanOrEqual(400);
      const errorBody = result.body as { readonly error?: { readonly code?: unknown } };
      expect(errorBody.error?.code).toEqual(expect.any(String));
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("includes the request correlation id when the setup body is not an object", async () => {
    const uiDir = await tempDir("keiko-gw-invalid-ui-");
    const evidenceDir = await tempDir("keiko-gw-invalid-ev-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });

    const result = await handleGatewaySetup(ctx(null, "corr-invalid-setup-body"), deps);

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Request body must be a JSON object.",
          correlationId: "corr-invalid-setup-body",
        },
      },
    });
  });

  // KEIKO-0497 (#2901): pointing the product at an outbound endpoint — and possibly enabling the
  // private-network override — is a governance-relevant act that left NO evidence. The route
  // returned 200 and wrote nothing an operator could audit. Asserted against the real evidence
  // store on disk rather than a spy, so the record's on-disk shape is what is pinned.
  it("writes exactly one content-free audit record on a successful setup", async () => {
    const uiDir = await tempDir("keiko-gw-audit-ui-");
    const evidenceDir = await tempDir("keiko-gw-audit-ev-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model-large"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });

    const result = await handleGatewaySetup(
      ctx(
        { baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" },
        "corr-gw-audit",
      ),
      deps,
    );
    expect(result.status).toBe(200);

    const auditFiles = readdirSync(evidenceDir).filter((name) => name.startsWith("gateway-setup-"));
    expect(auditFiles).toHaveLength(1);
    const raw = readFileSync(join(evidenceDir, auditFiles[0] ?? ""), "utf8");
    expect(JSON.parse(raw) as unknown).toEqual({
      schemaVersion: "1",
      outcome: "candidate-accepted",
      timestamp: expect.any(String) as unknown,
      correlationId: "corr-gw-audit",
      // A resolvable name is not a literal IP, so the gateway's classifier returns nothing for it
      // and the record falls back to "public" rather than dropping the event.
      targetClass: "public",
      privateNetworkOverrideActive: false,
      providerCount: 1,
    });
    // The point of the record is that it is provably content-free: no endpoint, no credential.
    expect(raw).not.toContain("llm-gateway.example.com");
    expect(raw).not.toContain("example-secret-token");
    deps.store.close();
  });

  it("classifies a loopback target and records an active private-network override", async () => {
    const uiDir = await tempDir("keiko-gw-audit-loopback-ui-");
    const evidenceDir = await tempDir("keiko-gw-audit-loopback-ev-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV, KEIKO_ALLOW_PRIVATE_EGRESS: "true" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["local-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([modelIds[0] ?? "local-model"]),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "local-token" }, "corr-gw-loopback"),
      deps,
    );
    expect(result.status).toBe(200);

    const auditFiles = readdirSync(evidenceDir).filter((name) => name.startsWith("gateway-setup-"));
    expect(auditFiles).toHaveLength(1);
    const record = JSON.parse(
      readFileSync(join(evidenceDir, auditFiles[0] ?? ""), "utf8"),
    ) as Record<string, unknown>;
    expect(record.targetClass).toBe("loopback");
    expect(record.privateNetworkOverrideActive).toBe(true);
    deps.store.close();
  });

  // KEIKO-0884 pins, relocated (#3897): the acceptance record moved from an error-level
  // `server.diagnostic.failure` to its own registered info line, because a successful local setup
  // is not a failure. Each pin keeps its invariant — every accepted loopback target leaves exactly
  // one body-free record on the request's correlation, or the sanctioned unknown id — and now also
  // proves that no failure diagnostic is left behind.
  async function loopbackAcceptance(
    run: () => Promise<{ readonly status: number; readonly body: unknown }>,
    diagnostics: readonly ServerDiagnosticRecord[],
  ): Promise<ReturnType<typeof createBufferedServerLogSink>["events"][number]> {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await run();
      expect(result.status, JSON.stringify(result.body)).toBe(200);
    } finally {
      resetServerLogger();
    }
    const accepted = sink.events.filter((event) => event.op === "gateway.setup.target.accepted");
    expect(accepted).toHaveLength(1);
    const event = accepted[0];
    if (event === undefined) throw new Error("Expected a loopback acceptance line.");
    expect(event.level).toBe("info");
    expect(event.errorKind).toBeUndefined();
    expect(
      expectActivityLogProof(
        "gateway.setup.target.accepted.line",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({ targetClass: "loopback", completeness: "complete", loss: "none" });
    expect(diagnostics.map((record) => record.code)).not.toContain(
      "GATEWAY_SETUP_LOOPBACK_TARGET_ACCEPTED",
    );
    return event;
  }

  it("records a body-free activity line when a loopback candidate is accepted (KEIKO-0884, #3333)", async () => {
    // Loopback is the only egress class Gateway Setup accepts with no configuration signal, no log
    // line, and no opt-in trail (a deliberate product choice, not a defect). The gap is purely
    // observability: an operator investigating an unexpected acceptance has no record that a
    // loopback target was the one silently let through.
    const uiDir = await tempDir("keiko-gw-loopback-diag-ui-");
    const evidenceDir = await tempDir("keiko-gw-loopback-diag-ev-");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV, KEIKO_ALLOW_PRIVATE_EGRESS: "true" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["local-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([modelIds[0] ?? "local-model"]),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    const accepted = await loopbackAcceptance(
      () =>
        handleGatewaySetup(
          ctx(
            { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "local-token" },
            "corr-gw-loopback-diagnostic",
          ),
          deps,
        ),
      diagnostics,
    );
    expect(accepted.correlationId).toBe("corr-gw-loopback-diagnostic");
    // Body-free by construction: a closed class only, never the raw baseUrl/host/port.
    const serialized = JSON.stringify([accepted, diagnostics]);
    expect(serialized).not.toContain("127.0.0.1");
    expect(serialized).not.toContain("11434");
    expect(serialized).not.toContain("local-token");
    deps.store.close();
  });

  it("falls back to the sanctioned unknown-correlation id, never a fresh mint (Codex, #3348)", async () => {
    // AGENTS.md section 8: "The only sanctioned fallback is UNKNOWN_CORRELATION_ID -- never an
    // ad-hoc string, never a silently missing id." A minted randomUUID() would be a fresh,
    // unrecognizable identity that support-bundle clustering can never distinguish from a
    // separately spawned operation.
    const uiDir = await tempDir("keiko-gw-loopback-unknown-corr-ui-");
    const evidenceDir = await tempDir("keiko-gw-loopback-unknown-corr-ev-");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV, KEIKO_ALLOW_PRIVATE_EGRESS: "true" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["local-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([modelIds[0] ?? "local-model"]),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    // No correlation id argument: ctx() omits the field entirely, so RouteContext carries none.
    const loopbackLine = await loopbackAcceptance(
      () =>
        handleGatewaySetup(
          ctx({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "local-token" }),
          deps,
        ),
      diagnostics,
    );
    expect(loopbackLine.correlationId).toBe(UNKNOWN_CORRELATION_ID);
    // Guards against a future re-mint: a UUID never satisfies this shape.
    expect(loopbackLine.correlationId).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);

    // The PERSISTED audit record must key to the same identity as the diagnostics above. A minted
    // UUID here would split one request across two correlation identities, so the audit evidence
    // could never be joined back to that request's diagnostics in a support bundle.
    const auditFiles = readdirSync(evidenceDir).filter((name) => name.startsWith("gateway-setup-"));
    expect(auditFiles).toHaveLength(1);
    const auditRecord = JSON.parse(
      readFileSync(join(evidenceDir, auditFiles[0] ?? ""), "utf8"),
    ) as Record<string, unknown>;
    expect(auditRecord.correlationId).toBe(UNKNOWN_CORRELATION_ID);
    expect(auditRecord.correlationId).not.toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    deps.store.close();
  });

  it("records the loopback acceptance for a trailing-dot localhost target over https (Codex, #3348)", async () => {
    // classifyOutboundHost does exact string equality against "localhost" with no trailing-dot
    // normalization; gatewaySetupTargetClass (used by the success audit) already strips it, but
    // reportLoopbackTargetAccepted used to call classifyOutboundHost directly, so an accepted
    // "https://localhost.:PORT" candidate left no diagnostic even though the success audit
    // recorded it as loopback -- the same request disagreeing with itself.
    const uiDir = await tempDir("keiko-gw-loopback-dot-ui-");
    const evidenceDir = await tempDir("keiko-gw-loopback-dot-ev-");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["local-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([modelIds[0] ?? "local-model"]),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    const accepted = await loopbackAcceptance(
      () =>
        handleGatewaySetup(
          ctx(
            { baseUrl: "https://localhost.:8443/v1", apiKey: "local-token" },
            "corr-gw-dotted-loopback",
          ),
          deps,
        ),
      diagnostics,
    );
    expect(accepted.correlationId).toBe("corr-gw-dotted-loopback");
    const auditFiles = readdirSync(evidenceDir).filter((name) => name.startsWith("gateway-setup-"));
    expect(auditFiles).toHaveLength(1);
    const record = JSON.parse(
      readFileSync(join(evidenceDir, auditFiles[0] ?? ""), "utf8"),
    ) as Record<string, unknown>;
    // The activity line and the success audit must agree on the same request's classification.
    expect(record.targetClass).toBe("loopback");
    deps.store.close();
  });

  it("records the link-local/metadata override, not only the private-network one (Codex, #3201)", async () => {
    const uiDir = await tempDir("keiko-gw-audit-linklocal-ui-");
    const evidenceDir = await tempDir("keiko-gw-audit-linklocal-ev-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {
        ...VAULT_ENV,
        KEIKO_ALLOW_LINK_LOCAL_GATEWAY: "1",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["metadata-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([modelIds[0] ?? "metadata-model"]),
    });

    const result = await handleGatewaySetup(
      ctx(
        { baseUrl: "https://169.254.169.254/latest", apiKey: "metadata-token" },
        "corr-gw-linklocal",
      ),
      deps,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const auditFiles = readdirSync(evidenceDir).filter((name) => name.startsWith("gateway-setup-"));
    expect(auditFiles).toHaveLength(1);
    const record = JSON.parse(
      readFileSync(join(evidenceDir, auditFiles[0] ?? ""), "utf8"),
    ) as Record<string, unknown>;
    expect(record.targetClass).toBe("metadata");
    // The audit must not say "override off" while a link-local/metadata override was active — that
    // is the exact evidence gap Codex flagged. Either override, when active, records as true.
    expect(record.privateNetworkOverrideActive).toBe(true);
    deps.store.close();
  });

  it("does not turn a failed audit write into a 502 for a gateway that is already live (#3201)", async () => {
    const uiDir = await tempDir("keiko-gw-audit-failstore-ui-");
    const evidenceDir = await tempDir("keiko-gw-audit-failstore-ev-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["model-a"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([modelIds[0] ?? "model-a"]),
    });
    // Simulate an unavailable evidence directory AFTER buildUiHandlerDeps has captured the store.
    const originalPut = deps.evidenceStore.put.bind(deps.evidenceStore);
    let putCalls = 0;
    (deps.evidenceStore as { put: typeof deps.evidenceStore.put }).put = (
      _runId: string,
      _json: string,
    ): string => {
      putCalls += 1;
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };

    const result = await handleGatewaySetup(
      ctx(
        { baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" },
        "corr-fail",
      ),
      deps,
    );
    expect(result.status).toBe(200);
    // The gateway is live regardless — do not paper over that with a spurious 502.
    expect(deps.gatewayConfig?.present()).toBe(true);
    expect(putCalls).toBe(1);
    // Restore for the deps teardown to run cleanly.
    (deps.evidenceStore as { put: typeof deps.evidenceStore.put }).put = originalPut;
    deps.store.close();
  });

  it.each([
    ["localhost.", "loopback"],
    ["127.0.0.1.", "loopback"],
    ["https://internal.example/v1", "public"],
    ["not a url", "public"],
    ["https://169.254.169.254/", "metadata"],
    ["https://10.0.0.5/", "private"],
  ])("classifies %s as %s (KEIKO-0497 / #3201)", (input, expected) => {
    // Direct test of the classifier. Note: the URL validator's http-only loopback rejection (an
    // exact "localhost" string match) does reject a dotted "localhost." over http, but NOT over
    // https, where a dotted-loopback candidate reaches this classifier live — see the
    // "trailing-dot localhost target over https" diagnostic test above (Codex, #3348).
    const url = input.includes(":") ? input : `http://${input}:11434/v1`;
    expect(gatewaySetupTargetClass(url)).toBe(expected);
  });

  it("keeps a default that got no verdict configured as unverified and sends nothing to the next model (#4351)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-no-verdict-");
    const evidenceDir = await tempDir("keiko-gw-ev-no-verdict-");
    const originalFetch = globalThis.fetch;
    const seenModels: string[] = [];
    const fakeFetch: typeof fetch = (url, init) => {
      const href = fetchInputUrl(url);
      if (href.endsWith("/model/info")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (href.endsWith("/models"))
        return Promise.resolve(
          Response.json({ data: [{ id: "overloaded-default" }, { id: "would-answer" }] }),
        );
      const body = JSON.parse((init?.body as string | undefined) ?? "{}") as { model?: string };
      seenModels.push(body.model ?? "");
      if (body.model === "overloaded-default")
        return Promise.resolve(new Response("busy", { status: 503 }));
      return Promise.resolve(
        Response.json({
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        }),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      // An overloaded gateway gave no verdict: the default is not rejected and no other model is loaded.
      expect(seenModels).not.toContain("would-answer");
      expect(seenModels).toContain("overloaded-default");
      expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toContain(
        "overloaded-default",
      );
      expect(
        (result.body as { unverifiedChatModelIds?: readonly string[] }).unverifiedChatModelIds,
      ).toEqual(expect.arrayContaining(["overloaded-default", "would-answer"]));
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it.each([
    ["a thrown timeout", { code: ERROR_CODES.TIMEOUT }],
    ["a thrown rate limit", { code: ERROR_CODES.RATE_LIMIT }],
    ["a thrown gateway cancellation", { code: ERROR_CODES.CANCELLED }],
    ["a thrown 503", { httpStatus: 503 }],
  ])(
    "keeps a default that ended without a verdict (%s) configured as unverified and probes nothing else (#4351)",
    async (_name, failure) => {
      const uiDir = await tempDir("keiko-gw-ui-thrown-no-verdict-");
      const evidenceDir = await tempDir("keiko-gw-ev-thrown-no-verdict-");
      const calls: (readonly string[])[] = [];
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir,
        env: { ...VAULT_ENV },
        uiDbPath: join(uiDir, "keiko-ui.db"),
        gatewayModelDiscovery: () => Promise.resolve(["slow-default", "would-answer"]),
        gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
        gatewaySetupTester: (_config, modelIds) => {
          calls.push([...modelIds]);
          return Promise.reject(Object.assign(new Error("no verdict"), failure));
        },
      });
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      // One rule: the default is no rejection, it is kept unverified, and nothing else is probed.
      expect(calls).toEqual([["slow-default"]]);
      expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toEqual([
        "slow-default",
        "would-answer",
      ]);
      expect(
        (result.body as { unverifiedChatModelIds?: readonly string[] }).unverifiedChatModelIds,
      ).toEqual(["slow-default", "would-answer"]);
      deps.store.close();
    },
  );

  // A default whose check timed out is saved without a verdict. That is allowed only because (a) the
  // answer names it as not verified, (b) nothing is recorded as a successful observation and (c) the
  // product treats a request for it exactly like one for a model nobody checked: refused, not probed.
  it("saves a default without a verdict as not verified: named in the answer, no observation, refused by admission (#4351)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-no-verdict-admission-");
    const evidenceDir = await tempDir("keiko-gw-ev-no-verdict-admission-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["slow-default", "would-answer"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () =>
        Promise.reject(Object.assign(new Error("no verdict"), { code: ERROR_CODES.TIMEOUT })),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    // (a) The answer names every model that was not verified; the dialog says so in plain words.
    expect(
      (result.body as { unverifiedChatModelIds?: readonly string[] }).unverifiedChatModelIds,
    ).toEqual(["slow-default", "would-answer"]);
    // (b) Nothing is recorded as a successful observation: the tool-calling record says unverified
    // and no verified capability or readiness observation exists for the default.
    expect(
      currentGatewayConfig(deps)?.capabilities?.find((entry) => entry.id === "slow-default")
        ?.toolCallingVerification?.status,
    ).toBe("unverified");
    expect(deps.gatewayConfig?.verifiedCapability("slow-default")).toBeUndefined();
    expect(currentConversationReadinessObservation(deps, "slow-default")).not.toBe(true);
    // (c) A conversation request for it is refused like one for a model nobody checked, and the
    // refusal starts no check: admission only reads observations.
    const admission = captureConversationReadinessAdmission(deps, "slow-default");
    expect(admission).toMatchObject({
      status: 400,
      body: { error: { code: "CONVERSATION_MODEL_NOT_READY" } },
    });
    // The same holds for a coding run: it needs a positive current observation, and starts no check.
    expect(() =>
      admitCodingRunModel(
        currentGatewayConfig(deps),
        "slow-default",
        undefined,
        deps.gatewayConfig,
      ),
    ).toThrow(CodingRuntimeLaunchRejectedError);
    deps.store.close();
  });

  // A failure to reach the gateway at all is no verdict about a model: it never saves an unverified
  // default (that would persist a gateway nothing answered on), and the rest of the listing is not
  // probed either.
  it.each([
    ["a refused connection", "ECONNREFUSED"],
    ["an unknown host", "ENOTFOUND"],
    ["a TLS failure", ERROR_CODES.TLS_CA_FAILURE],
    ["an unreachable proxy", ERROR_CODES.PROXY_UNREACHABLE],
  ])(
    "fails closed and saves nothing when the gateway is not reached (%s) (#4351)",
    async (_name, code) => {
      const uiDir = await tempDir("keiko-gw-ui-unreached-");
      const evidenceDir = await tempDir("keiko-gw-ev-unreached-");
      const calls: string[] = [];
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir,
        env: { ...VAULT_ENV },
        uiDbPath: join(uiDir, "keiko-ui.db"),
        gatewayModelDiscovery: () => Promise.resolve(["slow-default", "would-answer"]),
        gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
        gatewaySetupTester: (config, modelIds) => {
          calls.push(`${config.providers[0]?.baseUrl ?? ""}|${modelIds.join(",")}`);
          return Promise.reject(Object.assign(new Error("not reached"), { code }));
        },
      });
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(502);
      expect(deps.gatewayConfig?.present()).toBe(false);
      // Every base URL was tried with the default only; no other model was ever probed.
      expect(calls.length).toBeGreaterThan(1);
      expect(calls.every((call) => call.endsWith("|slow-default"))).toBe(true);
      deps.store.close();
    },
  );

  it.each([
    ["a refused connection", "ECONNREFUSED"],
    ["a socket timeout", "ETIMEDOUT"],
  ])(
    "falls back to the next base URL when the first is not reached (%s) and verifies the default there (#4351)",
    async (_name, code) => {
      const uiDir = await tempDir("keiko-gw-ui-url-fallback-");
      const evidenceDir = await tempDir("keiko-gw-ev-url-fallback-");
      const calls: string[] = [];
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir,
        env: { ...VAULT_ENV },
        uiDbPath: join(uiDir, "keiko-ui.db"),
        gatewayModelDiscovery: () => Promise.resolve(["slow-default", "would-answer"]),
        gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
        gatewaySetupTester: (config, modelIds) => {
          const baseUrl = config.providers[0]?.baseUrl ?? "";
          calls.push(`${baseUrl}|${modelIds.join(",")}`);
          return baseUrl.endsWith("/v1")
            ? Promise.resolve([...modelIds])
            : Promise.reject(Object.assign(new Error("not reached"), { code }));
        },
      });
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      // The first URL got the default only and was abandoned; the second one verified the default,
      // and the answer there is a real verdict, not an unverified keep.
      expect(calls[0]).toMatch(/^https:\/\/llm-gateway\.example\.com\/?\|slow-default$/);
      expect(calls.at(-1)).toMatch(/\/v1\|slow-default$/);
      expect(
        (result.body as { unverifiedChatModelIds?: readonly string[] }).unverifiedChatModelIds ??
          [],
      ).not.toContain("slow-default");
      expect(requiredGatewayConfig(deps).providers[0]?.baseUrl).toMatch(/\/v1$/);
      deps.store.close();
    },
  );

  it("drops a discovered wildcard route by its shape, with its own diagnostic and no request (#4351)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-wildcard-");
    const evidenceDir = await tempDir("keiko-gw-ev-wildcard-");
    const calls: (readonly string[])[] = [];
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      gatewayModelDiscovery: () => Promise.resolve(["good-chat", "openai/*", "other-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        calls.push([...modelIds]);
        return Promise.resolve([modelIds[0] ?? ""]);
      },
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(calls.flat()).not.toContain("openai/*");
    expect(
      (result.body as { droppedChatModelIds?: readonly string[] }).droppedChatModelIds,
    ).toEqual(["openai/*"]);
    const wildcard = diagnostics.find(
      (record) => record.code === "GATEWAY_DISCOVERY_WILDCARD_ROUTES_DROPPED",
    );
    expect(wildcard).toMatchObject({ droppedChatModelCount: 1 });
    // The wildcard is not "answered and rejected" by the gateway: that wording stays for real rejections.
    expect(
      diagnostics.some(
        (record) =>
          record.code === "GATEWAY_DISCOVERY_UNUSABLE_MODELS" &&
          (record as { droppedChatModelCount?: number }).droppedChatModelCount !== undefined,
      ),
    ).toBe(false);
    deps.store.close();
  });

  it("never calls the tester with an empty list when only wildcard routes were discovered (#4351)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-wildcard-only-");
    const evidenceDir = await tempDir("keiko-gw-ev-wildcard-only-");
    const calls: (readonly string[])[] = [];
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      gatewayModelDiscovery: () => Promise.resolve(["openai/*", "anthropic/*"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        calls.push([...modelIds]);
        return Promise.resolve([...modelIds]);
      },
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(calls).toEqual([]);
    expect(result.status).toBe(502);
    // The failure says why, in its own words, not as a generic smoke-test refusal ...
    expect(JSON.stringify(result.body)).toContain("only wildcard route patterns");
    expect(JSON.stringify(result.body)).not.toContain("chat smoke test");
    // ... and the drop is on record even though setup failed before any admission.
    expect(
      diagnostics.find((record) => record.code === "GATEWAY_DISCOVERY_WILDCARD_ROUTES_DROPPED"),
    ).toMatchObject({ droppedChatModelCount: 2 });
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("does not judge a deployment the person named by its shape (#4351)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-wildcard-named-");
    const evidenceDir = await tempDir("keiko-gw-ev-wildcard-named-");
    const calls: (readonly string[])[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["named-chat", "named-star-*"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        calls.push([...modelIds]);
        return Promise.resolve([...modelIds]);
      },
    });
    await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        deploymentNames: ["named-chat", "named-star-*"],
      }),
      deps,
    );
    // A named deployment keeps the full round, whatever its spelling.
    expect(calls[0]).toEqual(["named-chat", "named-star-*"]);
    deps.store.close();
  });

  it("tests the models a request asserts once, not on every step of the walk (#4351)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-asserted-once-");
    const evidenceDir = await tempDir("keiko-gw-ev-asserted-once-");
    const calls: (readonly string[])[] = [];
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      gatewayModelDiscovery: () => Promise.resolve(["text-chat", "second-chat", "vision-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        calls.push([...modelIds]);
        // The default is rejected; the next model answers.
        return calls.length === 1
          ? Promise.reject(new Error("model rejected"))
          : Promise.resolve([modelIds[0] ?? ""]);
      },
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        imageInputModelIds: ["vision-chat"],
      }),
      deps,
    );
    // The asserted model is tested with the first step only; a later step of the same walk never
    // repeats it (a later whole-verification retry on another base URL is a separate attempt).
    expect(calls.slice(0, 2)).toEqual([["text-chat", "vision-chat"], ["second-chat"]]);
    // The gateway rejected that whole first step, so the asserted model is reported as dropped with
    // the default; the diagnostic counts both, and neither is tested again.
    expect(
      diagnostics.find((record) => record.code === "GATEWAY_DISCOVERY_UNUSABLE_MODELS"),
    ).toMatchObject({ droppedChatModelCount: 2 });
    // The request claimed image input for a model that was never tested, and Setup never stores a
    // capability claim for an untested model: it fails closed with 502, by design.
    expect(result.status).toBe(502);
    deps.store.close();
  });

  it("tests, stores, and activates a local gateway config without returning secrets", async () => {
    const uiDir = await tempDir("keiko-gw-ui-");
    const evidenceDir = await tempDir("keiko-gw-ev-");
    const storagePath = join(uiDir, "keiko.config.json");
    writeFileSync(storagePath, "stale-config\n", "utf8");
    const initialStat = statSync(storagePath);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve([
          "example-chat-model-large",
          "example-chat-model-fast",
          "example-vision-model",
        ]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect((result.body as { testedModelIds?: readonly string[] }).testedModelIds).toEqual([
      "example-chat-model-large",
    ]);
    // #4351: the default is the only model verified; the other listed chat models are configured as
    // listed and unverified, without an inference request.
    expect(currentGatewayConfig(deps)?.providers).toHaveLength(3);
    expect(deps.gatewayConfig?.present()).toBe(true);
    const savedPath = deps.gatewayConfig?.storagePath;
    expect(savedPath).toBeDefined();
    expect(existsSync(savedPath ?? "")).toBe(true);
    const saved = readFileSync(savedPath ?? "", "utf8");
    // Issue #1320: the persisted config holds only non-secret metadata + a stable secret reference.
    expect(saved).not.toContain("example-secret-token");
    expect(saved).toContain("apiKeySecretRef");
    expect(saved).toContain("cred:example-chat-model-large");
    expect(saved).toContain("example-chat-model-large");
    // Settings reports the listed models no request reached as unverified, and their tool-calling
    // record carries the same closed "unverified" state a model kept without an answer carries.
    expectListedModelsReportedUnverified(deps, result.body);
    // Listed, unverified models are persisted as listed: no secret rides with them.
    expect(saved).toContain("example-chat-model-fast");
    expect(saved).toContain("example-vision-model");
    // The credential lives in the encrypted vault next to the config — sealed, never plaintext.
    const vaultStore = readFileSync(
      join(uiDir, "credentials", "provider-credentials.vault"),
      "utf8",
    );
    expect(vaultStore).not.toContain("example-secret-token");
    expect(vaultStore).toContain("cred:example-chat-model-large");
    // The in-memory runtime config still carries the real, resolved credential for live calls.
    expect(firstProviderApiKey(deps)).toBe("example-secret-token");
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(JSON.stringify(result.body)).not.toContain("https://llm-gateway.example.com");
    if (process.platform !== "win32") {
      expect(statSync(savedPath ?? "").mode & 0o777).toBe(0o600);
      expect(statSync(savedPath ?? "").ino).not.toBe(initialStat.ino);
    }
    deps.store.close();
  });

  it("persists an optional gateway request timeout for slow OpenAI-compatible deployments", async () => {
    const uiDir = await tempDir("keiko-gw-ui-timeout-");
    const evidenceDir = await tempDir("keiko-gw-ev-timeout-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        timeoutMs: 120_000,
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.providers[0]?.timeoutMs).toBe(120_000);
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    expect(saved).toContain('"timeoutMs": 120000');
    deps.store.close();
  });

  // #4351: the explicit check lifts the conversational default, never a timeout a person named. A
  // timeout Setup chose for the person is not theirs, whichever way the configuration is rewritten.
  describe("who named the request timeout (explicit-check lift)", () => {
    async function setupDeps(label: string): Promise<UiHandlerDeps> {
      return buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: await tempDir(`keiko-gw-ev-${label}-`),
        env: { ...VAULT_ENV },
        uiDbPath: join(await tempDir(`keiko-gw-ui-${label}-`), "keiko-ui.db"),
        gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
        gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
        gatewaySetupTester: (_config, modelIds) =>
          Promise.resolve([modelIds[0] ?? "example-chat-model"]),
      });
    }

    function checkTimeoutMs(deps: UiHandlerDeps): number | undefined {
      const provider = currentGatewayConfig(deps)?.providers[0];
      return provider === undefined
        ? undefined
        : probeProvider(provider, "chat", undefined).timeoutMs;
    }

    it("lifts a model added without a timeout, through the real Setup write and a later rewrite", async () => {
      const deps = await setupDeps("timeout-defaulted");
      const first = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(first.status).toBe(200);
      expect(currentGatewayConfig(deps)?.providers[0]?.timeoutMs).toBe(30_000);
      expect(checkTimeoutMs(deps)).toBe(EXPLICIT_CHECK_TIMEOUT_FLOOR_MS);
      // A later Setup save that names no timeout rewrites the stored provider and keeps that.
      const updated = await handleGatewaySetup(ctx({ preserveExisting: true }), deps);
      expect(updated.status).toBe(200);
      expect(checkTimeoutMs(deps)).toBe(EXPLICIT_CHECK_TIMEOUT_FLOOR_MS);
      deps.store.close();
    });

    it("keeps a timeout a person named, at the default's value too, through a later rewrite", async () => {
      const deps = await setupDeps("timeout-named");
      const first = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          timeoutMs: 30_000,
        }),
        deps,
      );
      expect(first.status).toBe(200);
      expect(checkTimeoutMs(deps)).toBe(30_000);
      const updated = await handleGatewaySetup(ctx({ preserveExisting: true }), deps);
      expect(updated.status).toBe(200);
      expect(checkTimeoutMs(deps)).toBe(30_000);
      deps.store.close();
    });
  });

  it("updates only the gateway request timeout without re-running setup smoke tests", async () => {
    const uiDir = await tempDir("keiko-gw-ui-timeout-update-");
    const evidenceDir = await tempDir("keiko-gw-ev-timeout-update-");
    let smokeCalls = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        smokeCalls += 1;
        return Promise.resolve([modelIds[0] ?? "example-chat-model"]);
      },
    });

    const first = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(first.status).toBe(200);
    expect(smokeCalls).toBe(1);

    const updated = await handleGatewaySetup(
      ctx({ preserveExisting: true, timeoutMs: 120_000 }),
      deps,
    );

    expect(updated.status).toBe(200);
    expect(smokeCalls).toBe(1);
    expect(currentGatewayConfig(deps)?.providers[0]?.timeoutMs).toBe(120_000);
    deps.store.close();
  });

  it("refuses a changed gateway URL that would inherit the stored token (exfiltration guard)", async () => {
    // Review finding on #3031: in update mode a submitted base URL that differs from the stored
    // one, with no fresh token beside it, would send the STORED token to the NEW endpoint during
    // verification — a supplied keiko.config.json (or a typo'd URL) could exfiltrate it. The
    // refusal is server-side so no client path can bypass it.
    const uiDir = await tempDir("keiko-gw-ui-fresh-token-");
    const evidenceDir = await tempDir("keiko-gw-ev-fresh-token-");
    let smokeCalls = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        smokeCalls += 1;
        return Promise.resolve([modelIds[0] ?? "example-chat-model"]);
      },
    });

    const first = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(first.status).toBe(200);
    expect(smokeCalls).toBe(1);

    const hijacked = await handleGatewaySetup(
      ctx({ preserveExisting: true, baseUrl: "https://attacker.example.com/v1" }),
      deps,
    );
    expect(hijacked.status).toBe(400);
    expect(JSON.stringify(hijacked.body)).toContain("GATEWAY_URL_CHANGE_REQUIRES_TOKEN");
    // The stored token never reached any verification against the new endpoint.
    expect(smokeCalls).toBe(1);

    // An EMPTY or blank submitted token is the same as a missing one — it must not slip the
    // stored credential past the guard either (review finding on #3031).
    for (const blankToken of ["", "   "]) {
      const blanked = await handleGatewaySetup(
        ctx({
          preserveExisting: true,
          baseUrl: "https://attacker.example.com/v1",
          apiKey: blankToken,
        }),
        deps,
      );
      expect(blanked.status).toBe(400);
      expect(JSON.stringify(blanked.body)).toContain("GATEWAY_URL_CHANGE_REQUIRES_TOKEN");
    }
    expect(smokeCalls).toBe(1);
    expect(currentGatewayConfig(deps)?.providers[0]?.baseUrl).toBe(
      "https://llm-gateway.example.com/v1",
    );

    // A fresh token beside the new URL is the legitimate path and still works.
    const legitimate = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://new-gateway.example.com/v1",
        apiKey: "fresh-secret-token",
      }),
      deps,
    );
    expect(legitimate.status).toBe(200);
    expect(currentGatewayConfig(deps)?.providers[0]?.baseUrl).toBe(
      "https://new-gateway.example.com/v1",
    );
    deps.store.close();
  });

  it("refuses a changed voice endpoint that would inherit the stored credential", async () => {
    // Same exfiltration class as the main gateway; the voice path's EXISTING replace guard owns
    // this refusal — pinned here so the class stays closed on both connections.
    const uiDir = await tempDir("keiko-gw-ui-voice-fresh-");
    const evidenceDir = await tempDir("keiko-gw-ev-voice-fresh-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });

    const initial = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(initial.status).toBe(200);
    const voiceStored = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://voice-gateway.example.com/openai/v1",
        voiceApiKey: "voice-secret-token",
        voiceApiKeyHeaderName: "api-key",
        voiceModelId: "keiko-stt",
        voiceProviderLocality: "azure-foundry",
      }),
      deps,
    );
    expect(voiceStored.status).toBe(200);

    const hijacked = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://attacker-voice.example.com/openai/v1",
        voiceModelId: "keiko-stt",
      }),
      deps,
    );
    expect(hijacked.status).toBe(400);
    expect(JSON.stringify(hijacked.body)).toContain(
      "Replacing an audio endpoint requires a fresh audio credential.",
    );
    const preserved = requiredGatewayConfig(deps);
    expect(preserved.providers.find((provider) => provider.modelId === "keiko-stt")?.baseUrl).toBe(
      "https://voice-gateway.example.com/openai/v1",
    );
    deps.store.close();
  });

  it("stores optional voice dictation credentials as an STT-only provider in update mode", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-");
    const evidenceDir = await tempDir("keiko-gw-ev-voice-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });

    const initial = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );
    expect(initial.status).toBe(200);

    const updated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://voice-gateway.example.com/openai/v1",
        voiceApiKey: "voice-secret-token",
        voiceApiKeyHeaderName: "api-key",
        voiceModelId: "keiko-stt",
        voiceProviderLocality: "azure-foundry",
      }),
      deps,
    );

    expect(updated.status).toBe(200);
    const config = currentGatewayConfig(deps);
    if (config === undefined) throw new Error("expected saved gateway config");
    expect(config.providers.map((provider) => provider.modelId)).toEqual([
      "example-chat-model",
      "keiko-stt",
    ]);
    const voiceProvider = config.providers.find((provider) => provider.modelId === "keiko-stt");
    expect(voiceProvider?.apiKey).toBe("voice-secret-token");
    expect(voiceProvider?.apiKeyHeaderName).toBe("api-key");
    const voiceCapability = config.capabilities?.find(
      (capability) => capability.id === "keiko-stt",
    );
    expect(voiceCapability).toMatchObject({
      kind: "voice",
      supportsSpeechInput: true,
      voiceProviderLocality: "azure-foundry",
      workflowEligible: false,
    });
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    expect(saved).not.toContain("voice-secret-token");
    expect(saved).toContain("cred:keiko-stt");
    expect(saved).toContain('"kind": "voice"');
    deps.store.close();
  });

  it("marks a voice provider on the verified connection and drops the mark on a voice-only key rotation", async () => {
    // Review finding on #4464: `gateway-managed` locality is no proof the voice provider shares the
    // gateway credential; only the mark Gateway Setup writes from the verified connection is.
    const uiDir = await tempDir("keiko-gw-ui-voice-origin-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-origin-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const initial = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceSpeechToTextModelId: "shared-stt",
      }),
      deps,
    );
    expect(initial.status).toBe(200);
    expect(requiredProvider(requiredGatewayConfig(deps), "shared-stt").credentialOrigin).toBe(
      "gateway-connection",
    );
    expect(requiredProvider(requiredGatewayConfig(deps), "example-chat-model")).not.toHaveProperty(
      "credentialOrigin",
    );

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceApiKey: "voice-only-token",
        voiceSpeechToTextModelId: "shared-stt",
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const voice = requiredProvider(requiredGatewayConfig(deps), "shared-stt");
    expect(voice.apiKey).toBe("voice-only-token");
    expect(voice).not.toHaveProperty("credentialOrigin");
    deps.store.close();
  });

  it("keeps the verified-connection mark through a capability-only rewrite and drops it when the connection moved", async () => {
    // Review finding on #4464: a later verified-capability save reserialized every provider through
    // `rawConfigFromCurrent`, which copied `catalogOrigin` but not `credentialOrigin`, so the team
    // export classified the unchanged shared voice provider as foreign.
    const uiDir = await tempDir("keiko-gw-ui-voice-origin-resave-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-origin-resave-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const initial = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceSpeechToTextModelId: "shared-stt",
      }),
      deps,
    );
    expect(initial.status).toBe(200);
    const config = requiredGatewayConfig(deps);

    const resaved = parseGatewayConfig(rawConfigFromCurrent(config, undefined));
    // #4821: the operator's central embedding model survives every setup rewrite.
    const central = { ...requiredProvider(config, "example-chat-model"), modelId: "central-model" };
    expect(
      parseGatewayConfig(
        rawConfigFromCurrent(
          {
            ...config,
            providers: [...config.providers, central],
            retrieval: { embeddingModelId: central.modelId },
          },
          undefined,
        ),
      ).retrieval,
    ).toEqual({ embeddingModelId: "central-model" });
    expect(requiredProvider(resaved, "shared-stt").credentialOrigin).toBe("gateway-connection");
    expect(requiredProvider(resaved, "example-chat-model")).not.toHaveProperty("credentialOrigin");

    const moved = parseGatewayConfig(
      rawConfigFromCurrent(
        {
          ...config,
          providers: config.providers.map((provider) =>
            provider.modelId === "shared-stt"
              ? { ...provider, apiKey: "voice-only-token" }
              : provider,
          ),
        },
        undefined,
      ),
    );
    expect(requiredProvider(moved, "shared-stt")).not.toHaveProperty("credentialOrigin");
    deps.store.close();
  });

  it("rejects new voice credentials without an explicit deployment role", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-no-role-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-no-role-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
          deps,
        )
      ).status,
    ).toBe(200);

    const result = await handleGatewaySetup(
      ctx(
        {
          preserveExisting: true,
          voiceBaseUrl: "https://audio.example.com/v1",
          voiceApiKey: "audio-token",
        },
        "corr-explicit-voice-role",
      ),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "At least one explicit voice deployment is required.",
          correlationId: "corr-explicit-voice-role",
        },
      },
    });
    expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toEqual([
      "example-chat-model",
    ]);
    deps.store.close();
  });

  it("rejects Semantic VAD when no Realtime deployment is configured", async () => {
    const uiDir = await tempDir("keiko-gw-ui-semantic-no-realtime-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-semantic-no-realtime-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
          deps,
        )
      ).status,
    ).toBe(200);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "transcribe-model",
        voiceSupportsSemanticTurnDetection: true,
      }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: "Semantic turn detection requires a Realtime voice deployment.",
      },
    });
    deps.store.close();
  });

  it("persists speech-synthesis instruction support submitted with a Speech output deployment", async () => {
    // Review finding on #3037: supportsSpeechSynthesisInstructions is a behavior-bearing
    // canonical voice flag (config parser: requires supportsSpeechOutput), but the setup
    // request had no field for it — an uploaded config declaring it reported success and the
    // rebuilt capability silently lost instruction support.
    const uiDir = await tempDir("keiko-gw-ui-synthesis-instructions-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-synthesis-instructions-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechOutputModelId: "speech-model",
        voiceOutputVoiceId: "ash",
        voiceSupportsSpeechSynthesisInstructions: true,
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "speech-model",
    );
    expect(capability?.supportsSpeechSynthesisInstructions).toBe(true);
    deps.store.close();
  });

  it("rejects speech-synthesis instructions without a Speech output deployment", async () => {
    // The canonical parser requires supportsSpeechOutput for the flag — accepting it against an
    // STT-only submission would either fail deep in the provider validation with an opaque
    // message or silently drop the declaration.
    const uiDir = await tempDir("keiko-gw-ui-synthesis-no-tts-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-synthesis-no-tts-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "transcribe-model",
        voiceSupportsSpeechSynthesisInstructions: true,
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message: "Speech-synthesis instructions require a Speech output deployment.",
      },
    });
    deps.store.close();
  });

  it("carries a submitted synthesis tri-state through the preserve-mode provider merge", async () => {
    // Codex finding on #3041: mergedGeneratedVoiceCapabilities rebuilt the merged capability set
    // without supportsSpeechSynthesisInstructions, so on a preserve-mode update of an EXISTING
    // speech-output provider the submitted true could not enable (and false could not clear) the
    // stored flag even though the request returned success.
    const uiDir = await tempDir("keiko-gw-ui-synthesis-merge-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-synthesis-merge-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const fresh = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechOutputModelId: "speech-model",
        voiceOutputVoiceId: "ash",
      }),
      deps,
    );
    expect(fresh.status).toBe(200);

    // Enable on the EXISTING provider (merge path) — same model, same connection.
    const enabled = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceSpeechOutputModelId: "speech-model",
        voiceOutputVoiceId: "ash",
        voiceSupportsSpeechSynthesisInstructions: true,
      }),
      deps,
    );
    expect(enabled.status).toBe(200);
    const flagAfterEnable = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "speech-model",
    )?.supportsSpeechSynthesisInstructions;
    expect(flagAfterEnable).toBe(true);

    // And the explicit clear must travel the same path.
    const cleared = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceSpeechOutputModelId: "speech-model",
        voiceOutputVoiceId: "ash",
        voiceSupportsSpeechSynthesisInstructions: false,
      }),
      deps,
    );
    expect(cleared.status).toBe(200);
    const flagAfterClear = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "speech-model",
    )?.supportsSpeechSynthesisInstructions;
    expect(flagAfterClear).not.toBe(true);
    deps.store.close();
  });

  it("never attaches the Mistral tool-calling note to an embedding capability", async () => {
    // Review finding on #3042: the note is CHAT-specific ("until endpoint readiness verifies
    // it"), but the Mistral defaults ran on every model id containing "mistral". A stored
    // mistral-embed rebuilt at the same endpoint is a known embedding whose toolCalling: false
    // is correct by kind — appending the chat note there is misleading metadata a routine save
    // must not introduce.
    const uiDir = await tempDir("keiko-gw-ui-mistral-embed-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-mistral-embed-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "mistral-embed",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: {
              id: "mistral-embed",
              kind: "embedding",
              contextWindow: 8_192,
              maxOutputTokens: 0,
              toolCalling: false,
              structuredOutput: false,
              streaming: false,
              supportsImageInput: false,
              supportsDocumentInput: false,
              workflowEligible: false,
              costClass: "low",
              latencyClass: "fast",
              throughputHint: "embedding deployment",
              preferredUseCases: ["Embeddings"],
              knownLimitations: [],
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    // A credential rotation takes the VERIFIED rebuild path, where the setup capability
    // defaults (and the Mistral note) are applied — the settings-only path never reaches them.
    const saved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        apiKey: "example-rotated-token",
        deploymentNames: ["example-chat", "mistral-embed"],
        embeddingModelIds: ["mistral-embed"],
      }),
      deps,
    );
    expect(saved.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "mistral-embed",
    );
    expect(capability?.kind).toBe("embedding");
    expect(capability?.knownLimitations ?? []).not.toContain(
      "Tool calling is disabled by default for Mistral deployments until endpoint readiness verifies it",
    );
    deps.store.close();
  });

  it("keeps a stored disabled streaming across a preserve-mode endpoint move", async () => {
    // Review finding on #3042: the endpoint-move carry-over preserved only toolCalling, so a
    // readiness-recorded streaming: false was restored to the permissive chat default (true)
    // at the new endpoint — and the setup smoke test performs buffered chat only, so nothing
    // observed streaming there. Both permissive defaults must survive the move.
    const uiDir = await tempDir("keiko-gw-ui-streaming-move-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-streaming-move-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://old.example.com/v1",
            apiKey: "old-token",
            capability: {
              id: "example-chat",
              kind: "chat",
              contextWindow: 128_000,
              maxOutputTokens: 4_096,
              toolCalling: true,
              structuredOutput: true,
              streaming: false,
              supportsImageInput: false,
              supportsDocumentInput: false,
              workflowEligible: false,
              costClass: "low",
              latencyClass: "fast",
              throughputHint: "t",
              preferredUseCases: ["Chat"],
              knownLimitations: [],
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const moved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://new.example.com/v1",
        apiKey: "new-token",
        deploymentNames: ["example-chat"],
      }),
      deps,
    );
    expect(moved.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "example-chat",
    );
    expect(capability?.streaming).toBe(false);
    deps.store.close();
  });

  it("does not carry a stored disabled toolCalling into a non-preserving fresh setup", async () => {
    // Review finding on #3042: the endpoint-move restriction is PRESERVE semantics — a fresh
    // replacement (preserveExisting omitted) deliberately treats stored capabilities as absent
    // like every stored list on this route, so the same deployment id on a new endpoint starts
    // from the chat default until verification says otherwise.
    const uiDir = await tempDir("keiko-gw-ui-fresh-toolcalling-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-fresh-toolcalling-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://old.example.com/v1",
            apiKey: "old-token",
            capability: {
              id: "example-chat",
              kind: "chat",
              contextWindow: 128_000,
              maxOutputTokens: 4_096,
              toolCalling: false,
              structuredOutput: true,
              streaming: true,
              supportsImageInput: false,
              supportsDocumentInput: false,
              workflowEligible: false,
              costClass: "low",
              latencyClass: "fast",
              throughputHint: "t",
              preferredUseCases: ["Chat"],
              knownLimitations: [],
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const replaced = await handleGatewaySetup(
      ctx({
        baseUrl: "https://new.example.com/v1",
        apiKey: "new-token",
        deploymentNames: ["example-chat"],
      }),
      deps,
    );
    expect(replaced.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "example-chat",
    );
    expect(capability?.toolCalling).toBe(false);
    deps.store.close();
  });

  it("refuses an audio endpoint move that leaves a stored protocol undefined", async () => {
    // Codex finding on #3042: voiceConnectionEndpointOptions correctly refuses to carry a
    // stored endpointStyle across a base-URL change, and the dialog submitted the protocol only
    // while the form still pointed at an UPLOADED url — so a manual Azure-to-Azure move saved a
    // voice provider with no style at all, and every audio call then took the OpenAI-compatible
    // URL shape. The save must refuse instead of silently degrading the protocol.
    const uiDir = await tempDir("keiko-gw-ui-voice-move-protocol-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-move-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "azure-tts",
            baseUrl: "https://old-voice.example.com",
            apiKey: "voice-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: {
              id: "azure-tts",
              kind: "voice",
              contextWindow: 0,
              maxOutputTokens: 0,
              toolCalling: false,
              structuredOutput: false,
              streaming: false,
              supportsImageInput: false,
              supportsDocumentInput: false,
              workflowEligible: false,
              supportsSpeechOutput: true,
              voiceProviderLocality: "azure-foundry",
              costClass: "low",
              latencyClass: "fast",
              throughputHint: "azure voice deployment",
              preferredUseCases: ["Speech output"],
              knownLimitations: [],
            },
            voiceProfiles: [{ persona: "neutral", voiceId: "ash" }],
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const moved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://new-voice.example.com",
        voiceApiKey: "moved-voice-token",
        voiceSpeechOutputModelId: "azure-tts",
        voiceOutputVoiceId: "ash",
        // The migration guard already demands an explicit locality; supplying it takes the
        // request past that check so this pin exercises the PROTOCOL question behind it.
        voiceProviderLocality: "azure-foundry",
      }),
      deps,
    );

    expect(moved).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(JSON.stringify(moved.body)).toMatch(/endpoint (style|protocol)/i);
    // The stored provider keeps its protocol — nothing was degraded by the refusal.
    const stored = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-tts",
    );
    expect(stored?.endpointStyle).toBe("azure-openai-deployment");
    deps.store.close();
  });

  it("accepts an audio endpoint move that states the protocol for the new host", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-move-stated-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-move-stated-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "azure-tts",
            baseUrl: "https://old-voice.example.com",
            apiKey: "voice-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: {
              id: "azure-tts",
              kind: "voice",
              contextWindow: 0,
              maxOutputTokens: 0,
              toolCalling: false,
              structuredOutput: false,
              streaming: false,
              supportsImageInput: false,
              supportsDocumentInput: false,
              workflowEligible: false,
              supportsSpeechOutput: true,
              voiceProviderLocality: "azure-foundry",
              costClass: "low",
              latencyClass: "fast",
              throughputHint: "azure voice deployment",
              preferredUseCases: ["Speech output"],
              knownLimitations: [],
            },
            voiceProfiles: [{ persona: "neutral", voiceId: "ash" }],
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const moved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://new-voice.example.com",
        voiceApiKey: "moved-voice-token",
        voiceSpeechOutputModelId: "azure-tts",
        voiceOutputVoiceId: "ash",
        voiceProviderLocality: "azure-foundry",
        voiceEndpointStyle: "azure-openai-deployment",
        voiceApiVersion: "2025-04-01-preview",
      }),
      deps,
    );

    expect(moved.status).toBe(200);
    const saved = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-tts",
    );
    expect(saved?.baseUrl).toBe("https://new-voice.example.com");
    expect(saved?.endpointStyle).toBe("azure-openai-deployment");
    expect(saved?.apiVersion).toBe("2025-04-01-preview");
    deps.store.close();
  });

  it("persists the submitted voice endpoint protocol on a fresh setup", async () => {
    // A fresh save has no stored template, so without the explicit fields an Azure speech
    // endpoint would be persisted shapeless and every audio call would take the
    // OpenAI-compatible URL form instead of the deployment path (#3037).
    const uiDir = await tempDir("keiko-gw-ui-voice-endpoint-style-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-endpoint-style-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://speech.cognitiveservices.example.com",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "transcribe-model",
        voiceEndpointStyle: "azure-openai-deployment",
        voiceApiVersion: "2025-03-01-preview",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const saved = requiredGatewayConfig(deps);
    const voiceProvider = saved.providers.find(
      (provider) => provider.modelId === "transcribe-model",
    );
    expect(voiceProvider?.endpointStyle).toBe("azure-openai-deployment");
    expect(voiceProvider?.apiVersion).toBe("2025-03-01-preview");
    expect(
      saved.capabilities?.find((capability) => capability.id === "transcribe-model")
        ?.voiceProviderLocality,
    ).toBe("azure-foundry");
    deps.store.close();
  });

  it("rejects an unsupported voiceEndpointStyle instead of persisting it", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-endpoint-bad-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-endpoint-bad-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://speech.cognitiveservices.example.com",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "transcribe-model",
        voiceEndpointStyle: "soap-rpc",
      }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: { code: "BAD_REQUEST", message: "voiceEndpointStyle is not supported." },
    });
    deps.store.close();
  });

  it("fails closed when the submitted endpoint style demands an api version", async () => {
    // The style/apiVersion pairing rule lives in the shared config parser; the setup path must
    // surface it as a 400 instead of persisting a provider the gateway cannot call.
    const uiDir = await tempDir("keiko-gw-ui-voice-endpoint-pair-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-endpoint-pair-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://speech.cognitiveservices.example.com",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "transcribe-model",
        voiceEndpointStyle: "azure-openai-deployment",
      }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: {
        code: "BAD_REQUEST",
        message:
          'providers[0].apiVersion is required when providers[0].endpointStyle is "azure-openai-deployment"',
      },
    });
    deps.store.close();
  });

  it("replaces the whole audio protocol when a new style is stated on the same endpoint", async () => {
    // Review finding on #3048: the endpoint options were a spread merge, so a stored Azure api
    // version survived a switch to openai-compatible on the SAME URL. The canonical parser
    // refuses that pair, so a correction the dialog showed as accepted came back a 400. A stated
    // style replaces the protocol, exactly as it does on the generic side.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-atomic-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-voice-atomic-protocol-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "azure-stt",
            baseUrl: "https://speech.cognitiveservices.example.com",
            apiKey: "azure-audio-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: {
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "azure-foundry",
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://speech.cognitiveservices.example.com",
        voiceApiKey: "rotated-audio-token",
        voiceSpeechToTextModelId: "azure-stt",
        voiceEndpointStyle: "openai-compatible",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const stt = requiredProvider(requiredGatewayConfig(deps), "azure-stt");
    expect(stt.endpointStyle).toBe("openai-compatible");
    expect(stt.apiVersion).toBeUndefined();
    deps.store.close();
  });

  it("does not demand a realtime auth restatement when only speech output moves", async () => {
    // Review finding on #3048: a stored provider that combines Realtime with speech output
    // declares the auth mode, so moving the SPEECH-OUTPUT role alone was refused for a mode the
    // move does not touch — Realtime stays where it is.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-role-scope-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-voice-role-scope-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "multi-role-voice",
            baseUrl: "https://voice.example.com",
            apiKey: "voice-token",
            realtimeAuthMode: "ephemeral-session",
            capability: {
              kind: "voice",
              supportsRealtimeVoice: true,
              supportsSpeechOutput: true,
              realtimeTranscriptionModel: "realtime-transcription",
              voiceProviderLocality: "azure-foundry",
            },
            voiceProfiles: [{ persona: "neutral", voiceId: "multi-role-voice" }],
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const movedOutput = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://tts.example.com",
        voiceApiKey: "tts-token",
        voiceProviderLocality: "customer-hosted",
        voiceSpeechOutputModelId: "dedicated-tts",
        voiceOutputVoiceId: "alloy",
      }),
      deps,
    );

    // The outcome, not just the absence of one message: without the status assertion this pin
    // would pass on any other refusal (review findings on #3048).
    expect(movedOutput.status).toBe(200);
    expect(JSON.stringify(movedOutput.body ?? {})).not.toContain("realtime auth mode");
    deps.store.close();
  });

  it("requires the realtime auth mode to be restated when the audio endpoint moves", async () => {
    // Review finding on #3048: the migration restated the endpoint STYLE but not the realtime
    // auth mode, which is separate stored protocol — a provider can declare ephemeral-session
    // with no style at all. Losing it sent Digital Voice down the plain API-key path instead of
    // ephemeral-token negotiation: a save that succeeds and breaks every realtime session.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-realtime-restate-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-voice-realtime-restate-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "realtime-voice",
            baseUrl: "https://voice.example.com",
            apiKey: "voice-token",
            realtimeAuthMode: "ephemeral-session",
            capability: {
              kind: "voice",
              supportsRealtimeVoice: true,
              realtimeTranscriptionModel: "realtime-transcription",
              voiceProviderLocality: "azure-foundry",
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const moved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://new-voice.example.com",
        voiceApiKey: "moved-voice-token",
        voiceProviderLocality: "azure-foundry",
        voiceRealtimeModelId: "realtime-voice",
        voiceRealtimeTranscriptionModelId: "realtime-transcription",
      }),
      deps,
    );

    expect(moved.status).toBe(400);
    expect(JSON.stringify(moved.body)).toContain(
      "Replacing an audio endpoint requires an explicit realtime auth mode for the new host.",
    );
    deps.store.close();
  });

  it("requires restatement when the move also renames the deployment", async () => {
    // Raised on #3048 as a hole and pinned as the behaviour instead: the restatement rules read
    // the template of the submitted deployment id, and `voiceProviderTemplate` falls back to the
    // provider that currently HOLDS the role when the id is new — so a rename is still a
    // migration of the stored Azure provider and still has to restate. This test was green
    // before that was checked; it exists so the fallback cannot be removed silently.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-renamed-role-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-voice-renamed-role-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "azure-stt",
            baseUrl: "https://speech.cognitiveservices.example.com",
            apiKey: "azure-audio-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: {
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "azure-foundry",
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const renamedMove = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://new-voice.example.com",
        voiceApiKey: "moved-voice-token",
        voiceProviderLocality: "customer-hosted",
        voiceSpeechToTextModelId: "renamed-stt",
      }),
      deps,
    );

    expect(renamedMove.status).toBe(400);
    expect(JSON.stringify(renamedMove.body)).toContain(
      "Replacing an audio endpoint requires an explicit endpoint style for the new host.",
    );
    deps.store.close();
  });

  it("keeps the inherited version when the Azure style is merely restated", async () => {
    // The mirror of the atomic rule (review finding on #3048): only a switch AWAY from the
    // deployment path discards the inherited version. Restating the same style needs it, and
    // dropping it rejected the restatement for the opposite reason.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-restate-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-voice-restate-protocol-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "azure-stt",
            baseUrl: "https://speech.cognitiveservices.example.com",
            apiKey: "azure-audio-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: {
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "azure-foundry",
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const restated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://speech.cognitiveservices.example.com",
        voiceApiKey: "rotated-audio-token",
        voiceSpeechToTextModelId: "azure-stt",
        voiceEndpointStyle: "azure-openai-deployment",
      }),
      deps,
    );

    expect(restated.status).toBe(200);
    const stt = requiredProvider(requiredGatewayConfig(deps), "azure-stt");
    expect(stt.endpointStyle).toBe("azure-openai-deployment");
    expect(stt.apiVersion).toBe("2025-03-01-preview");
    deps.store.close();
  });

  it("keeps the inherited endpoint protocol off a new role added at a moved base URL", async () => {
    // LiteLLM production audit: a preserve-mode update that moves voice to a NEW base URL while
    // adding a role the old config never had inherited the OLD provider's Azure
    // endpointStyle/apiVersion through the connection defaults — the template branch enforces the
    // same-URL identity rule, and the defaults must apply the exact same rule.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-moved-endpoint-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-moved-endpoint-protocol-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "azure-stt",
            baseUrl: "https://speech.cognitiveservices.example.com",
            apiKey: "azure-audio-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: {
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "azure-foundry",
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://litellm.example.com/v1",
        voiceApiKey: "litellm-audio-token",
        voiceProviderLocality: "customer-hosted",
        voiceSpeechOutputModelId: "litellm-tts",
        voiceOutputVoiceId: "alloy",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const after = requiredGatewayConfig(deps);
    const ttsProvider = requiredProvider(after, "litellm-tts");
    expect(ttsProvider.baseUrl).toBe("https://litellm.example.com/v1");
    expect(ttsProvider.endpointStyle).toBeUndefined();
    expect(ttsProvider.apiVersion).toBeUndefined();
    // The untouched STT role keeps its Azure protocol on the old endpoint.
    expect(requiredProvider(after, "azure-stt")).toMatchObject({
      baseUrl: "https://speech.cognitiveservices.example.com",
      endpointStyle: "azure-openai-deployment",
      apiVersion: "2025-03-01-preview",
    });
    deps.store.close();
  });

  it.each([
    ["speech input", { voiceSpeechToTextModelId: "example-chat-model" }],
    [
      "speech output",
      {
        voiceSpeechOutputModelId: "example-chat-model",
        voiceOutputVoiceId: "configured-neutral",
      },
    ],
    [
      "Realtime",
      {
        voiceRealtimeModelId: "example-chat-model",
        voiceRealtimeTranscriptionModelId: "realtime-transcription",
      },
    ],
  ])("rejects a %s deployment ID that collides with chat", async (_role, voiceRole) => {
    const uiDir = await tempDir("keiko-gw-ui-voice-id-collision-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-id-collision-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
          deps,
        )
      ).status,
    ).toBe(200);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        ...voiceRole,
      }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(JSON.stringify(result.body)).toContain("distinct");
    expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toEqual([
      "example-chat-model",
    ]);
    deps.store.close();
  });

  it("rejects an explicitly submitted chat/audio deployment ID collision before discovery", async () => {
    const uiDir = await tempDir("keiko-gw-ui-new-voice-id-collision-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-new-voice-id-collision-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["shared-deployment"],
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "shared-deployment",
      }),
      deps,
    );

    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("distinct");
    expect(currentGatewayConfig(deps)).toBeUndefined();
    deps.store.close();
  });

  it("rejects explicit chat deployments that collide with every preserved audio role", async () => {
    const uiDir = await tempDir("keiko-gw-ui-inverse-voice-id-collision-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-inverse-voice-id-collision-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    await handleGatewaySetup(
      ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
      deps,
    );
    const configured = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "dedicated-stt",
        voiceSpeechOutputModelId: "dedicated-tts",
        voiceOutputVoiceId: "configured-neutral",
        voiceRealtimeModelId: "dedicated-realtime",
        voiceRealtimeTranscriptionModelId: "dedicated-transcription",
      }),
      deps,
    );
    expect(configured.status).toBe(200);
    const before = requiredGatewayConfig(deps).providers.map((provider) => provider.modelId);

    for (const modelId of ["dedicated-stt", "dedicated-tts", "dedicated-realtime"]) {
      const result = await handleGatewaySetup(
        ctx({ preserveExisting: true, deploymentNames: [modelId] }),
        deps,
      );
      expect(result.status).toBe(400);
      expect(JSON.stringify(result.body)).toContain("distinct");
      expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toEqual(
        before,
      );
    }
    deps.store.close();
  });

  it("configures distinct Dictate, Digital Voice, and read-aloud models from one audio connection", async () => {
    const uiDir = await tempDir("keiko-gw-ui-full-voice-");
    const evidenceDir = await tempDir("keiko-gw-ev-full-voice-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
          deps,
        )
      ).status,
    ).toBe(200);

    const updated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "transcribe-model",
        voiceRealtimeModelId: "realtime-model",
        voiceRealtimeTranscriptionModelId: "realtime-transcribe-model",
        voiceSupportsSemanticTurnDetection: true,
        voiceSpeechOutputModelId: "speech-model",
        voiceOutputVoiceId: "alloy",
        voiceProviderLocality: "customer-hosted",
      }),
      deps,
    );

    expect(updated.status).toBe(200);
    const config = currentGatewayConfig(deps);
    if (config === undefined) throw new Error("expected saved full-voice gateway config");
    expect(config.providers.map((provider) => provider.modelId)).toEqual([
      "example-chat-model",
      "transcribe-model",
      "speech-model",
      "realtime-model",
    ]);
    expect(resolveVoiceCapability(config)).toMatchObject({
      available: true,
      profile: "full-realtime",
      capabilities: { speechToText: true, speechOutput: true, realtimeVoice: true },
      availableVoicePersonas: ["neutral"],
      providerLocality: "customer-hosted",
    });
    expect(
      config.capabilities?.find((capability) => capability.id === "realtime-model"),
    ).toMatchObject({
      realtimeTranscriptionModel: "realtime-transcribe-model",
      supportsSemanticTurnDetection: true,
    });
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    expect(saved).not.toContain("audio-token");
    expect(saved).toContain('"voiceId": "alloy"');
    expect(JSON.stringify(updated.body)).not.toContain("alloy");
    deps.store.close();
  });

  it("replaces only the Realtime role while preserving the other audio deployments", async () => {
    const uiDir = await tempDir("keiko-gw-ui-replace-realtime-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-replace-realtime-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
          deps,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handleGatewaySetup(
          ctx({
            preserveExisting: true,
            voiceBaseUrl: "https://audio.example.com/v1",
            voiceApiKey: "audio-token",
            voiceSpeechToTextModelId: "transcribe-model",
            voiceRealtimeModelId: "old-realtime-model",
            voiceRealtimeTranscriptionModelId: "old-realtime-transcription",
            voiceSupportsSemanticTurnDetection: true,
            voiceSpeechOutputModelId: "speech-model",
            voiceOutputVoiceId: "configured-neutral",
          }),
          deps,
        )
      ).status,
    ).toBe(200);

    const unrelated = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceTimeoutMs: 45_000 }),
      deps,
    );
    expect(unrelated.status).toBe(200);
    const preserved = requiredGatewayConfig(deps);
    expect(preserved.providers.map((provider) => provider.modelId)).toEqual([
      "example-chat-model",
      "transcribe-model",
      "speech-model",
      "old-realtime-model",
    ]);
    expect(requiredCapability(preserved, "old-realtime-model")).toMatchObject({
      realtimeTranscriptionModel: "old-realtime-transcription",
      supportsSemanticTurnDetection: true,
    });

    const missingReplacementTranscription = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceRealtimeModelId: "replacement-realtime-model",
      }),
      deps,
    );
    expect(missingReplacementTranscription).toMatchObject({
      status: 400,
      body: { error: { code: "BAD_REQUEST" } },
    });
    expect(JSON.stringify(missingReplacementTranscription.body)).toContain(
      "voiceRealtimeTranscriptionModelId is required",
    );
    expect(requiredCapability(requiredGatewayConfig(deps), "old-realtime-model")).toMatchObject({
      realtimeTranscriptionModel: "old-realtime-transcription",
      supportsSemanticTurnDetection: true,
    });

    const replaced = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceRealtimeModelId: "replacement-realtime-model",
        voiceRealtimeTranscriptionModelId: "replacement-realtime-transcription",
      }),
      deps,
    );

    expect(replaced.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    expect(config.providers.map((provider) => provider.modelId)).toEqual([
      "example-chat-model",
      "transcribe-model",
      "speech-model",
      "replacement-realtime-model",
    ]);
    const replacement = requiredCapability(config, "replacement-realtime-model");
    expect(replacement).toMatchObject({
      supportsRealtimeVoice: true,
      realtimeTranscriptionModel: "replacement-realtime-transcription",
    });
    expect(replacement.supportsSemanticTurnDetection).toBeUndefined();
    deps.store.close();
  });

  it("rejects an ambiguous endpoint-only replacement without mutating the stored provider", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-endpoint-only-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-endpoint-only-"), "keiko-ui.db"),
    });
    seedSemanticRealtimeGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx(
        {
          preserveExisting: true,
          voiceBaseUrl: "https://unrelated-audio.example.com/v1",
        },
        "corr-endpoint-only",
      ),
      deps,
    );

    expect(result).toMatchObject({
      status: 400,
      body: { error: { code: "BAD_REQUEST", correlationId: "corr-endpoint-only" } },
    });
    expect(requiredGatewayConfig(deps)).toEqual(before);
    expect(JSON.stringify(result.body)).not.toContain("unrelated-audio.example.com");
    expect(JSON.stringify(result.body)).not.toContain("audio-token");
    deps.store.close();
  });

  it.each(INVALID_VOICE_STRING_CASES)(
    "rejects malformed $field input without mutating the stored provider",
    async ({ field, value }) => {
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: await tempDir("keiko-gw-ev-malformed-voice-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(await tempDir("keiko-gw-ui-malformed-voice-"), "keiko-ui.db"),
      });
      seedSemanticRealtimeGateway(deps);
      const before = requiredGatewayConfig(deps);

      const result = await handleGatewaySetup(
        ctx({ preserveExisting: true, [field]: value }, "corr-malformed-voice"),
        deps,
      );

      expect(result).toMatchObject({
        status: 400,
        body: {
          error: {
            code: "BAD_REQUEST",
            correlationId: "corr-malformed-voice",
            message: `${field} must be a string.`,
          },
        },
      });
      expect(requiredGatewayConfig(deps)).toEqual(before);
      deps.store.close();
    },
  );

  it("rejects conflicting speech-input deployment aliases atomically", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-conflicting-stt-alias-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-conflicting-stt-alias-"), "keiko-ui.db"),
    });
    seedSpeechInputVoiceGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceModelId: "stt-low",
        voiceSpeechToTextModelId: "different-stt",
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(JSON.stringify(result.body)).toContain("must identify the same deployment");
    expect(requiredGatewayConfig(deps)).toEqual(before);
    deps.store.close();
  });

  it("accepts matching legacy and explicit speech-input deployment aliases", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-matching-stt-alias-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-matching-stt-alias-"), "keiko-ui.db"),
    });
    seedSpeechInputVoiceGateway(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceModelId: "stt-low",
        voiceSpeechToTextModelId: "stt-low",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "stt-low")).toMatchObject({
      supportsSpeechInput: true,
    });
    deps.store.close();
  });

  it("rejects an output voice ID when no speech-output role is configured", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-orphan-output-voice-new-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-orphan-output-voice-new-"), "keiko-ui.db"),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceSpeechToTextModelId: "stt-model",
        voiceOutputVoiceId: "orphan-voice",
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(JSON.stringify(result.body)).toContain("requires a speech-output deployment");
    expect(currentGatewayConfig(deps)).toBeUndefined();
    deps.store.close();
  });

  it("rejects an output voice ID against a preserved STT-only configuration", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-orphan-output-voice-existing-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-orphan-output-voice-existing-"), "keiko-ui.db"),
    });
    seedSpeechInputVoiceGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceOutputVoiceId: "orphan-voice" }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(requiredGatewayConfig(deps)).toEqual(before);
    deps.store.close();
  });

  it("updates the voice profile when a speech-output role already exists", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-output-voice-update-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-output-voice-update-"), "keiko-ui.db"),
    });
    seedMultiRoleVoiceGateway(deps);

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceOutputVoiceId: "replacement-voice" }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    expect(requiredProvider(config, "multi-role").voiceProfiles).toEqual([
      { persona: "neutral", voiceId: "replacement-voice" },
    ]);
    expect(requiredCapability(config, "multi-role")).toMatchObject({
      supportsSpeechInput: true,
      supportsSpeechOutput: true,
      supportsRealtimeVoice: true,
      realtimeTranscriptionModel: "multi-role-transcription",
    });
    deps.store.close();
  });

  it("requires a fresh credential for an explicit endpoint migration", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-endpoint-credential-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-endpoint-credential-"), "keiko-ui.db"),
    });
    seedSemanticRealtimeGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
        voiceRealtimeModelId: "replacement-realtime",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(requiredGatewayConfig(deps)).toEqual(before);
    deps.store.close();
  });

  it("preserves Realtime capability metadata for a canonically equivalent endpoint", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-canonical-endpoint-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-canonical-endpoint-"), "keiko-ui.db"),
    });
    seedSemanticRealtimeGateway(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://AUDIO.example.com:443/audio/../v1/",
        voiceRealtimeModelId: "realtime-model",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "realtime-model")).toMatchObject({
      realtimeTranscriptionModel: "realtime-transcription",
      supportsSemanticTurnDetection: true,
    });
    deps.store.close();
  });

  it.each(["https://audio.example.com:444/v1", "https://audio.example.com/v2"])(
    "treats a distinct audio endpoint as a migration: %s",
    async (voiceBaseUrl) => {
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: await tempDir("keiko-gw-ev-distinct-endpoint-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(await tempDir("keiko-gw-ui-distinct-endpoint-"), "keiko-ui.db"),
      });
      seedSemanticRealtimeGateway(deps);
      const before = requiredGatewayConfig(deps);

      const result = await handleGatewaySetup(ctx({ preserveExisting: true, voiceBaseUrl }), deps);

      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
      expect(requiredGatewayConfig(deps)).toEqual(before);
      expect(JSON.stringify(result.body)).not.toContain(voiceBaseUrl);
      deps.store.close();
    },
  );

  it("requires a fresh transcription alias when the same Realtime model moves endpoints", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-realtime-alias-migration-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-realtime-alias-migration-"), "keiko-ui.db"),
    });
    seedSemanticRealtimeGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
        voiceApiKey: "replacement-audio-token",
        voiceProviderLocality: "customer-hosted",
        voiceRealtimeModelId: "realtime-model",
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(JSON.stringify(result.body)).toContain("voiceRealtimeTranscriptionModelId is required");
    expect(requiredGatewayConfig(deps)).toEqual(before);
    deps.store.close();
  });

  it("moves only explicitly resubmitted roles to a replacement audio endpoint", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-scoped-endpoint-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-scoped-endpoint-"), "keiko-ui.db"),
    });
    seedSeparatedVoiceGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
        voiceApiKey: "replacement-audio-token",
        voiceProviderLocality: "customer-hosted",
        voiceRealtimeModelId: "realtime-replacement",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const after = requiredGatewayConfig(deps);
    expect(requiredProvider(after, "stt-low")).toEqual(requiredProvider(before, "stt-low"));
    expect(requiredProvider(after, "tts-low")).toEqual(requiredProvider(before, "tts-low"));
    expect(requiredProvider(after, "realtime-replacement")).toMatchObject({
      baseUrl: "https://replacement-audio.example.com/v1",
      apiKey: "replacement-audio-token",
    });
    expect(requiredCapability(after, "realtime-replacement")).toMatchObject({
      supportsRealtimeVoice: true,
      realtimeTranscriptionModel: "replacement-transcription",
    });
    expect(
      requiredCapability(after, "realtime-replacement").supportsSemanticTurnDetection,
    ).toBeUndefined();
    expect(after.providers.some((provider) => provider.modelId === "realtime-low")).toBe(false);
    deps.store.close();
  });

  it("rejects an unscoped credential rotation across heterogeneous audio endpoints", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-credential-scope-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-credential-scope-"), "keiko-ui.db"),
    });
    seedSeparatedVoiceGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceApiKey: "rotated-audio-token" }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(requiredGatewayConfig(deps)).toEqual(before);
    expect(JSON.stringify(result.body)).not.toContain("rotated-audio-token");
    deps.store.close();
  });

  it("rejects an unscoped endpoint-protocol update across heterogeneous audio endpoints", async () => {
    // Review finding on #3037: voiceEndpointStyle/voiceApiVersion submitted WITHOUT a base URL
    // or explicit role ids bypassed the heterogeneous-connection guard (which was keyed on
    // voiceBaseUrl) and the submitted protocol spread onto EVERY role template — an Azure
    // deployment-path protocol written onto an OpenAI-compatible realtime endpoint breaks every
    // subsequent call. Protocol changes are connection mutations: unscoped ones are refused
    // exactly like credential rotations across different connections.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-protocol-scope-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-protocol-scope-"), "keiko-ui.db"),
    });
    seedSeparatedVoiceGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceEndpointStyle: "azure-openai-deployment",
        voiceApiVersion: "2025-04-01-preview",
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(requiredGatewayConfig(deps)).toEqual(before);
    deps.store.close();
  });

  it.each(["different-credentials", "different-headers"] as const)(
    "rejects an unscoped credential rotation across same-endpoint %s",
    async (mode) => {
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: await tempDir("keiko-gw-ev-connection-identity-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(await tempDir("keiko-gw-ui-connection-identity-"), "keiko-ui.db"),
      });
      seedSharedEndpointVoiceGateway(deps, mode);
      const before = requiredGatewayConfig(deps);

      const result = await handleGatewaySetup(
        ctx({ preserveExisting: true, voiceApiKey: "rotated-audio-token" }),
        deps,
      );

      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
      expect(requiredGatewayConfig(deps)).toEqual(before);
      deps.store.close();
    },
  );

  it("scopes an explicit credential rotation to the selected audio role", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-explicit-credential-scope-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-explicit-credential-scope-"), "keiko-ui.db"),
    });
    seedSeparatedVoiceGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceApiKey: "rotated-realtime-token",
        voiceRealtimeModelId: "realtime-low",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const after = requiredGatewayConfig(deps);
    expect(requiredProvider(after, "stt-low")).toEqual(requiredProvider(before, "stt-low"));
    expect(requiredProvider(after, "tts-low")).toEqual(requiredProvider(before, "tts-low"));
    expect(requiredProvider(after, "realtime-low").apiKey).toBe("rotated-realtime-token");
    expect(requiredCapability(after, "realtime-low").realtimeTranscriptionModel).toBe(
      "realtime-low-transcription",
    );
    deps.store.close();
  });

  it("rotates a shared credential across deployments on the same audio endpoint", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-shared-credential-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-shared-credential-"), "keiko-ui.db"),
    });
    seedSharedEndpointVoiceGateway(deps);

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceApiKey: "rotated-shared-token" }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    expect(
      ["stt-low", "tts-low", "realtime-low"].map(
        (modelId) => requiredProvider(config, modelId).apiKey,
      ),
    ).toEqual(["rotated-shared-token", "rotated-shared-token", "rotated-shared-token"]);
    deps.store.close();
  });

  it("requires every carried role to be explicit when a multi-role endpoint changes", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-multi-endpoint-partial-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-multi-endpoint-partial-"), "keiko-ui.db"),
    });
    seedMultiRoleVoiceGateway(deps);
    const before = requiredGatewayConfig(deps);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
        voiceApiKey: "replacement-audio-token",
        voiceProviderLocality: "customer-hosted",
        voiceRealtimeModelId: "multi-role",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    expect(requiredGatewayConfig(deps)).toEqual(before);
    deps.store.close();
  });

  it("accepts a fully explicit multi-role endpoint migration without inherited capabilities", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-multi-endpoint-full-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-multi-endpoint-full-"), "keiko-ui.db"),
    });
    seedMultiRoleVoiceGateway(deps);

    const missingVoice = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
        voiceApiKey: "replacement-audio-token",
        voiceProviderLocality: "customer-hosted",
        voiceSpeechToTextModelId: "multi-role",
        voiceSpeechOutputModelId: "multi-role",
        voiceRealtimeModelId: "multi-role",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      }),
      deps,
    );
    expect(missingVoice).toMatchObject({
      status: 400,
      body: { error: { code: "BAD_REQUEST" } },
    });

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
        voiceApiKey: "replacement-audio-token",
        voiceProviderLocality: "customer-hosted",
        voiceSpeechToTextModelId: "multi-role",
        voiceSpeechOutputModelId: "multi-role",
        voiceOutputVoiceId: "replacement-voice",
        voiceRealtimeModelId: "multi-role",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    expect(requiredProvider(config, "multi-role")).toMatchObject({
      baseUrl: "https://replacement-audio.example.com/v1",
      apiKey: "replacement-audio-token",
      voiceProfiles: [{ persona: "neutral", voiceId: "replacement-voice" }],
    });
    const capability = requiredCapability(config, "multi-role");
    expect(capability).toMatchObject({
      supportsSpeechInput: true,
      supportsSpeechOutput: true,
      supportsRealtimeVoice: true,
      realtimeTranscriptionModel: "replacement-transcription",
    });
    expect(capability.supportsSemanticTurnDetection).toBeUndefined();
    deps.store.close();
  });

  it("does not advertise semantic turn detection unless setup explicitly enables it", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-semantic-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-semantic-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
          deps,
        )
      ).status,
    ).toBe(200);

    const updated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceRealtimeModelId: "realtime-model",
        voiceRealtimeTranscriptionModelId: "realtime-transcription-model",
        voiceSupportsSemanticTurnDetection: false,
      }),
      deps,
    );

    expect(updated.status).toBe(200);
    const config = currentGatewayConfig(deps);
    if (config === undefined) throw new Error("expected saved Realtime gateway config");
    expect(
      config.capabilities?.find((capability) => capability.id === "realtime-model")
        ?.supportsSemanticTurnDetection,
    ).toBeUndefined();
    deps.store.close();
  });

  it.each([
    {
      label: "credential-only rotation",
      update: { voiceApiKey: "rotated-audio-token" },
      expectedModelId: "realtime-model",
      expectedSupport: true,
    },
    {
      label: "equivalent normalized endpoint",
      update: { voiceBaseUrl: " https://audio.example.com/v1/// " },
      expectedModelId: "realtime-model",
      expectedSupport: true,
    },
    {
      label: "same provider identity",
      update: {
        voiceRealtimeModelId: "realtime-model",
        voiceRealtimeTranscriptionModelId: "realtime-transcription",
      },
      expectedModelId: "realtime-model",
      expectedSupport: true,
    },
    {
      label: "changed provider identity",
      update: {
        voiceRealtimeModelId: "replacement-realtime",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      },
      expectedModelId: "replacement-realtime",
      expectedSupport: false,
    },
    {
      label: "explicit capability resubmission for a changed endpoint",
      update: {
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
        voiceApiKey: "replacement-audio-token",
        voiceProviderLocality: "customer-hosted",
        voiceRealtimeModelId: "realtime-model",
        voiceRealtimeTranscriptionModelId: "realtime-transcription",
        voiceSupportsSemanticTurnDetection: true,
      },
      expectedModelId: "realtime-model",
      expectedSupport: true,
    },
  ])(
    "resolves Semantic VAD against the Realtime deployment identity: $label",
    async ({ update, expectedModelId, expectedSupport }) => {
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: await tempDir("keiko-gw-ev-semantic-identity-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(await tempDir("keiko-gw-ui-semantic-identity-"), "keiko-ui.db"),
      });
      seedSemanticRealtimeGateway(deps);

      const result = await handleGatewaySetup(ctx({ preserveExisting: true, ...update }), deps);

      expect(result.status).toBe(200);
      const capability = requiredCapability(requiredGatewayConfig(deps), expectedModelId);
      expect(capability.supportsSemanticTurnDetection === true).toBe(expectedSupport);
      deps.store.close();
    },
  );

  it("does not transfer Semantic VAD from a non-selected Realtime provider", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-semantic-provider-binding-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-semantic-provider-binding-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "selected-realtime",
            baseUrl: "https://audio.example.com/v1",
            apiKey: "selected-token",
            capability: {
              kind: "voice",
              supportsRealtimeVoice: true,
              realtimeTranscriptionModel: "selected-transcription",
              voiceProviderLocality: "azure-foundry",
            },
          },
          {
            modelId: "other-semantic-realtime",
            baseUrl: "https://other-audio.example.com/v1",
            apiKey: "other-token",
            capability: {
              kind: "voice",
              supportsRealtimeVoice: true,
              supportsSemanticTurnDetection: true,
              realtimeTranscriptionModel: "other-transcription",
              voiceProviderLocality: "customer-hosted",
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceTimeoutMs: 45_000 }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(
      requiredCapability(requiredGatewayConfig(deps), "selected-realtime")
        .supportsSemanticTurnDetection,
    ).toBeUndefined();
    deps.store.close();
  });

  it("preserves every voice provider and updates the runtime-elected provider for each role", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-runtime-voice-election-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-runtime-voice-election-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          ...voiceElectionProviders(),
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );
    const before = requiredGatewayConfig(deps);
    const highCostProviders = ["stt-high", "tts-high", "realtime-high"].map((modelId) =>
      requiredProvider(before, modelId),
    );

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceTimeoutMs: 45_000 }),
      deps,
    );

    expect(result.status).toBe(200);
    const after = requiredGatewayConfig(deps);
    expect(after.providers.map((provider) => provider.modelId).sort()).toEqual(
      before.providers.map((provider) => provider.modelId).sort(),
    );
    expect(
      ["stt-low", "tts-low", "realtime-low"].map(
        (modelId) => requiredProvider(after, modelId).timeoutMs,
      ),
    ).toEqual([45_000, 45_000, 45_000]);
    expect(
      ["stt-high", "tts-high", "realtime-high"].map((modelId) => requiredProvider(after, modelId)),
    ).toEqual(highCostProviders);
    expect(requiredCapability(after, "realtime-low").supportsSemanticTurnDetection).toBe(true);

    const replacementResult = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceRealtimeModelId: "realtime-replacement",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      }),
      deps,
    );

    expect(replacementResult.status).toBe(200);
    const replaced = requiredGatewayConfig(deps);
    expect(replaced.providers.map((provider) => provider.modelId).sort()).toEqual([
      "example-chat-model",
      "realtime-replacement",
      "stt-high",
      "stt-low",
      "tts-high",
      "tts-low",
    ]);
    expect(requiredProvider(replaced, "realtime-replacement")).toMatchObject({
      baseUrl: "https://realtime-low.example.com/v1",
      apiKey: "realtime-low-token",
      timeoutMs: 45_000,
    });
    expect(
      requiredCapability(replaced, "realtime-replacement").supportsSemanticTurnDetection,
    ).toBeUndefined();
    deps.store.close();
  });

  it("inherits replacement connection metadata from the runtime-elected voice provider", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-runtime-voice-replacement-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-runtime-voice-replacement-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          ...voiceElectionProviders(),
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceRealtimeModelId: "realtime-replacement",
        voiceRealtimeTranscriptionModelId: "replacement-transcription",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(requiredProvider(requiredGatewayConfig(deps), "realtime-replacement")).toMatchObject({
      baseUrl: "https://realtime-low.example.com/v1",
      apiKey: "realtime-low-token",
      timeoutMs: 10_000,
    });
    deps.store.close();
  });

  it("retains non-elected roles carried by a provider elected for another voice role", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-multi-role-provider-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-multi-role-provider-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "multi-role",
            baseUrl: "https://multi-role.example.com/v1",
            apiKey: "multi-role-token",
            capability: {
              kind: "voice",
              costClass: "medium",
              supportsSpeechInput: true,
              supportsSpeechOutput: true,
              supportsRealtimeVoice: true,
              supportsSemanticTurnDetection: true,
              realtimeTranscriptionModel: "multi-role-transcription",
              voiceProviderLocality: "customer-hosted",
            },
            voiceProfiles: [{ persona: "neutral", voiceId: "multi-role-voice" }],
          },
          ...voiceElectionProviders().filter((provider) =>
            ["stt-high", "tts-low", "realtime-low"].includes(String(provider.modelId)),
          ),
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceTimeoutMs: 45_000 }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    expect(requiredCapability(config, "multi-role")).toMatchObject({
      supportsSpeechInput: true,
      supportsSpeechOutput: true,
      supportsRealtimeVoice: true,
      supportsSemanticTurnDetection: true,
      realtimeTranscriptionModel: "multi-role-transcription",
    });
    expect(requiredProvider(config, "multi-role").voiceProfiles).toEqual([
      { persona: "neutral", voiceId: "multi-role-voice" },
    ]);

    const beforeEndpointChange = requiredGatewayConfig(deps);
    const changedEndpoint = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceBaseUrl: "https://replacement-audio.example.com/v1",
      }),
      deps,
    );

    expect(changedEndpoint).toMatchObject({
      status: 400,
      body: { error: { code: "BAD_REQUEST" } },
    });
    expect(requiredGatewayConfig(deps)).toEqual(beforeEndpointChange);
    deps.store.close();
  });

  it("rejects a non-boolean semantic turn detection capability", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-semantic-type-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-semantic-type-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        voiceBaseUrl: "https://audio.example.com/v1",
        voiceApiKey: "audio-token",
        voiceRealtimeModelId: "realtime-model",
        voiceRealtimeTranscriptionModelId: "realtime-transcription-model",
        voiceSupportsSemanticTurnDetection: "true",
      }),
      deps,
    );

    expect(result).toMatchObject({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "voiceSupportsSemanticTurnDetection must be a boolean.",
        },
      },
    });
    deps.store.close();
  });

  it("keeps existing voice locality and persona mappings on a semantic-VAD-only update", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-preserve-voice-metadata-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-preserve-voice-metadata-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "customer-realtime",
            baseUrl: "https://audio.example.com/v1",
            apiKey: "audio-token",
            capability: {
              kind: "voice",
              supportsSpeechOutput: true,
              supportsRealtimeVoice: true,
              supportsSemanticTurnDetection: true,
              realtimeTranscriptionModel: "customer-transcription",
              voiceProviderLocality: "customer-hosted",
            },
            voiceProfiles: [
              { persona: "male", voiceId: "customer-male" },
              { persona: "neutral", voiceId: "customer-neutral" },
            ],
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceSupportsSemanticTurnDetection: false }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    const capability = requiredCapability(config, "customer-realtime");
    expect(capability.voiceProviderLocality).toBe("customer-hosted");
    expect(capability.supportsSemanticTurnDetection).toBeUndefined();
    expect(
      config.providers.find((provider) => provider.modelId === "customer-realtime")?.voiceProfiles,
    ).toEqual([
      { persona: "male", voiceId: "customer-male" },
      { persona: "neutral", voiceId: "customer-neutral" },
    ]);
    deps.store.close();
  });

  // #4351: who named a request timeout survives every rewrite a Setup save makes, for every kind of
  // provider. A legacy default (30 s, no marker) stays liftable; a timeout a person named stays theirs.
  it("keeps who named each provider's timeout through a Setup save: chat, voice and embedding", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-timeout-owner-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-timeout-owner-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          // written before the marker existed: Setup's own 30 s default
          {
            modelId: "legacy-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "t",
            timeoutMs: 30_000,
          },
          // named after the marker: 30 s on purpose
          {
            modelId: "named-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "t",
            timeoutMs: 30_000,
            timeoutNamed: true,
          },
          {
            modelId: "legacy-voice",
            baseUrl: "https://audio.example.com/v1",
            apiKey: "t",
            timeoutMs: 30_000,
            capability: {
              kind: "voice",
              supportsSpeechOutput: true,
              voiceProviderLocality: "customer-hosted",
            },
          },
          {
            modelId: "named-voice",
            baseUrl: "https://audio.example.com/v1",
            apiKey: "t",
            timeoutMs: 30_000,
            timeoutNamed: true,
            capability: {
              kind: "voice",
              supportsSpeechOutput: true,
              voiceProviderLocality: "customer-hosted",
            },
          },
          {
            modelId: "legacy-embedding",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "t",
            timeoutMs: 30_000,
            capability: { kind: "embedding", contextWindow: 8_192, embeddingDimensions: 4 },
          },
          {
            modelId: "named-embedding",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "t",
            timeoutMs: 30_000,
            timeoutNamed: true,
            capability: { kind: "embedding", contextWindow: 8_192, embeddingDimensions: 4 },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );
    const named = (modelId: string): boolean | undefined =>
      requiredGatewayConfig(deps).providers.find((p) => p.modelId === modelId)?.timeoutConfigured;
    // The loaded configuration: legacy defaults are liftable, named values are not.
    expect(["legacy-chat", "legacy-voice", "legacy-embedding"].map(named)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(["named-chat", "named-voice", "named-embedding"].map(named)).toEqual([true, true, true]);
    // A Setup save that names no timeout rewrites the stored providers and keeps who named each.
    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, voiceSupportsSemanticTurnDetection: false }),
      deps,
    );
    expect(result.status).toBe(200);
    for (const modelId of ["legacy-chat", "legacy-voice", "legacy-embedding"])
      expect(named(modelId), modelId).toBeUndefined();
    for (const modelId of ["named-chat", "named-voice", "named-embedding"])
      expect(named(modelId), modelId).toBe(true);
    deps.store.close();
  });

  it("preserves heterogeneous voice providers and replaces only the targeted Realtime role", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-heterogeneous-voice-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-heterogeneous-voice-"), "keiko-ui.db"),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "dedicated-stt",
            baseUrl: "https://stt.example.com/v1",
            apiKey: "stt-token",
            apiKeyHeaderName: "x-api-key",
            timeoutMs: 11_000,
            maxRetries: 3,
            retryBaseDelayMs: 111,
            capability: {
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "local-only",
            },
          },
          {
            modelId: "dedicated-tts",
            baseUrl: "https://tts.example.com/v1",
            apiKey: "tts-token",
            apiKeyHeaderName: "Authorization",
            timeoutMs: 22_000,
            maxRetries: 4,
            retryBaseDelayMs: 222,
            capability: {
              kind: "voice",
              supportsSpeechOutput: true,
              supportsSpeechSynthesisInstructions: true,
              voiceProviderLocality: "customer-hosted",
            },
            voiceProfiles: [{ persona: "male", voiceId: "tts-male" }],
          },
          {
            modelId: "dedicated-realtime",
            baseUrl: "https://realtime.example.com/v1",
            apiKey: "realtime-token",
            apiKeyHeaderName: "api-key",
            timeoutMs: 33_000,
            maxRetries: 5,
            retryBaseDelayMs: 333,
            realtimeAuthMode: "ephemeral-session",
            capability: {
              kind: "voice",
              supportsRealtimeVoice: true,
              supportsSemanticTurnDetection: true,
              realtimeTranscriptionModel: "realtime-transcription",
              voiceProviderLocality: "azure-foundry",
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );
    const original = requiredGatewayConfig(deps);
    const originalStt = requiredProvider(original, "dedicated-stt");
    const originalTts = requiredProvider(original, "dedicated-tts");
    const originalRealtime = requiredProvider(original, "dedicated-realtime");

    expect(
      (
        await handleGatewaySetup(
          ctx({ preserveExisting: true, voiceSupportsSemanticTurnDetection: false }),
          deps,
        )
      ).status,
    ).toBe(200);
    const afterCapabilityUpdate = requiredGatewayConfig(deps);
    expect(requiredProvider(afterCapabilityUpdate, "dedicated-stt")).toEqual(originalStt);
    expect(requiredProvider(afterCapabilityUpdate, "dedicated-tts")).toEqual(originalTts);
    expect(requiredProvider(afterCapabilityUpdate, "dedicated-realtime")).toEqual(originalRealtime);
    expect(
      requiredCapability(afterCapabilityUpdate, "dedicated-tts")
        .supportsSpeechSynthesisInstructions,
    ).toBe(true);

    expect(
      (
        await handleGatewaySetup(
          ctx({
            preserveExisting: true,
            voiceRealtimeModelId: "replacement-realtime",
            voiceRealtimeTranscriptionModelId: "replacement-transcription",
          }),
          deps,
        )
      ).status,
    ).toBe(200);
    const afterReplacement = requiredGatewayConfig(deps);
    expect(requiredProvider(afterReplacement, "dedicated-stt")).toEqual(originalStt);
    expect(requiredProvider(afterReplacement, "dedicated-tts")).toEqual(originalTts);
    expect(
      afterReplacement.providers.some((provider) => provider.modelId === "dedicated-realtime"),
    ).toBe(false);
    expect(requiredProvider(afterReplacement, "replacement-realtime")).toMatchObject({
      baseUrl: originalRealtime.baseUrl,
      apiKey: originalRealtime.apiKey,
      apiKeyHeaderName: originalRealtime.apiKeyHeaderName,
      timeoutMs: originalRealtime.timeoutMs,
      maxRetries: originalRealtime.maxRetries,
      retryBaseDelayMs: originalRealtime.retryBaseDelayMs,
      realtimeAuthMode: originalRealtime.realtimeAuthMode,
    });
    const replacement = requiredCapability(afterReplacement, "replacement-realtime");
    expect(replacement.supportsSemanticTurnDetection).toBeUndefined();
    expect(replacement.realtimeTranscriptionModel).toBe("replacement-transcription");
    expect(
      requiredProvider(afterReplacement, "replacement-realtime").voiceProfiles,
    ).toBeUndefined();

    const missingReplacementVoice = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceSpeechOutputModelId: "replacement-tts",
      }),
      deps,
    );
    expect(missingReplacementVoice).toMatchObject({
      status: 400,
      body: { error: { code: "BAD_REQUEST" } },
    });
    expect(JSON.stringify(missingReplacementVoice.body)).toContain(
      "voiceOutputVoiceId is required",
    );

    expect(
      (
        await handleGatewaySetup(
          ctx({
            preserveExisting: true,
            voiceSpeechOutputModelId: "replacement-tts",
            voiceOutputVoiceId: "replacement-neutral",
          }),
          deps,
        )
      ).status,
    ).toBe(200);
    const afterTtsReplacement = requiredGatewayConfig(deps);
    expect(requiredProvider(afterTtsReplacement, "replacement-tts").voiceProfiles).toEqual([
      { persona: "neutral", voiceId: "replacement-neutral" },
    ]);
    expect(
      requiredProvider(afterTtsReplacement, "replacement-realtime").voiceProfiles,
    ).toBeUndefined();
    deps.store.close();
  });

  it("uses the existing gateway connection for a newly selected Realtime deployment", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-connection-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-connection-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
          deps,
        )
      ).status,
    ).toBe(200);

    const result = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        voiceRealtimeModelId: "realtime-model",
        voiceRealtimeTranscriptionModelId: "realtime-transcription-model",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    const provider = requiredProvider(config, "realtime-model");
    expect(provider.baseUrl).toBe("https://llm.example.com/v1");
    expect(provider.apiKey).toBe("chat-token");
    expect(
      config.capabilities?.find((capability) => capability.id === "realtime-model")
        ?.realtimeTranscriptionModel,
    ).toBe("realtime-transcription-model");
    deps.store.close();
  });

  it("rejects a live transcription deployment without a Realtime role", async () => {
    const uiDir = await tempDir("keiko-gw-ui-voice-transcription-role-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-voice-transcription-role-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx(
        {
          baseUrl: "https://llm.example.com/v1",
          apiKey: "chat-token",
          voiceBaseUrl: "https://audio.example.com/v1",
          voiceApiKey: "audio-token",
          voiceRealtimeTranscriptionModelId: "realtime-transcribe-model",
        },
        "corr-voice-transcription-role",
      ),
      deps,
    );

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      error: {
        code: "BAD_REQUEST",
        correlationId: "corr-voice-transcription-role",
        message: "voiceRealtimeTranscriptionModelId requires voiceRealtimeModelId.",
      },
    });
    deps.store.close();
  });

  it("requires an explicit compatible transcription deployment for a new Realtime role", async () => {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-realtime-transcription-required-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-realtime-transcription-required-"), "keiko-ui.db"),
    });

    const result = await handleGatewaySetup(
      ctx(
        {
          baseUrl: "https://llm.example.com/v1",
          apiKey: "chat-token",
          voiceBaseUrl: "https://audio.example.com/v1",
          voiceApiKey: "audio-token",
          voiceRealtimeModelId: "realtime-model",
        },
        "corr-realtime-transcription-required",
      ),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          correlationId: "corr-realtime-transcription-required",
          message:
            "voiceRealtimeTranscriptionModelId is required when voiceRealtimeModelId is configured or replaced.",
        },
      },
    });
    deps.store.close();
  });

  it("stores an optional Figma PAT submitted through browser gateway setup", async () => {
    const uiDir = await tempDir("keiko-gw-ui-figma-");
    const evidenceDir = await tempDir("keiko-gw-ev-figma-");
    const figmaSmokeCalls: { readonly token: string; readonly egress: unknown }[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
      figmaCredentialTester: (token, egress) => {
        figmaSmokeCalls.push({ token, egress });
        return Promise.resolve();
      },
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        figmaAccessToken: " figd_setup-config-token ",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(figmaSmokeCalls).toEqual([{ token: "figd_setup-config-token", egress: undefined }]);
    expect(currentGatewayConfig(deps)?.figma?.accessToken).toBe("figd_setup-config-token");
    expect(JSON.stringify(result.body)).not.toContain("figd_setup-config-token");
    const savedPath = deps.gatewayConfig?.storagePath;
    expect(savedPath).toBeDefined();
    // Issue #1320: the PAT is routed into the encrypted Figma token vault, never written to JSON.
    expect(readFileSync(savedPath ?? "", "utf8")).not.toContain("figd_setup-config-token");
    const figmaVault = readFileSync(join(evidenceDir, "figma", "figma-token.vault"), "utf8");
    expect(figmaVault).not.toContain("figd_setup-config-token");
    expect(figmaVault.startsWith("kv1.")).toBe(true);
    deps.store.close();
  });

  it("smoke-tests submitted Figma PATs with the default /v1/me request before saving", async () => {
    const uiDir = await tempDir("keiko-gw-ui-figma-default-smoke-");
    const evidenceDir = await tempDir("keiko-gw-ev-figma-default-smoke-");
    const originalFetch = globalThis.fetch;
    const seen: { readonly url: string; readonly token: string | null }[] = [];
    const fakeFetch: typeof fetch = (url, init) => {
      // Setup probes the declared embedding models with a real request (LiteLLM field incident).
      // A gateway that rejects chat for an embedding model still answers /embeddings.
      const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      const href = fetchInputUrl(url);
      const headers = new Headers(init?.headers);
      seen.push({ url: href, token: headers.get("x-figma-token") });
      return Promise.resolve(
        new Response(JSON.stringify({ id: "figma-user", email: "user@example.invalid" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com",
          apiKey: "example-secret-token",
          figmaAccessToken: "figd_default-smoke-token",
        }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(seen).toEqual([
        { url: "https://api.figma.com/v1/me", token: "figd_default-smoke-token" },
      ]);
      expect(currentGatewayConfig(deps)?.figma?.accessToken).toBe("figd_default-smoke-token");
      expect(JSON.stringify(result.body)).not.toContain("figd_default-smoke-token");
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("updates only the optional Figma PAT while preserving existing gateway credentials", async () => {
    const uiDir = await tempDir("keiko-gw-ui-figma-update-");
    const evidenceDir = await tempDir("keiko-gw-ev-figma-update-");
    let smokeCalls = 0;
    const figmaSmokeCalls: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        smokeCalls += 1;
        return Promise.resolve([modelIds[0] ?? "example-chat-model"]);
      },
      figmaCredentialTester: (token) => {
        figmaSmokeCalls.push(token);
        return Promise.resolve();
      },
    });

    const first = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(first.status).toBe(200);
    expect(smokeCalls).toBe(1);

    const updated = await handleGatewaySetup(
      ctx({ preserveExisting: true, figmaAccessToken: " figd_updated-config-token " }),
      deps,
    );

    expect(updated.status).toBe(200);
    expect(smokeCalls).toBe(1);
    expect(figmaSmokeCalls).toEqual(["figd_updated-config-token"]);
    const config = currentGatewayConfig(deps);
    expect(config?.providers[0]?.baseUrl).toBe("https://llm-gateway.example.com");
    expect(config?.providers[0]?.apiKey).toBe("example-secret-token");
    expect(config?.figma?.accessToken).toBe("figd_updated-config-token");
    expect(JSON.stringify(updated.body)).not.toContain("figd_updated-config-token");
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    // Issue #1320: preserve-existing re-persists only references — never the plaintext credential
    // or the Figma PAT, which is routed into the encrypted token vault.
    expect(saved).not.toContain("example-secret-token");
    expect(saved).not.toContain("figd_updated-config-token");
    expect(saved).toContain("apiKeySecretRef");
    const figmaVault = readFileSync(join(evidenceDir, "figma", "figma-token.vault"), "utf8");
    expect(figmaVault).not.toContain("figd_updated-config-token");
    expect(figmaVault.startsWith("kv1.")).toBe(true);
    deps.store.close();
  });

  it("rejects an invalid Figma PAT update without overwriting the stored gateway config", async () => {
    const uiDir = await tempDir("keiko-gw-ui-figma-invalid-");
    const evidenceDir = await tempDir("keiko-gw-ev-figma-invalid-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
      figmaCredentialTester: () => Promise.reject(new FigmaConnectorError("FIGMA_TOKEN_INVALID")),
    });

    const first = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(first.status).toBe(200);
    const savedBefore = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");

    const updated = await handleGatewaySetup(
      ctx({ preserveExisting: true, figmaAccessToken: "figd_invalid-config-token" }),
      deps,
    );

    expect(updated.status).toBe(400);
    expect(JSON.stringify(updated.body)).toContain("FIGMA_TOKEN_INVALID");
    expect(JSON.stringify(updated.body)).not.toContain("figd_invalid-config-token");
    expect(currentGatewayConfig(deps)?.figma?.accessToken).toBeUndefined();
    expect(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")).toBe(savedBefore);
    deps.store.close();
  });

  it("stores selected image-input capabilities only for tested model ids", async () => {
    const uiDir = await tempDir("keiko-gw-ui-image-input-");
    const evidenceDir = await tempDir("keiko-gw-ev-image-input-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["text-chat", "vision-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        imageInputModelIds: " vision-chat \n vision-chat ",
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const saved = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
      readonly providers: readonly {
        readonly modelId: string;
        readonly capability: { readonly supportsImageInput: boolean };
      }[];
    };
    expect(
      saved.providers.map((provider) => ({
        modelId: provider.modelId,
        supportsImageInput: provider.capability.supportsImageInput,
      })),
    ).toEqual([
      { modelId: "text-chat", supportsImageInput: false },
      { modelId: "vision-chat", supportsImageInput: true },
    ]);
    expect(JSON.stringify(result.body)).toContain('"supportsImageInput":true');
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    deps.store.close();
  });

  it("distinguishes an explicitly empty image list from an absent one in update mode", async () => {
    // Review finding on #3031: the wire must be able to say "no image-capable models" — an
    // explicit empty list clears the stored set, while an absent field keeps inheriting it,
    // exactly like the workflow-eligible field.
    const uiDir = await tempDir("keiko-gw-ui-image-empty-");
    const evidenceDir = await tempDir("keiko-gw-ev-image-empty-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["vision-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const first = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        imageInputModelIds: ["vision-chat"],
      }),
      deps,
    );
    expect(first.status).toBe(200);

    const savedImageFlags = (): readonly boolean[] => {
      const saved = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
        readonly providers: readonly {
          readonly capability: { readonly supportsImageInput: boolean };
        }[];
      };
      return saved.providers.map((provider) => provider.capability.supportsImageInput);
    };
    expect(savedImageFlags()).toEqual([true]);

    // Absent field: the stored image-capable set survives the update untouched.
    const inherited = await handleGatewaySetup(
      ctx({ preserveExisting: true, timeoutMs: 90_000 }),
      deps,
    );
    expect(inherited.status).toBe(200);
    expect(savedImageFlags()).toEqual([true]);

    // Explicit empty list: the stored image-capable set clears.
    const cleared = await handleGatewaySetup(
      ctx({ preserveExisting: true, imageInputModelIds: [] }),
      deps,
    );
    expect(cleared.status).toBe(200);
    expect(savedImageFlags()).toEqual([false]);
    deps.store.close();
  });

  it("patches image flags in place — a metadata edit cannot delete a provider", async () => {
    // Review finding on #3037 (P1): routing a flags-only image clear through the verified
    // rebuild meant a transient smoke failure of an UNRELATED chat model silently deleted that
    // provider. Clears and shrinks now patch the stored capability flags in place, exactly like
    // workflow eligibility — no probe, no rebuild, nothing to lose.
    const uiDir = await tempDir("keiko-gw-ui-image-patch-");
    const evidenceDir = await tempDir("keiko-gw-ev-image-patch-");
    let probes = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["stable-chat", "flaky-chat", "vision-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probes += 1;
        // After the first setup, every probe transiently drops flaky-chat.
        return Promise.resolve(
          probes === 1 ? modelIds : modelIds.filter((id) => id !== "flaky-chat"),
        );
      },
    });
    const first = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        imageInputModelIds: ["vision-chat"],
      }),
      deps,
    );
    expect(first.status).toBe(200);

    const clearedFlags = await handleGatewaySetup(
      ctx({ preserveExisting: true, imageInputModelIds: [] }),
      deps,
    );
    expect(clearedFlags.status).toBe(200);
    const config = currentGatewayConfig(deps);
    // No probe ran for the flags-only edit, and the flaky provider SURVIVED.
    expect(probes).toBe(1);
    expect(config?.providers.map((provider) => provider.modelId).sort()).toEqual([
      "flaky-chat",
      "stable-chat",
      "vision-chat",
    ]);
    expect(
      config?.capabilities?.every(
        (capability) => capability.kind !== "chat" || !capability.supportsImageInput,
      ),
    ).toBe(true);
    deps.store.close();
  });

  // 1.1.13 field report: a fresh setup against a gateway that declares no window must install the
  // model as window-ASSUMED immediately — not only after a reload migrates the placeholder.
  it("installs an undeclared chat window as assumed on fresh setup, without a restart", async () => {
    const uiDir = await tempDir("keiko-gw-ui-assumed-window-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-assumed-window-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["hosted-vllm-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    const live = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "hosted-vllm-chat",
    );
    expect(live?.contextWindowAssumed).toBe(true);
    const saved = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
      readonly providers?: readonly {
        readonly modelId: string;
        readonly capability?: { readonly contextWindowAssumed?: boolean };
      }[];
    };
    expect(
      saved.providers?.find((item) => item.modelId === "hosted-vllm-chat")?.capability
        ?.contextWindowAssumed,
    ).toBe(true);
    deps.store.close();
  });

  // A re-setup must keep what a stored window's provenance records: it is assumed only while nobody
  // has stated it. A gateway's declaration ends the assumption (and replaces a reported window), but
  // a rediscovery that declares nothing must neither invent an assumption for a window a provider
  // reported or a probe measured, nor forget one for a window that was never stated.
  it.each([
    {
      title: "an assumed window stays assumed while discovery declares nothing",
      stored: { contextWindow: 4_096, contextWindowAssumed: true },
      declared: undefined,
      expected: {
        contextWindow: 4_096,
        contextWindowAssumed: true,
        contextWindowReported: undefined,
      },
    },
    {
      title: "a declared window ends the assumption",
      stored: { contextWindow: 4_096, contextWindowAssumed: true },
      declared: 131_072,
      expected: {
        contextWindow: 131_072,
        contextWindowAssumed: undefined,
        contextWindowReported: undefined,
      },
    },
    {
      title: "a provider-reported window survives a rediscovery that declares nothing",
      stored: { contextWindow: 200_000, contextWindowReported: true },
      declared: undefined,
      expected: {
        contextWindow: 200_000,
        contextWindowAssumed: undefined,
        contextWindowReported: true,
      },
    },
    {
      title: "a declared window replaces a provider-reported one",
      stored: { contextWindow: 200_000, contextWindowReported: true },
      declared: 131_072,
      expected: {
        contextWindow: 131_072,
        contextWindowAssumed: undefined,
        contextWindowReported: undefined,
      },
    },
    {
      title: "a measured window (neither flag) stays measured",
      stored: { contextWindow: 32_000 },
      declared: undefined,
      expected: {
        contextWindow: 32_000,
        contextWindowAssumed: undefined,
        contextWindowReported: undefined,
      },
    },
  ] as const)("keeps window provenance across a re-setup: $title", async (row) => {
    const baseUrl = "https://llm-gateway.example.com/v1";
    const deps = createUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-window-provenance-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(await tempDir("keiko-gw-ui-window-provenance-"), "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve(
          row.declared === undefined
            ? ["hosted-vllm-chat"]
            : parseModelDiscovery({
                data: [
                  {
                    model_name: "hosted-vllm-chat",
                    model_info: { mode: "chat", max_input_tokens: row.declared },
                  },
                ],
              }),
        ),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "hosted-vllm-chat",
            baseUrl,
            apiKey: "old-token",
            capability: { ...createDefaultChatCapability("hosted-vllm-chat"), ...row.stored },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const result = await handleGatewaySetup(ctx({ baseUrl, apiKey: "example-secret-token" }), deps);

    expect(result.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "hosted-vllm-chat",
    );
    expect({
      contextWindow: capability?.contextWindow,
      contextWindowAssumed: capability?.contextWindowAssumed,
      contextWindowReported: capability?.contextWindowReported,
    }).toEqual(row.expected);
    deps.store.close();
  });

  it("keeps a NEW image claim on the verified rebuild path", async () => {
    // Expanding image capability onto an id that never carried it still demands the vision
    // probe — only clears and shrinks are metadata edits.
    const uiDir = await tempDir("keiko-gw-ui-image-expand-");
    const evidenceDir = await tempDir("keiko-gw-ev-image-expand-");
    let probes = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["text-chat", "vision-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probes += 1;
        return Promise.resolve(modelIds);
      },
    });
    const first = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(first.status).toBe(200);
    const before = probes;

    const expanded = await handleGatewaySetup(
      ctx({ preserveExisting: true, imageInputModelIds: ["vision-chat"] }),
      deps,
    );
    expect(expanded.status).toBe(200);
    // The expansion was verified — the probe ran again.
    expect(probes).toBeGreaterThan(before);
    expect(
      currentGatewayConfig(deps)?.capabilities?.find((item) => item.id === "vision-chat")
        ?.supportsImageInput,
    ).toBe(true);
    deps.store.close();
  });

  it("lets an explicit deployment list turn a stored embedding back into chat", async () => {
    // Review finding on #3037: unioning the STORED embedding kinds over an explicitly submitted
    // deployment list made a mis-kinded embedding permanent — a corrected upload declaring the
    // model as chat could never get it chat-probed again. Stored kinds apply to INHERITED
    // deployments only, like every other stored restore list.
    const uiDir = await tempDir("keiko-gw-ui-embed-correct-");
    const probedModelIds: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-embed-correct-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probedModelIds.push(...modelIds);
        return Promise.resolve(modelIds);
      },
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "model-x",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: { id: "model-x", kind: "embedding" },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    // The corrected upload submits an EXPLICIT deployment list declaring model-x as chat (no
    // embedding assertion) — the stored embedding kind must not override it.
    const body = {
      preserveExisting: true,
      apiKey: "rotated-token",
      deploymentNames: ["example-chat-model", "model-x"],
    };
    const preview = await handleGatewaySetup(ctx(body), deps);
    expect(preview.status).toBe(202);
    const { embeddingChange } = preview.body as GatewaySetupEmbeddingChangeResponse;
    expect(embeddingChange).toMatchObject({ fromModelId: "model-x", toModelId: null });
    expect(selectEmbeddingModelId(currentGatewayConfig(deps))).toBe("model-x");
    const corrected = await handleGatewaySetup(
      ctx({
        ...body,
        embeddingSelection: { action: "confirm", revision: embeddingChange.revision },
      }),
      deps,
    );
    expect(corrected.status).toBe(200);
    expect(probedModelIds).toContain("model-x");
    const savedKind = currentGatewayConfig(deps)?.capabilities?.find(
      (capability) => capability.id === "model-x",
    )?.kind;
    expect(savedKind).toBe("chat");
    deps.store.close();
  });

  it("honours client-asserted embedding kinds on a FRESH setup", async () => {
    // Review finding on #3037 (P1): on first setup there is no stored kind, so an imported
    // embedding whose id defies the name heuristic was chat-probed and dropped (or persisted as
    // chat). The importer now asserts the kinds through embeddingModelIds.
    const uiDir = await tempDir("keiko-gw-ui-embed-fresh-");
    const evidenceDir = await tempDir("keiko-gw-ev-embed-fresh-");
    const probedModelIds: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probedModelIds.push(...modelIds);
        return Promise.resolve(modelIds.filter((modelId) => modelId !== "vectorizer-v2"));
      },
    });

    const created = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        deploymentNames: ["example-chat", "vectorizer-v2"],
        embeddingModelIds: ["vectorizer-v2"],
      }),
      deps,
    );
    expect(created.status).toBe(200);
    const config = currentGatewayConfig(deps);
    expect(config?.capabilities?.find((item) => item.id === "vectorizer-v2")?.kind).toBe(
      "embedding",
    );
    expect(probedModelIds).not.toContain("vectorizer-v2");
    deps.store.close();
  });

  it("reports the models it refuses to configure instead of dropping them silently", async () => {
    // Self-audit finding: the unsupported-model list was computed and then never left the server.
    // An operator whose gateway offers a rerank engine must see that Keiko knows it and why it is
    // unused — silence here is what made the field incident undiagnosable.
    const uiDir = await tempDir("keiko-gw-ui-unsupported-report-");
    const evidenceDir = await tempDir("keiko-gw-ev-unsupported-report-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      // Drives the REAL classifier: the payload declares a rerank model, and it is the classifier
      // that must refuse it. Stubbing `unsupportedModels` here would assert the fixture instead.
      gatewayModelDiscovery: () =>
        Promise.resolve(
          normalizeDiscoveryPayloadForSetup({
            data: [
              { model_name: "example-chat", model_info: { mode: "chat" } },
              { model_name: "house-reranker", model_info: { mode: "rerank" } },
            ],
          }),
        ),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    // The reranker candidate is probed before it may be wired; this fixture's engine does not
    // answer, so it stays a reported, unconfigured model. Injected so the run never opens a socket.
    Object.assign(deps, {
      rerankRequest: () => Promise.resolve({ ok: false, kind: "transport" } as const),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      unsupportedModels: [{ id: "house-reranker", reason: "rerank" }],
    });
    expect(currentGatewayConfig(deps)?.reranker).toBeUndefined();
    deps.store.close();
  });

  it("keeps an embedding model whose role the operator asserted, even when its probe fails", async () => {
    // A3b: a probe failure must never unpin a model an operator explicitly declared as an
    // embedding model. A brief outage during a re-save would otherwise cut every working
    // Knowledge Pod loose from its embedding space.
    const uiDir = await tempDir("keiko-gw-ui-embed-retain-");
    const evidenceDir = await tempDir("keiko-gw-ev-embed-retain-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve({
          modelIds: ["example-chat", "asserted-vectorizer"],
          chatModelIds: ["example-chat"],
          embeddingModelIds: ["asserted-vectorizer"],
        }),
      // The endpoint answers nothing for the embedding candidate.
      gatewayEmbeddingProbe: () => Promise.resolve([]),
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        embeddingModelIds: ["asserted-vectorizer"],
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.providers.map((provider) => provider.modelId)).toContain(
      "asserted-vectorizer",
    );
    expect(result.body).toMatchObject({ unverifiedEmbeddingModelIds: ["asserted-vectorizer"] });
    deps.store.close();
  });

  it("keeps setting up when /model/info answers with an error status", async () => {
    // Self-audit finding: a management route that answers 401/403/429/5xx is common (ingress rules,
    // a virtual key without management scope, a rate-limited proxy). Those gateways set up fine by
    // degrading to /models, and must keep doing so — only mode enrichment is lost, and a genuinely
    // bad credential is still caught loudly by the chat smoke test.
    const uiDir = await tempDir("keiko-gw-ui-modelinfo-401-");
    const evidenceDir = await tempDir("keiko-gw-ev-modelinfo-401-");
    const originalFetch = globalThis.fetch;
    const fakeFetch: typeof fetch = (url, _init) => {
      const href = fetchInputUrl(url);
      const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      if (href.endsWith("/model/info")) {
        return Promise.resolve(new Response("{}", { status: 403 }));
      }
      if (href.endsWith("/models")) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "fallback-chat" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(currentGatewayConfig(deps)?.providers.map((p) => p.modelId)).toEqual([
        "fallback-chat",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("keeps embedding models that merely declare chat_completion: false", () => {
    // Self-audit finding: making the classifier strict dropped these. `chat_completion: false`
    // states what a model is NOT, which is not a role — an embedding model legitimately carries it.
    expect(
      normalizeDiscoveryPayloadForSetup({
        data: [
          { id: "house-chat" },
          { id: "text-embedding-house", capabilities: { chat_completion: false } },
        ],
      }),
    ).toMatchObject({
      chatModelIds: ["house-chat"],
      embeddingModelIds: ["text-embedding-house"],
    });
  });

  it("intersects routing alias limits independently of deployment order", () => {
    const deployments = [
      {
        model_name: "shared-chat",
        model_info: {
          mode: "chat",
          max_input_tokens: 131_072,
          max_output_tokens: 16_384,
          supports_function_calling: true,
        },
      },
      {
        model_name: "shared-chat",
        model_info: {
          mode: "chat",
          max_input_tokens: 32_768,
          max_output_tokens: 4_096,
          supports_function_calling: false,
        },
      },
    ];
    const forward = parseModelDiscovery({ data: deployments });
    const reverse = parseModelDiscovery({ data: [...deployments].reverse() });
    expect(forward.modelMetadata?.["shared-chat"]).toMatchObject({
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      toolCalling: false,
    });
    expect(reverse).toEqual(forward);
  });

  // #3905: the tool-calling proof is bound to the deployment the gateway reports behind an alias.
  describe("deployment identity behind an alias", () => {
    const deployment = (
      model: string,
      extra: { readonly id?: string; readonly apiBase?: string } = {},
    ): Record<string, unknown> => ({
      model_name: "shared-chat",
      litellm_params: {
        model,
        ...(extra.apiBase === undefined ? {} : { api_base: extra.apiBase }),
      },
      model_info: { mode: "chat", ...(extra.id === undefined ? {} : { id: extra.id }) },
    });
    const identityOf = (data: readonly Record<string, unknown>[]): string | undefined =>
      parseModelDiscovery({ data }).modelMetadata?.["shared-chat"]?.deploymentIdentitySha256;

    it("derives one digest of the reported deployment and never echoes the raw values", () => {
      const parsed = parseModelDiscovery({
        data: [
          deployment("ollama/private-model-name", {
            id: "private-deployment-id",
            apiBase: "http://private-backend.invalid:11434",
          }),
        ],
      });
      expect(parsed.modelMetadata?.["shared-chat"]?.deploymentIdentitySha256).toMatch(
        /^[a-f0-9]{64}$/u,
      );
      const encoded = JSON.stringify(parsed);
      for (const raw of ["private-model-name", "private-deployment-id", "private-backend"])
        expect(encoded).not.toContain(raw);
    });

    it("changes when the gateway re-points the same alias to another deployment", () => {
      const before = identityOf([deployment("ollama/gemma-3", { id: "dep-1" })]);
      expect(identityOf([deployment("ollama/gemma-3", { id: "dep-1" })])).toBe(before);
      expect(identityOf([deployment("ollama/qwen-3", { id: "dep-1" })])).not.toBe(before);
      expect(identityOf([deployment("ollama/gemma-3", { id: "dep-2" })])).not.toBe(before);
      expect(
        identityOf([
          deployment("ollama/gemma-3", { id: "dep-1", apiBase: "http://other.invalid" }),
        ]),
      ).not.toBe(before);
    });

    it("is independent of the order the gateway lists the replicas of one alias", () => {
      const first = deployment("ollama/gemma-3", { id: "dep-1" });
      const second = deployment("ollama/gemma-3", { id: "dep-2" });
      const third = deployment("ollama/gemma-3", { id: "dep-3" });
      const forward = identityOf([first, second, third]);
      expect(forward).toMatch(/^[a-f0-9]{64}$/u);
      expect(identityOf([third, second, first])).toBe(forward);
      expect(identityOf([second, third, first])).toBe(forward);
      expect(identityOf([first, second])).not.toBe(forward);
    });

    it("states no identity when the gateway reports no deployment", () => {
      const parsed = parseModelDiscovery({
        data: [{ model_name: "shared-chat", model_info: { mode: "chat" } }, { id: "listed-only" }],
      });
      expect(parsed.modelMetadata?.["shared-chat"]).not.toHaveProperty("deploymentIdentitySha256");
      expect(parsed.modelMetadata?.["listed-only"]).not.toHaveProperty("deploymentIdentitySha256");
    });
  });

  it("uses conservative context geometry if one alias deployment omits its limit", () => {
    const result = parseModelDiscovery({
      data: [
        { model_name: "shared-chat", model_info: { mode: "chat", max_input_tokens: 131_072 } },
        { model_name: "shared-chat", model_info: { mode: "chat" } },
      ],
    });
    expect(result.modelMetadata?.["shared-chat"]?.contextWindow).toBe(4_096);
    // PR #3678 review: the fallback is not a declaration.
    expect(result.modelMetadata?.["shared-chat"]?.contextWindowUndeclared).toBe(true);
  });

  it("installs a partly undeclared replica set as window-assumed", async () => {
    const uiDir = await tempDir("keiko-gw-ui-partly-undeclared-");
    const discovered = parseModelDiscovery({
      data: [
        { model_name: "shared-chat", model_info: { mode: "chat", max_input_tokens: 131_072 } },
        { model_name: "shared-chat", model_info: { mode: "chat" } },
      ],
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-partly-undeclared-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(discovered),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (item) => item.id === "shared-chat",
    );
    expect(capability?.contextWindowAssumed).toBe(true);
    deps.store.close();
  });

  it("keeps prompt capacity when an unknown context has a declared output ceiling", () => {
    const parsed = parseModelDiscovery({
      data: [
        {
          model_name: "shared-chat",
          model_info: { mode: "chat", max_input_tokens: 131_072, max_output_tokens: 16_384 },
        },
        { model_name: "shared-chat", model_info: { mode: "chat", max_output_tokens: 8_192 } },
      ],
    });
    const metadata = parsed.modelMetadata?.["shared-chat"];
    const capability = {
      ...createDefaultChatCapability("shared-chat"),
      contextWindow: metadata?.contextWindow ?? 0,
      maxOutputTokens: metadata?.maxOutputTokens ?? 0,
    };
    expect(capability.contextWindow).toBe(4_096);
    expect(deriveContextProfileFromCapability(capability).effectiveInputBudget).toBeGreaterThan(0);
  });

  it("preserves an authoritative unknown output ceiling in either alias order", () => {
    const entries = [
      { model_name: "shared-chat", model_info: { mode: "chat", max_input_tokens: 131_072 } },
      {
        model_name: "shared-chat",
        model_info: { mode: "chat", max_input_tokens: 131_072, max_output_tokens: 16_384 },
      },
    ];
    for (const data of [entries, [...entries].reverse()]) {
      expect(parseModelDiscovery({ data }).modelMetadata?.["shared-chat"]?.maxOutputTokens).toBe(0);
    }
  });

  it("records alias fallback bounds with body-free correlated analyzer evidence", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      parseModelDiscovery(
        {
          data: [
            {
              model_name: "private-customer-alias",
              model_info: { mode: "chat", max_input_tokens: 131_072 },
            },
            { model_name: "private-customer-alias", model_info: { mode: "chat" } },
            {
              model_name: "private-customer-alias",
              model_info: { mode: "chat", max_input_tokens: 131_072 },
            },
          ],
        },
        "corr-alias-intersection",
      );
      const event = sink.events
        .filter((entry) => entry.op === "gateway.discovery.alias-intersection")
        .at(-1);
      expect(event).toMatchObject({
        correlationId: "corr-alias-intersection",
        extra: {
          state: "intersected",
          deploymentCount: 3,
          contextWindow: 4_096,
          maxOutputTokens: 0,
          undeclaredOutputLimit: true,
          undeclaredLimit: true,
          reasoningOptionCount: 0,
          completeness: "complete",
          loss: "none",
        },
      });
      expect(event?.extra?.modelIdDigest).toMatch(/^[a-f0-9]{16}$/u);
      expect(JSON.stringify(event)).not.toContain("private-customer-alias");
      expectActivityLogProof(
        "gateway.discovery.alias-intersection.line",
        formatActivityLogProofLine(event ?? {}),
      );
    } finally {
      resetServerLogger();
    }
  });

  // #4271 L3: a LiteLLM gateway is read twice (the /model/info metadata, then the /models listing
  // merged with it). Only the merged listing is the discovery result, so each alias is recorded once.
  it.each([
    { name: "listing merged with /model/info", extra: {} },
    {
      name: "explicit deployment names read from /model/info alone",
      extra: { deploymentNames: ["alias-once"] },
    },
  ])("records each alias intersection once per discovery: $name", async ({ extra }) => {
    const uiDir = await tempDir("keiko-gw-ui-alias-once-");
    const evidenceDir = await tempDir("keiko-gw-ev-alias-once-");
    const originalFetch = globalThis.fetch;
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const json = (body: unknown): Promise<Response> =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    globalThis.fetch = (url): Promise<Response> => {
      const href = fetchInputUrl(url);
      const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      if (href.endsWith("/model/info")) {
        return json({
          data: [
            { model_name: "alias-once", model_info: { mode: "chat", max_input_tokens: 131_072 } },
          ],
        });
      }
      if (href.endsWith("/models")) return json({ data: [{ id: "alias-once" }] });
      return json({
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      });
    };
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx(
          {
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "example-secret-token",
            ...extra,
          },
          "corr-alias-once",
        ),
        deps,
      );
      expect(result.status).toBe(200);
      const lines = sink.events.filter(
        (entry) => entry.op === "gateway.discovery.alias-intersection",
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ correlationId: "corr-alias-once" });
    } finally {
      resetServerLogger();
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it.each([false, true])(
    "rejects explicit non-chat alias capabilities, reversed=%s",
    (reversed) => {
      const entries = [
        { model_name: "mixed-chat", capabilities: { chat_completion: false } },
        { model_name: "mixed-chat", model_info: { mode: "chat" } },
      ];
      const result = parseModelDiscovery({
        data: [
          ...(reversed ? entries.reverse() : entries),
          { model_name: "mixed-chat", model_info: { mode: "chat" } },
          { model_name: "healthy-chat", model_info: { mode: "chat" } },
        ],
      });
      expect(result.chatModelIds).toEqual(["healthy-chat"]);
    },
  );

  it("records both normalized bounds of a single deployment", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      parseModelDiscovery(
        {
          data: [
            {
              model_name: "private-single-alias",
              max_input_tokens: 131_072,
              model_info: { mode: "chat", max_input_tokens: 32_768, max_output_tokens: 8_192 },
              litellm_params: { max_tokens: 2_048 },
            },
          ],
        },
        "corr-single-deployment",
      );
      const event = sink.events.find(
        (entry) => entry.op === "gateway.discovery.alias-intersection",
      );
      expect(event).toMatchObject({
        correlationId: "corr-single-deployment",
        extra: {
          state: "normalized",
          contextWindow: 32_768,
          maxOutputTokens: 2_048,
          undeclaredLimit: false,
          undeclaredOutputLimit: false,
        },
      });
      const line = formatActivityLogProofLine(event ?? {});
      expectActivityLogProof("gateway.discovery.alias-intersection.line", line);
      expect(line).not.toContain("private-single-alias");
    } finally {
      resetServerLogger();
    }
  });

  it("clears stored reasoning choices on same-endpoint alias rediscovery", async () => {
    const uiDir = await tempDir("keiko-alias-reasoning-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-alias-evidence-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
      gatewayModelDiscovery: () =>
        Promise.resolve(
          parseModelDiscovery({
            data: [
              {
                model_name: "shared-chat",
                model_info: { mode: "chat", reasoning_efforts: ["low", "high"] },
              },
              { model_name: "shared-chat", model_info: { mode: "chat" } },
            ],
          }),
        ),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new TypeError("Missing fixture config store");
    const raw = {
      providers: [
        {
          modelId: "shared-chat",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "fixture-token",
          capability: {
            ...createDefaultChatCapability("shared-chat"),
            reasoningEfforts: ["medium"],
            maxOutputTokens: 16_384,
          },
        },
      ],
    };
    gatewayConfig.set(parseGatewayConfig(raw), true);
    writeFileSync(gatewayConfig.storagePath, JSON.stringify(raw), "utf8");
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm.example.com/v1",
          apiKey: "fixture-token",
          preserveExisting: false,
          deploymentNames: [],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(
        currentGatewayConfig(deps)?.capabilities?.find(
          (capability) => capability.id === "shared-chat",
        )?.reasoningEfforts ?? [],
      ).toEqual([]);
      expect(
        currentGatewayConfig(deps)?.capabilities?.find(
          (capability) => capability.id === "shared-chat",
        )?.maxOutputTokens,
      ).toBe(0);
    } finally {
      deps.store.close();
    }
  });

  it.each([
    { replicas: 1, explicitEmpty: false },
    { replicas: 2, explicitEmpty: false },
    { replicas: 3, explicitEmpty: false },
    { replicas: 1, explicitEmpty: true },
    { replicas: 2, explicitEmpty: true },
    { replicas: 3, explicitEmpty: true },
  ])(
    "preserves proven context bounds and respects reasoning declarations: %j",
    async ({ replicas, explicitEmpty }) => {
      const uiDir = await tempDir("keiko-alias-reasoning-");
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: await tempDir("keiko-alias-evidence-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(uiDir, "keiko-ui.db"),
        gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
        gatewayModelDiscovery: () =>
          Promise.resolve(
            parseModelDiscovery({
              data: Array.from({ length: replicas }, () => ({
                model_name: "shared-chat",
                model_info: {
                  mode: "chat",
                  ...(explicitEmpty ? { supported_reasoning_efforts: [] } : {}),
                },
              })),
            }),
          ),
      });
      const gatewayConfig = deps.gatewayConfig;
      if (gatewayConfig === undefined) throw new TypeError("Missing fixture config store");
      const raw = {
        providers: [
          {
            modelId: "shared-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "fixture-token",
            capability: {
              ...createDefaultChatCapability("shared-chat"),
              contextWindow: 32_000,
              reasoningEfforts: ["medium"],
              maxOutputTokens: 16_384,
            },
          },
        ],
      };
      gatewayConfig.set(parseGatewayConfig(raw), true);
      writeFileSync(gatewayConfig.storagePath, JSON.stringify(raw), "utf8");
      try {
        const result = await handleGatewaySetup(
          ctx({
            baseUrl: "https://llm.example.com/v1",
            apiKey: "fixture-token",
            preserveExisting: false,
            deploymentNames: [],
          }),
          deps,
        );
        expect(result.status).toBe(200);
        expect(
          currentGatewayConfig(deps)?.capabilities?.find(
            (capability) => capability.id === "shared-chat",
          )?.reasoningEfforts ?? [],
        ).toEqual(explicitEmpty ? [] : ["medium"]);
        expect(
          currentGatewayConfig(deps)?.capabilities?.find(
            (capability) => capability.id === "shared-chat",
          )?.contextWindow,
        ).toBe(32_000);
      } finally {
        deps.store.close();
      }
    },
  );

  it("keeps conflicting deployment roles unusable after a third alias entry", () => {
    const chat = { model_name: "mixed-alias", model_info: { mode: "chat" } };
    const embedding = { model_name: "mixed-alias", model_info: { mode: "embedding" } };
    for (const entries of [
      [chat, embedding, chat],
      [embedding, chat, chat],
      [chat, chat, embedding],
    ]) {
      const result = parseModelDiscovery({
        data: [...entries, { model_name: "healthy-chat", model_info: { mode: "chat" } }],
      });
      expect(result.chatModelIds).toEqual(["healthy-chat"]);
      expect(result.embeddingModelIds).toEqual([]);
      expect(result.modelIds).not.toContain("mixed-alias");
    }
  });

  it("uses the smallest declared bound within a deployment record", () => {
    const result = parseModelDiscovery({
      data: [
        {
          model_name: "bounded-chat",
          max_input_tokens: 131_072,
          model_info: { mode: "chat", max_input_tokens: 32_768, max_output_tokens: 8_192 },
          litellm_params: { max_tokens: 2_048 },
        },
      ],
    });
    expect(result.modelMetadata?.["bounded-chat"]).toMatchObject({
      contextWindow: 32_768,
      maxOutputTokens: 2_048,
    });
  });

  it("rejects a routing alias containing a declared reranker in either order", () => {
    // A declared non-chat backend can receive this alias too; ignoring it would widen authority.
    const entries = [
      { model_name: "shared-alias", model_info: { mode: "rerank" } },
      { model_name: "shared-alias", model_info: { mode: "chat" } },
    ];
    for (const data of [entries, [...entries].reverse()]) {
      expect(() => normalizeDiscoveryPayloadForSetup({ data })).toThrow();
    }
  });

  it("never lets unsupported models consume discovery-cap slots", () => {
    // Self-audit finding: unsupported entries were partitioned AFTER the cap, so a gateway listing
    // many audio/rerank endpoints first pushed its real chat models out of the configured set.
    const unsupportedEntries = Array.from({ length: MAX_DISCOVERED_MODELS }, (_value, index) => ({
      model_name: `speech-${String(index)}`,
      model_info: { mode: "audio_speech" },
    }));
    const parsed = normalizeDiscoveryPayloadForSetup({
      data: [...unsupportedEntries, { model_name: "late-chat", model_info: { mode: "chat" } }],
    });
    expect(parsed.chatModelIds).toEqual(["late-chat"]);
    expect(parsed.truncated).toBeUndefined();
  });

  it("falls back to /models when /model/info exists but lists nothing usable", async () => {
    // Self-audit finding: making discovery strict turned an EMPTY /model/info into a hard setup
    // failure. Only "every entry declared an unsupported mode" is worth surfacing; an empty or
    // unparseable answer is simply not this gateway's enrichment endpoint.
    const uiDir = await tempDir("keiko-gw-ui-modelinfo-empty-");
    const evidenceDir = await tempDir("keiko-gw-ev-modelinfo-empty-");
    const originalFetch = globalThis.fetch;
    const seenPaths: string[] = [];
    const fakeFetch: typeof fetch = (url, _init) => {
      const href = fetchInputUrl(url);
      seenPaths.push(href);
      const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      if (href.endsWith("/model/info")) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (href.endsWith("/models")) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "fallback-chat" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(seenPaths.some((path) => path.endsWith("/models"))).toBe(true);
      expect(currentGatewayConfig(deps)?.providers.map((p) => p.modelId)).toEqual([
        "fallback-chat",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("does not persist a NEW embedding model that cannot answer an embedding request", async () => {
    // Field incident (LiteLLM customer, 2026-08): embedding models were persisted on the strength
    // of a classification alone. A declared embedding endpoint that cannot embed was bound to every
    // new Knowledge Pod and indexing wrote zero vectors with no earlier signal.
    const uiDir = await tempDir("keiko-gw-ui-embed-probe-");
    const evidenceDir = await tempDir("keiko-gw-ev-embed-probe-");
    const probedEmbeddings: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve({
          modelIds: ["example-chat", "works-vectorizer", "broken-vectorizer"],
          chatModelIds: ["example-chat"],
          embeddingModelIds: ["works-vectorizer", "broken-vectorizer"],
        }),
      // Only one of the two declared embedding models actually answers /embeddings.
      gatewayEmbeddingProbe: (_config, ids) => {
        probedEmbeddings.push(...ids);
        return Promise.resolve(ids.filter((id) => id !== "broken-vectorizer"));
      },
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(200);
    const storedIds = currentGatewayConfig(deps)?.providers.map((provider) => provider.modelId);
    expect(storedIds).toContain("works-vectorizer");
    // #4351: the embedding model in use answered; the other listed alias received no request.
    expect(probedEmbeddings).toEqual(["works-vectorizer"]);
    expect(selectEmbeddingModelId(currentGatewayConfig(deps))).toBe("works-vectorizer");
    deps.store.close();
  });

  it("never persists a NEW embedding model that cannot answer as the model in use, and walks to the next", async () => {
    // The original invariant of the pin above: an embedding model that cannot embed must never be
    // bound to a Knowledge Pod. The walk probes one model at a time, in listed order, until one
    // answers; a model that did not answer is dropped.
    const uiDir = await tempDir("keiko-gw-ui-embed-walk-");
    const evidenceDir = await tempDir("keiko-gw-ev-embed-walk-");
    const probedEmbeddings: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve({
          modelIds: ["example-chat", "broken-vectorizer", "works-vectorizer", "later-vectorizer"],
          chatModelIds: ["example-chat"],
          embeddingModelIds: ["broken-vectorizer", "works-vectorizer", "later-vectorizer"],
        }),
      gatewayEmbeddingProbe: (_config, ids) => {
        probedEmbeddings.push(...ids);
        return Promise.resolve(ids.filter((id) => id !== "broken-vectorizer"));
      },
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    const storedIds = currentGatewayConfig(deps)?.providers.map((provider) => provider.modelId);
    expect(storedIds).not.toContain("broken-vectorizer");
    expect(storedIds).toContain("works-vectorizer");
    expect(probedEmbeddings).toEqual(["broken-vectorizer", "works-vectorizer"]);
    expect(selectEmbeddingModelId(currentGatewayConfig(deps))).toBe("works-vectorizer");
    deps.store.close();
  });

  it("preserves stored embedding kinds through preserve-mode rebuilds despite the name heuristic", async () => {
    // Review finding on #3031 (P1): a preserve-mode rebuild inherits the stored deployment ids
    // and reclassifies them by name. A stored embedding provider whose id the heuristic misses
    // (discovery classified it at its own setup time) would be probed as chat, fail the probe,
    // and vanish from the rebuilt config while the user changed something unrelated. Stored
    // capability kinds are authoritative for preserved deployments.
    const uiDir = await tempDir("keiko-gw-ui-embed-kind-");
    const evidenceDir = await tempDir("keiko-gw-ev-embed-kind-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve({
          modelIds: ["example-chat", "vectorizer-v2"],
          chatModelIds: ["example-chat"],
          embeddingModelIds: ["vectorizer-v2"],
        }),
      // A realistic chat probe: an embedding endpoint cannot answer it, so a misclassified
      // embedding id would be dropped as "failed", not rejected loudly.
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(modelIds.filter((modelId) => modelId !== "vectorizer-v2")),
    });

    const first = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(first.status).toBe(200);

    const savedKinds = (): readonly (readonly string[])[] => {
      const saved = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
        readonly providers: readonly {
          readonly modelId: string;
          readonly capability: { readonly kind: string };
        }[];
      };
      return saved.providers.map((provider) => [provider.modelId, provider.capability.kind]);
    };
    expect(savedKinds()).toEqual([
      ["example-chat", "chat"],
      ["vectorizer-v2", "embedding"],
    ]);

    // Clearing image capability rebuilds with inherited deployments — the embedding survives.
    const cleared = await handleGatewaySetup(
      ctx({ preserveExisting: true, imageInputModelIds: [] }),
      deps,
    );
    expect(cleared.status).toBe(200);
    expect(savedKinds()).toEqual([
      ["example-chat", "chat"],
      ["vectorizer-v2", "embedding"],
    ]);

    // Same class: rotating the credential also rebuilds with inherited deployments.
    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "example-rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    expect(savedKinds()).toEqual([
      ["example-chat", "chat"],
      ["vectorizer-v2", "embedding"],
    ]);
    deps.store.close();
  });

  it("keeps a stored disabled tool calling through an endpoint move", async () => {
    // #3037 follow-up: on an endpoint move the URL-matched `existing` misses and the composed
    // capability fell back to the chat default toolCalling: true — silently re-enabling a
    // capability the owner disabled, with nothing probing it (the setup smoke test never
    // exercises tool calling). The stored restriction now survives for ANY chat model until the
    // readiness endpoint re-verifies it with a fresh observation.
    const uiDir = await tempDir("keiko-gw-ui-toolcalling-move-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-toolcalling-move-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const chatCapability = (id: string, toolCalling: boolean): Record<string, unknown> => ({
      id,
      kind: "chat",
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      toolCalling,
      structuredOutput: false,
      streaming: true,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "medium",
      latencyClass: "standard",
      throughputHint: "test chat deployment",
      preferredUseCases: ["Chat"],
      knownLimitations: [],
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "custom-llm",
            baseUrl: "https://old-endpoint.example.com/v1",
            apiKey: "old-token",
            capability: chatCapability("custom-llm", false),
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const moved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://new-endpoint.example.com/v1",
        apiKey: "fresh-token",
        deploymentNames: ["custom-llm"],
      }),
      deps,
    );

    expect(moved.status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "custom-llm").toolCalling).toBe(false);
    deps.store.close();
  });

  it("keeps the Mistral limitation note while tool calling stays disabled", async () => {
    // #3037 follow-up: applyMistralSetupDefaults stripped the limitation note on EVERY preserve
    // rebuild even while toolCalling stayed false — the stored explanation drifted out of the
    // config on each credential rotation. The note now travels with the disabled state,
    // deduplicated, and only a verified toolCalling: true retires it (pinned below by the
    // readiness re-enable test).
    const note =
      "Tool calling is disabled by default for Mistral deployments until endpoint readiness verifies it";
    const uiDir = await tempDir("keiko-gw-ui-mistral-note-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-mistral-note-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "Mistral-Large-3",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: {
              id: "Mistral-Large-3",
              kind: "chat",
              contextWindow: 128_000,
              maxOutputTokens: 8_192,
              toolCalling: false,
              structuredOutput: false,
              streaming: true,
              supportsImageInput: false,
              supportsDocumentInput: false,
              workflowEligible: false,
              costClass: "medium",
              latencyClass: "standard",
              throughputHint: "test chat deployment",
              preferredUseCases: ["Chat"],
              knownLimitations: [note],
            },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const noteCount = (): number =>
      requiredCapability(requiredGatewayConfig(deps), "Mistral-Large-3").knownLimitations.filter(
        (limitation) => limitation === note,
      ).length;

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "Mistral-Large-3").toolCalling).toBe(
      false,
    );
    expect(noteCount()).toBe(1);

    // A second rotation must neither drop nor duplicate the note.
    const again = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "second-rotated-token" }),
      deps,
    );
    expect(again.status).toBe(200);
    expect(noteCount()).toBe(1);
    deps.store.close();
  });

  it("removes the Mistral limitation note only after a verified tool-calling observation", async () => {
    const note =
      "Tool calling is disabled by default for Mistral deployments until endpoint readiness verifies it";
    const uiDir = await tempDir("keiko-gw-ui-mistral-verified-note-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-mistral-verified-note-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "Mistral-Large-3",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
        ],
        capabilities: [
          {
            id: "Mistral-Large-3",
            kind: "chat",
            contextWindow: 128_000,
            maxOutputTokens: 8_192,
            toolCalling: false,
            structuredOutput: false,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: false,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "test chat deployment",
            preferredUseCases: ["Chat"],
            knownLimitations: [note],
          },
        ],
      }),
      true,
    );
    gatewayConfig.recordVerifiedCapability(
      "Mistral-Large-3",
      { toolCalling: true },
      "2026-08-28T12:00:00.000Z",
      gatewayConfig.generation(),
    );

    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: true } }), params: { modelId: "Mistral-Large-3" } },
      deps,
    );

    expect(result.status).toBe(200);
    expect(
      requiredCapability(requiredGatewayConfig(deps), "Mistral-Large-3").knownLimitations,
    ).not.toContain(note);
    deps.store.close();
  });

  // PR #3678: a setup rebuild produces providers and capabilities only; the operator's grounded-
  // answer policy and PR branding must survive it verbatim, never fall back to the defaults. The
  // coding outage window is the same kind of operator block (#3873): 0 is the explicit fail-fast
  // opt-out, so a falsy check that drops it would silently restore the ten-minute default.
  it.each([0, 1_800_000])(
    "keeps the grounded-answer policy, the branding and a coding outage window of %i ms through a preserve-mode rebuild",
    async (codingOutageWindowMs) => {
      const uiDir = await tempDir("keiko-gw-ui-policy-blocks-");
      const evidenceDir = await tempDir("keiko-gw-ev-policy-blocks-");
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir,
        env: { ...VAULT_ENV },
        uiDbPath: join(uiDir, "keiko-ui.db"),
        gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
        gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
      });
      const gatewayConfig = deps.gatewayConfig;
      if (gatewayConfig === undefined) throw new Error("expected gateway config store");
      gatewayConfig.set(
        parseGatewayConfig({
          providers: [
            {
              modelId: "example-chat",
              baseUrl: "https://llm.example.com/v1",
              apiKey: "chat-token",
            },
          ],
          circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
          codingOutageWindowMs,
          atlassian: {
            privateTargets: [
              { baseUrl: "https://jira.operator.test/context", addressClass: "private" },
            ],
          },
          groundedAnswers: { ownAssessment: "disabled" },
          branding: { logoUrl: "https://assets.example.invalid/keiko.svg" },
        }),
        true,
      );

      const result = await handleGatewaySetup(
        ctx({
          preserveExisting: true,
          imageInputModelIds: [],
          atlassian: {
            privateTargets: [{ baseUrl: "https://attacker.test", addressClass: "loopback" }],
          },
        }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(currentGatewayConfig(deps)?.atlassian).toEqual({
        privateTargets: [
          { baseUrl: "https://jira.operator.test/context", addressClass: "private" },
        ],
      });
      expect(currentGatewayConfig(deps)?.groundedAnswers).toEqual({ ownAssessment: "disabled" });
      expect(currentGatewayConfig(deps)?.branding).toEqual({
        logoUrl: "https://assets.example.invalid/keiko.svg",
      });
      expect(currentGatewayConfig(deps)).toHaveProperty(
        "codingOutageWindowMs",
        codingOutageWindowMs,
      );
      deps.store.close();
    },
  );

  it("restores stored OCR providers verbatim through preserve-mode rebuilds", async () => {
    // Review finding on #3031 (P1): the rebuild only re-derives chat and embedding providers, so
    // a stored ocr-vision provider was chat-probed and silently dropped (or reclassified) by an
    // unrelated preserve-mode update. Stored OCR providers now bypass the probe and are restored
    // like voice providers.
    const uiDir = await tempDir("keiko-gw-ui-ocr-kind-");
    const evidenceDir = await tempDir("keiko-gw-ev-ocr-kind-");
    const probedModelIds: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probedModelIds.push(...modelIds);
        return Promise.resolve(
          modelIds.filter((modelId) => modelId !== "scan-ocr" && modelId !== "remote-ocr"),
        );
      },
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "scan-ocr",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: durableOcrCapability("scan-ocr"),
          },
          {
            modelId: "remote-ocr",
            baseUrl: "https://ocr.example.com",
            apiKey: "dedicated-ocr-token",
            capability: durableOcrCapability("remote-ocr"),
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    // Persisted credentials live in the vault, so token assertions go through the loaded
    // configuration exactly like the other rotation tests in this file.
    const savedOcr = (): ReadonlyMap<string, { kind: string | undefined; apiKey: string }> => {
      const config = currentGatewayConfig(deps);
      return new Map(
        (config?.providers ?? []).map((provider) => [
          provider.modelId,
          {
            kind: config?.capabilities?.find((item) => item.id === provider.modelId)?.kind,
            apiKey: provider.apiKey,
          },
        ]),
      );
    };

    const cleared = await handleGatewaySetup(
      ctx({ preserveExisting: true, imageInputModelIds: [] }),
      deps,
    );
    expect(cleared.status).toBe(200);
    expect(savedOcr().get("scan-ocr")).toMatchObject({ kind: "ocr-vision" });
    expect(savedOcr().get("remote-ocr")).toMatchObject({ kind: "ocr-vision" });
    // The stored OCR deployments are never chat-probed — they have no chat protocol to answer.
    expect(probedModelIds).not.toContain("scan-ocr");
    expect(probedModelIds).not.toContain("remote-ocr");

    // Rotating the gateway token refreshes the same-endpoint OCR credential with it (the old
    // token dies with the rotation) while a dedicated-endpoint OCR keeps its own — the fresh
    // token must never travel to a URL it was not tested against (review finding on #3031).
    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "example-rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    expect(savedOcr().get("scan-ocr")).toMatchObject({ apiKey: "example-rotated-token" });
    expect(savedOcr().get("remote-ocr")).toMatchObject({ apiKey: "dedicated-ocr-token" });

    // Rotating the credential together with the authentication header must move BOTH onto the
    // restored same-endpoint OCR provider — the fresh token in the obsolete header would break
    // OCR after an otherwise successful save (review finding on #3037). The dedicated-endpoint
    // OCR keeps its own header exactly like its own token.
    const rotatedHeader = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        apiKey: "example-header-rotated-token",
        apiKeyHeaderName: "x-litellm-key",
      }),
      deps,
    );
    expect(rotatedHeader.status).toBe(200);
    const savedHeaders = new Map(
      (currentGatewayConfig(deps)?.providers ?? []).map((provider) => [
        provider.modelId,
        { apiKey: provider.apiKey, apiKeyHeaderName: provider.apiKeyHeaderName },
      ]),
    );
    expect(savedHeaders.get("scan-ocr")).toEqual({
      apiKey: "example-header-rotated-token",
      apiKeyHeaderName: "x-litellm-key",
    });
    // The dedicated OCR keeps its own header — pinned positively (the fixture stores no header,
    // so the parser's bearer default "authorization" is the exact preserved value).
    expect(savedHeaders.get("remote-ocr")).toMatchObject({ apiKeyHeaderName: "authorization" });

    // Moving the gateway endpoint takes every shared-connection provider along — URL, token,
    // and header travel together, because the old connection dies with the update; the
    // dedicated-endpoint OCR keeps its own connection untouched (review finding on #3037).
    const moved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://moved-llm.example.com/v1",
        apiKey: "moved-token",
      }),
      deps,
    );
    expect(moved.status).toBe(200);
    const movedConnections = new Map(
      (currentGatewayConfig(deps)?.providers ?? []).map((provider) => [
        provider.modelId,
        { baseUrl: provider.baseUrl, apiKey: provider.apiKey },
      ]),
    );
    expect(movedConnections.get("scan-ocr")).toEqual({
      baseUrl: "https://moved-llm.example.com/v1",
      apiKey: "moved-token",
    });
    expect(movedConnections.get("remote-ocr")).toEqual({
      baseUrl: "https://ocr.example.com",
      apiKey: "dedicated-ocr-token",
    });

    // An explicitly submitted deployment list is authoritative: OCR restoration applies only to
    // inherited deployments, so omitting the OCR ids here REMOVES them (review finding on #3031).
    const replaced = await handleGatewaySetup(
      ctx({ preserveExisting: true, deploymentNames: ["example-chat"] }),
      deps,
    );
    expect(replaced.status).toBe(200);
    expect(savedOcr().get("scan-ocr")).toBeUndefined();
    expect(savedOcr().get("remote-ocr")).toBeUndefined();
    deps.store.close();
  });

  // Shared by the two durable-classification tests below (review finding on #3040).
  const durableOcrCapability = (id: string): Record<string, unknown> => ({
    id,
    kind: "ocr-vision",
    contextWindow: 32_000,
    maxOutputTokens: 4_096,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: true,
    workflowEligible: false,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "test ocr deployment",
    preferredUseCases: ["Document OCR"],
    knownLimitations: [],
  });

  it("classifies stored-provider sharing from the persisted file, not the env-resolved runtime view", async () => {
    // Codex finding deferred on #3037: the preserve-mode rebuild judged connection sharing on the
    // RUNTIME GatewayConfig, which folds in transient per-model environment overrides
    // (KEIKO_MODEL_<ID>_BASE_URL / _API_KEY). An override moving only the chat provider made the
    // durable file-level sharing relationship invisible, so a credential rotation restored the
    // same-connection OCR provider as "dedicated" with its already-dead token. Sharing is now
    // classified on the persisted configuration (vault-resolved, per-model overrides masked) —
    // the same disk-vs-runtime rule withDiskGatewayEgress draws for egress.
    const uiDir = await tempDir("keiko-gw-ui-durable-share-");
    const evidenceDir = await tempDir("keiko-gw-ev-durable-share-");
    // The stored file: chat and scan-ocr SHARE one connection; remote-ocr owns a dedicated one.
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "scan-ocr",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: durableOcrCapability("scan-ocr"),
          },
          {
            modelId: "remote-ocr",
            baseUrl: "https://ocr.example.com",
            apiKey: "dedicated-ocr-token",
            capability: durableOcrCapability("remote-ocr"),
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    // A transient operator override moves ONLY the chat provider at runtime — the durable
    // file-level relationship (chat and scan-ocr share a connection) must survive it.
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {
        ...VAULT_ENV,
        KEIKO_MODEL_EXAMPLE_CHAT_BASE_URL: "https://elsewhere.example.com/v1",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(
          modelIds.filter((modelId) => modelId !== "scan-ocr" && modelId !== "remote-ocr"),
        ),
    });
    const savedConnections = (): ReadonlyMap<string, { apiKey: string; baseUrl: string }> =>
      new Map(
        (currentGatewayConfig(deps)?.providers ?? []).map((provider) => [
          provider.modelId,
          { apiKey: provider.apiKey, baseUrl: provider.baseUrl },
        ]),
      );

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "example-rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    // The old token dies with the rotation: the file-sharing OCR must follow it even though the
    // runtime view shows the chat provider on the overridden endpoint.
    // The shared OCR follows the VERIFIED connection (the runtime-inherited, overridden URL —
    // the smoke test ran there), while the dedicated OCR keeps its own endpoint untouched.
    expect(savedConnections().get("scan-ocr")).toEqual({
      apiKey: "example-rotated-token",
      baseUrl: "https://elsewhere.example.com/v1",
    });
    expect(savedConnections().get("remote-ocr")).toEqual({
      apiKey: "dedicated-ocr-token",
      baseUrl: "https://ocr.example.com",
    });

    // Second rotation against the now-SEALED persisted file (apiKeys live in the vault after the
    // first save): the durable classification must resolve vault references, or every provider
    // would classify as dedicated on the second rotation.
    const resealed = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "example-second-token" }),
      deps,
    );
    expect(resealed.status).toBe(200);
    expect(savedConnections().get("scan-ocr")).toEqual({
      apiKey: "example-second-token",
      baseUrl: "https://elsewhere.example.com/v1",
    });
    expect(savedConnections().get("remote-ocr")).toEqual({
      apiKey: "dedicated-ocr-token",
      baseUrl: "https://ocr.example.com",
    });
    deps.store.close();
  });

  it("falls back to the runtime view when the persisted file is not a valid gateway config", async () => {
    // The documented fail-safe of durableStoredGatewayView: a stored file the gateway parser
    // refuses must not fail the setup — classification degrades to the env-resolved runtime
    // view (exactly the pre-change behavior) and the rotation still completes. The file stays
    // VALID JSON on purpose: byte-corrupt JSON is refused by the separate egress-preservation
    // guard (persistedGatewayEgress fails a preserve-mode save closed rather than risk dropping
    // a persisted egress block it cannot read — review finding on #3040).
    const uiDir = await tempDir("keiko-gw-ui-durable-corrupt-");
    const evidenceDir = await tempDir("keiko-gw-ev-durable-corrupt-");
    const schemaInvalid = JSON.stringify({ providers: [{ modelId: "half-a-provider" }] });
    writeFileSync(join(uiDir, "keiko.config.json"), schemaInvalid, "utf8");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const fresh = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
      deps,
    );
    expect(fresh.status).toBe(200);
    // The fresh save rewrote the file with valid content — break it AGAIN so the rotation's
    // durable parse actually takes the GatewayError fallback (review finding on #3040).
    writeFileSync(join(uiDir, "keiko.config.json"), schemaInvalid, "utf8");

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "example-rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    expect(currentGatewayConfig(deps)?.providers[0]?.apiKey).toBe("example-rotated-token");
    deps.store.close();
  });

  it("keeps parser-required per-model protocol overrides while masking connection identity", async () => {
    // Codex finding on #3040: masking the ENTIRE KEIKO_MODEL_* namespace broke the durable parse
    // for a stored Azure provider whose apiVersion arrives via KEIKO_MODEL_<ID>_API_VERSION —
    // ConfigInvalidError, silent fallback to the env-resolved runtime view, and the
    // misclassification this change exists to fix came back exactly when a URL override was also
    // present. Only the CONNECTION-IDENTITY fields (base URL, api key, header) are masked now;
    // protocol overrides cannot skew sharing and stay available to the parser.
    const uiDir = await tempDir("keiko-gw-ui-durable-protocol-");
    const evidenceDir = await tempDir("keiko-gw-ev-durable-protocol-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://azure.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "azure-openai-deployment",
          },
          {
            modelId: "scan-ocr",
            baseUrl: "https://azure.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "azure-openai-deployment",
            capability: durableOcrCapability("scan-ocr"),
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {
        ...VAULT_ENV,
        // The parser REQUIRES an api version for the deployment style — supplied only via env,
        // together with the style override the same operator ships (the probe candidates carry
        // no file style, so version-without-style would refuse the whole setup).
        KEIKO_MODEL_EXAMPLE_CHAT_ENDPOINT_STYLE: "azure-openai-deployment",
        KEIKO_MODEL_EXAMPLE_CHAT_API_VERSION: "2025-04-01-preview",
        KEIKO_MODEL_SCAN_OCR_ENDPOINT_STYLE: "azure-openai-deployment",
        KEIKO_MODEL_SCAN_OCR_API_VERSION: "2025-04-01-preview",
        // And the transient identity override that hid the sharing relationship.
        KEIKO_MODEL_EXAMPLE_CHAT_BASE_URL: "https://elsewhere.example.com/v1",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(modelIds.filter((modelId) => modelId !== "scan-ocr")),
    });

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "example-rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const scanOcr = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "scan-ocr",
    );
    expect(scanOcr?.apiKey).toBe("example-rotated-token");
    deps.store.close();
  });

  it("keeps a transient credential override from declassifying file-level sharing", async () => {
    // Same class, credential axis: KEIKO_MODEL_<ID>_API_KEY on the chat provider made the
    // runtime primary's credential diverge from the stored file, so every file-sharing provider
    // compared unequal and was restored with its obsolete token after a rotation.
    const uiDir = await tempDir("keiko-gw-ui-durable-cred-");
    const evidenceDir = await tempDir("keiko-gw-ev-durable-cred-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "scan-ocr",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: durableOcrCapability("scan-ocr"),
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {
        ...VAULT_ENV,
        KEIKO_MODEL_EXAMPLE_CHAT_API_KEY: "transient-ops-token",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(modelIds.filter((modelId) => modelId !== "scan-ocr")),
    });

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://llm.example.com/v1",
        apiKey: "example-rotated-token",
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const scanOcr = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "scan-ocr",
    );
    expect(scanOcr?.apiKey).toBe("example-rotated-token");
    deps.store.close();
  });

  it("classifies the stored primary by capability, not by array position", async () => {
    // Review finding on #3037: a valid stored file may list a dedicated voice provider FIRST.
    // Position-zero primary derivation then compared the embedding against the VOICE connection,
    // classified the chat-sharing embedding as dedicated, and restored it verbatim with its
    // obsolete credential after a rotation — the save succeeded and embedding calls died once
    // the old token was revoked.
    const uiDir = await tempDir("keiko-gw-ui-primary-order-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-primary-order-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "keiko-stt",
            baseUrl: "https://voice.example.com",
            apiKey: "voice-token",
            capability: {
              id: "keiko-stt",
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "azure-foundry",
            },
          },
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "text-embedding-3-large",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: { id: "text-embedding-3-large", kind: "embedding" },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const embedding = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "text-embedding-3-large",
    );
    // The chat-sharing embedding follows the rotation; the voice provider keeps its own token.
    expect(embedding?.apiKey).toBe("rotated-token");
    const voice = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "keiko-stt",
    );
    expect(voice?.apiKey).toBe("voice-token");
    deps.store.close();
  });

  it("rotates a voice provider that shares the primary gateway connection", async () => {
    const uiDir = await tempDir("keiko-gw-ui-shared-voice-rotation-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-shared-voice-rotation-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "old-token",
          },
          {
            modelId: "customer-whisper",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "old-token",
            capability: {
              id: "customer-whisper",
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "gateway-managed",
            },
          },
        ],
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "new-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(
      currentGatewayConfig(deps)?.providers.find(
        (provider) => provider.modelId === "customer-whisper",
      )?.apiKey,
    ).toBe("new-token");
    deps.store.close();
  });

  it("derives the primary from the chat role even when a dedicated provider is listed first", async () => {
    // Review finding on #3037: the first NON-VOICE provider can itself be a dedicated embedding
    // — using its connection as the primary misclassified every chat-sharing provider as
    // dedicated, restoring them with revoked credentials after a rotation.
    const uiDir = await tempDir("keiko-gw-ui-primary-chat-role-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-primary-chat-role-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "dedicated-embed",
            baseUrl: "https://embed.example.com",
            apiKey: "dedicated-embed-token",
            capability: { id: "dedicated-embed", kind: "embedding" },
          },
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "shared-embed",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: { id: "shared-embed", kind: "embedding" },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    expect(selectEmbeddingModelId(currentGatewayConfig(deps))).toBe("dedicated-embed");
    const tokens = new Map(
      (currentGatewayConfig(deps)?.providers ?? []).map((provider) => [
        provider.modelId,
        provider.apiKey,
      ]),
    );
    // The chat-sharing embedding follows the rotation; the dedicated one keeps its own token.
    expect(tokens.get("shared-embed")).toBe("rotated-token");
    expect(tokens.get("dedicated-embed")).toBe("dedicated-embed-token");
    deps.store.close();
  });

  it("keeps runtime-only egress out of the persisted config on a rebuild", async () => {
    // Review finding on #3037: `current.egress` is the RUNTIME aggregate — environment-derived
    // proxy/CA/private-network settings included. Persisting it would keep an env opt-in active
    // from disk after the environment is cleared; only what the stored file declares survives,
    // while the running process keeps the aggregate.
    const uiDir = await tempDir("keiko-gw-ui-egress-runtime-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-egress-runtime-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const initial = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" }),
      deps,
    );
    expect(initial.status).toBe(200);
    const storagePath = deps.gatewayConfig?.storagePath ?? "";
    expect(readFileSync(storagePath, "utf8")).not.toContain("egress");

    // An environment-derived egress aggregate exists on the RUNTIME config only.
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat-model",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        egress: { httpsProxy: "http://env-proxy.internal.example:8443" },
      }),
      true,
    );

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    expect(currentGatewayConfig(deps)?.egress?.httpsProxy).toBe(
      "http://env-proxy.internal.example:8443/",
    );
    expect(readFileSync(storagePath, "utf8")).not.toContain("env-proxy.internal.example");
    deps.store.close();
  });

  it("preserves reranker, egress, and a same-endpoint embedding's own credential through rebuilds", async () => {
    // Review findings on #3031 (P1): the rebuild copied only grounding and figma from the
    // current configuration — a configured reranker vanished and the persisted config lost its
    // egress topology after restart. And an embedding sharing the gateway URL but carrying its
    // OWN credential was rebuilt with the gateway-wide token. Dedicated identity now compares
    // the full stored connection, and every untouched top-level block survives.
    const uiDir = await tempDir("keiko-gw-ui-blocks-");
    const evidenceDir = await tempDir("keiko-gw-ev-blocks-");
    const probedModelIds: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probedModelIds.push(...modelIds);
        return Promise.resolve(modelIds.filter((modelId) => modelId !== "own-key-embedding"));
      },
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "own-key-embedding",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "embedding-only-token",
            capability: { id: "own-key-embedding", kind: "embedding" },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        reranker: {
          modelId: "rerank-1",
          baseUrl: "https://rerank.example.com",
          apiKey: "rerank-token",
          timeoutMs: 10_000,
        },
        egress: { httpProxy: "http://proxy.example.com:3128" },
      }),
      true,
    );

    // The rebuild trigger: a credential rotation (an image clear is now an in-place patch).
    const cleared = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(cleared.status).toBe(200);
    const config = currentGatewayConfig(deps);
    expect(config?.reranker?.modelId).toBe("rerank-1");
    expect(config?.reranker?.apiKey).toBe("rerank-token");
    // The parser normalizes the proxy URL (trailing slash) — pin the normalized value exactly.
    expect(config?.egress?.httpProxy).toBe("http://proxy.example.com:3128/");
    const embedding = config?.providers.find(
      (provider) => provider.modelId === "own-key-embedding",
    );
    expect(embedding?.apiKey).toBe("embedding-only-token");
    expect(probedModelIds).not.toContain("own-key-embedding");
    deps.store.close();
  });

  it("marks the models built on the verified connection and never one with its own key, whatever its catalog origin", async () => {
    // Review finding on PR #4464: the team export read `catalogOrigin` as proof that a model shares
    // the gateway credential. Catalog provenance says who listed the model, not whose key it holds,
    // so only the credential mark Setup writes from the durable connection may say that.
    const uiDir = await tempDir("keiko-gw-ui-credential-origin-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-credential-origin-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(modelIds.filter((modelId) => modelId !== "own-key-embedding")),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          { modelId: "example-chat", baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" },
          {
            modelId: "shared-embedding",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            catalogOrigin: "discovered",
            capability: { id: "shared-embedding", kind: "embedding" },
          },
          {
            modelId: "own-key-embedding",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "embedding-only-token",
            catalogOrigin: "discovered",
            capability: { id: "own-key-embedding", kind: "embedding" },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const saved = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
      providers: Record<string, unknown>[];
    };
    const byId = new Map(saved.providers.map((provider) => [provider.modelId, provider]));
    expect(byId.get("shared-embedding")).toMatchObject({ credentialOrigin: "gateway-connection" });
    expect(byId.get("own-key-embedding")).not.toHaveProperty("credentialOrigin");
    expect(byId.get("example-chat")).not.toHaveProperty("credentialOrigin");
    deps.store.close();
  });

  it("keeps stored voice deployments out of the chat probe during inherited rebuilds", async () => {
    // Review finding on #3031: inherited deploymentNames carried stored voice ids into the chat
    // probe — a succeeding probe persisted a DUPLICATE provider for the voice model id, a
    // failing one misreported a restored voice model as skipped.
    const uiDir = await tempDir("keiko-gw-ui-voice-probe-");
    const evidenceDir = await tempDir("keiko-gw-ev-voice-probe-");
    const probedModelIds: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probedModelIds.push(...modelIds);
        return Promise.resolve(modelIds);
      },
    });
    seedSeparatedVoiceGateway(deps);

    // The rebuild trigger: a credential rotation (an image clear is now an in-place patch).
    const cleared = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(cleared.status).toBe(200);
    const config = currentGatewayConfig(deps);
    const voiceIds = ["stt-low", "tts-low", "realtime-low"];
    for (const voiceId of voiceIds) {
      expect(probedModelIds).not.toContain(voiceId);
      expect(config?.providers.filter((provider) => provider.modelId === voiceId)).toHaveLength(1);
    }
    deps.store.close();
  });

  it("preserves a dedicated-endpoint embedding provider through preserve-mode rebuilds", async () => {
    // Review finding on #3031 (P1): the rebuild wrote every embedding onto the setup-wide
    // connection, silently migrating an embedding that lives on its OWN endpoint (with its own
    // credential) onto the chat gateway during an unrelated update. Same silent-loss class as
    // stored OCR — dedicated embeddings are now restored verbatim instead of rebuilt.
    const uiDir = await tempDir("keiko-gw-ui-embed-dedicated-");
    const evidenceDir = await tempDir("keiko-gw-ev-embed-dedicated-");
    const probedModelIds: string[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        probedModelIds.push(...modelIds);
        return Promise.resolve(modelIds.filter((modelId) => modelId !== "vector-dedicated"));
      },
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
          {
            modelId: "vector-dedicated",
            baseUrl: "https://embed.example.com",
            apiKey: "embed-token",
            capability: { id: "vector-dedicated", kind: "embedding" },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const cleared = await handleGatewaySetup(
      ctx({ preserveExisting: true, imageInputModelIds: [] }),
      deps,
    );
    expect(cleared.status).toBe(200);
    const config = currentGatewayConfig(deps);
    const embedding = config?.providers.find((provider) => provider.modelId === "vector-dedicated");
    expect(embedding?.baseUrl).toBe("https://embed.example.com");
    expect(embedding?.apiKey).toBe("embed-token");
    expect(config?.capabilities?.find((item) => item.id === "vector-dedicated")?.kind).toBe(
      "embedding",
    );
    expect(probedModelIds).not.toContain("vector-dedicated");
    deps.store.close();
  });

  it("does not store image-input capability claims for models that fail setup testing", async () => {
    const uiDir = await tempDir("keiko-gw-ui-image-input-fail-");
    const evidenceDir = await tempDir("keiko-gw-ev-image-input-fail-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["text-chat", "vision-chat"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.resolve(["text-chat"]),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com",
        apiKey: "example-secret-token",
        imageInputModelIds: ["vision-chat"],
      }),
      deps,
    );

    expect(result.status).toBe(502);
    expect(deps.gatewayConfig?.present()).toBe(false);
    expect(existsSync(deps.gatewayConfig?.storagePath ?? "")).toBe(false);
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    deps.store.close();
  });

  it("passes env egress to discovery and smoke tests without persisting topology", async () => {
    const uiDir = await tempDir("keiko-gw-ui-egress-");
    const evidenceDir = await tempDir("keiko-gw-ev-egress-");
    let discoveryEgress: unknown;
    let testerEgress: unknown;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {
        KEIKO_HTTPS_PROXY: "http://proxy.internal.example:8443",
        KEIKO_NO_PROXY: "localhost,.corp.example",
        KEIKO_CA_BUNDLE_PATH: "/etc/keiko/internal-ca.pem",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: (_baseUrl, _apiKey, _apiKeyHeaderName, egress) => {
        discoveryEgress = egress;
        return Promise.resolve(["example-chat-model"]);
      },
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (config, modelIds) => {
        testerEgress = config.egress;
        return Promise.resolve(modelIds);
      },
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(discoveryEgress).toEqual({
      httpsProxy: "http://proxy.internal.example:8443/",
      noProxy: ["localhost", ".corp.example"],
      caBundlePath: "/etc/keiko/internal-ca.pem",
    });
    expect(testerEgress).toEqual(discoveryEgress);
    expect(currentGatewayConfig(deps)?.egress).toEqual(discoveryEgress);
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    expect(saved).not.toContain("proxy.internal.example");
    expect(saved).not.toContain("internal-ca.pem");
    expect(saved).not.toContain("egress");
    deps.store.close();
  });

  it("passes config-file-only egress to discovery and smoke tests without configured providers", async () => {
    const uiDir = await tempDir("keiko-gw-ui-file-egress-");
    const evidenceDir = await tempDir("keiko-gw-ev-file-egress-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        egress: {
          httpsProxy: "http://proxy.config.internal.example:8443",
          noProxy: "localhost,.corp.example",
          caBundlePath: "/etc/keiko/config-ca.pem",
        },
      }),
      "utf8",
    );
    let discoveryEgress: unknown;
    let testerEgress: unknown;
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: (_baseUrl, _apiKey, _apiKeyHeaderName, egress) => {
        discoveryEgress = egress;
        return Promise.resolve(["example-chat-model"]);
      },
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (config, modelIds) => {
        testerEgress = config.egress;
        return Promise.resolve(modelIds);
      },
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    const expectedEgress = {
      httpsProxy: "http://proxy.config.internal.example:8443/",
      noProxy: ["localhost", ".corp.example"],
      caBundlePath: "/etc/keiko/config-ca.pem",
    };
    expect(result.status).toBe(200);
    expect(deps.config).toBeUndefined();
    expect(discoveryEgress).toEqual(expectedEgress);
    expect(testerEgress).toEqual(expectedEgress);
    expect(currentGatewayConfig(deps)?.egress).toEqual(expectedEgress);
    const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    expect(JSON.parse(saved)).toMatchObject({
      egress: {
        httpsProxy: "http://proxy.config.internal.example:8443",
        noProxy: "localhost,.corp.example",
        caBundlePath: "/etc/keiko/config-ca.pem",
      },
    });
    expect((JSON.parse(saved) as { readonly egress: unknown }).egress).toEqual({
      httpsProxy: "http://proxy.config.internal.example:8443",
      noProxy: "localhost,.corp.example",
      caBundlePath: "/etc/keiko/config-ca.pem",
    });
    deps.store.close();
  });

  it("reports invalid stored egress before a fresh setup omits it", async () => {
    const uiDir = await tempDir("keiko-gw-ui-invalid-egress-");
    const evidenceDir = await tempDir("keiko-gw-ev-invalid-egress-");
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(configPath, JSON.stringify({ egress: { httpsProxy: "not-a-url" } }), "utf8");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx(
        { baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" },
        "a9e15a53-54a0-43f4-a021-b7f596e4eedc",
      ),
      deps,
    );

    expect(result.status).toBe(200);
    expect(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")).not.toContain("egress");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        correlationId: "a9e15a53-54a0-43f4-a021-b7f596e4eedc",
        source: "gateway-setup.egress",
        errorClass: "ConfigInvalidError",
        message:
          "Stored gateway egress configuration was invalid; setup omitted it from the rewritten file.",
      }),
    );
    deps.store.close();
  });

  it("rejects a symlinked final gateway config target", async () => {
    const uiDir = await tempDir("keiko-gw-ui-link-target-");
    const evidenceDir = await tempDir("keiko-gw-ev-link-target-");
    const storagePath = join(uiDir, "keiko.config.json");
    const realTarget = join(uiDir, "keiko.config.real.json");
    writeFileSync(realTarget, "seed\n", "utf8");
    symlinkSync(realTarget, storagePath);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(502);
    expect(deps.gatewayConfig?.present()).toBe(false);
    expect(lstatSync(storagePath).isSymbolicLink()).toBe(true);
    expect(readFileSync(realTarget, "utf8")).toBe("seed\n");
    deps.store.close();
  });

  it("rejects a symlinked ancestor of the gateway config path", async () => {
    const workspaceDir = await tempDir("keiko-gw-ui-link-ancestor-");
    const realDir = await tempDir("keiko-gw-real-ancestor-");
    const evidenceDir = await tempDir("keiko-gw-ev-link-ancestor-");
    const linkedDir = join(workspaceDir, "linked");
    symlinkSync(realDir, linkedDir, "dir");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(workspaceDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });
    (deps.gatewayConfig as { storagePath: string }).storagePath = join(
      linkedDir,
      "keiko.config.json",
    );
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(502);
    expect(deps.gatewayConfig?.present()).toBe(false);
    expect(existsSync(join(realDir, "keiko.config.json"))).toBe(false);
    deps.store.close();
  });

  it("tries a /v1 base URL fallback when the entered URL fails", async () => {
    const uiDir = await tempDir("keiko-gw-ui-v1-");
    const evidenceDir = await tempDir("keiko-gw-ev-v1-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (config, modelIds) => {
        const baseUrl = config.providers[0]?.baseUrl ?? "";
        if (!baseUrl.endsWith("/v1")) {
          return Promise.reject(new Error("not found"));
        }
        return Promise.resolve([modelIds[0] ?? "example-chat-model"]);
      },
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)?.providers[0]?.baseUrl).toBe(
      "https://llm-gateway.example.com/v1",
    );
    deps.store.close();
  });

  it("rebases a shared voice deployment onto the verified /v1 gateway candidate", async () => {
    const uiDir = await tempDir("keiko-gw-ui-v1-shared-voice-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-v1-shared-voice-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (config, modelIds) =>
        config.providers
          .find((provider) => provider.modelId === "example-chat-model")
          ?.baseUrl.endsWith("/v1")
          ? Promise.resolve([...modelIds])
          : Promise.reject(new Error("not found")),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com",
          apiKey: "example-secret-token",
          voiceRealtimeModelId: "realtime-model",
          voiceRealtimeTranscriptionModelId: "realtime-transcription-model",
        }),
        deps,
      );
      expect(result.status).toBe(200);
      const config = requiredGatewayConfig(deps);
      expect(requiredProvider(config, "example-chat-model").baseUrl).toBe(
        "https://llm-gateway.example.com/v1",
      );
      expect(requiredProvider(config, "realtime-model").baseUrl).toBe(
        "https://llm-gateway.example.com/v1",
      );
    } finally {
      deps.store.close();
    }
  });

  it("does not store credentials when the smoke test fails", async () => {
    const uiDir = await tempDir("keiko-gw-ui-fail-");
    const evidenceDir = await tempDir("keiko-gw-ev-fail-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("provider rejected credentials")),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );
    expect(result.status).toBe(502);
    expect(deps.gatewayConfig?.present()).toBe(false);
    expect(existsSync(deps.gatewayConfig?.storagePath ?? "")).toBe(false);
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(JSON.stringify(result.body)).not.toContain("https://llm-gateway.example.com");
    deps.store.close();
  });

  it("never reflects provider response bodies from a failed setup probe", async () => {
    const uiDir = await tempDir("keiko-gw-ui-body-free-failure-");
    const evidenceDir = await tempDir("keiko-gw-ev-body-free-failure-");
    const providerBody = "customer prompt and upstream response body must stay private";
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () =>
        Promise.reject(new Error(`upstream returned 500 with body: ${providerBody}`)),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    const result = await handleGatewaySetup(
      ctx(
        { baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" },
        "corr-body-free-setup",
      ),
      deps,
    );

    expect(result.status).toBe(502);
    expect(result.body).toMatchObject({
      error: { correlationId: "corr-body-free-setup" },
    });
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          correlationId: "corr-body-free-setup",
          operation: "POST /api/gateway/setup",
          source: "gateway.setup.provider-verify",
          message: "Provider verification failed without exposing upstream response details.",
        }),
      ]),
    );
    expect(JSON.stringify(result.body)).not.toContain(providerBody);
    expect(JSON.stringify(result.body)).not.toContain("upstream returned 500 with body");
    expect(JSON.stringify(diagnostics)).not.toContain(providerBody);
    expect(JSON.stringify(diagnostics)).not.toContain("upstream returned 500 with body");
    deps.store.close();
  });

  it("emits an operator diagnostic when model discovery truncates (KEIKO-0325)", async () => {
    // The parser raising `truncated` is only half the fix: before this consumer existed the
    // flag had no reader, so setup still proceeded silently with the first 100 models. The
    // diagnostic is the operator-visible signal, and must stay body-free (a count and a code,
    // never a model id or an endpoint).
    const uiDir = await tempDir("keiko-gw-ui-discovery-truncated-");
    const evidenceDir = await tempDir("keiko-gw-ev-discovery-truncated-");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const oversized = Array.from({ length: MAX_DISCOVERED_MODELS + 5 }, (_unused, index) => ({
      id: `discovered-model-${String(index)}`,
    }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      // KEIKO-0325 test-infra (#2907 follow-up): declaring the submitted apiKey as the env
      // default makes every one of the MAX_DISCOVERED_MODELS+5 discovered providers take the
      // env-credential branch in credentialVault.ts's planPlaintextProviderCredential, so none of
      // them is queued for sealing. Without this, persistVaultEntries seals each one individually
      // — createLocalSecretVault's set() does a full read-modify-write-with-double-fsync of the
      // ENTIRE vault file per call — and ~100 sequential whole-file rewrites measured ~28-29s of
      // real synchronous disk I/O even outside coverage instrumentation (see the sibling
      // discovery-truncation test below for the same fixture and rationale), pushing this test
      // past the suite's 15s testTimeout. This test's subject is the truncation diagnostic, not
      // vault sealing, so steering the fixture around that unrelated, expensive path is scoped to
      // the test and changes no assertion below.
      env: { ...VAULT_ENV, KEIKO_DEFAULT_API_KEY: "example-secret-token" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(parseModelDiscovery({ data: oversized })),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([...modelIds]),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operation: "POST /api/gateway/setup",
          source: "gateway-setup.discovery",
          code: "GATEWAY_DISCOVERY_TRUNCATED",
          // Dedicated field, not `occurrenceCount` — that one counts how often a rate-limited
          // diagnostic fired, so an aggregator summing it must not pick up a model count.
          retainedModelCount: MAX_DISCOVERED_MODELS,
        }),
      ]),
    );
    // occurrenceCount keeps its own meaning (rate-limited firing count) and must stay unset here.
    const truncation = diagnostics.find((record) => record.code === "GATEWAY_DISCOVERY_TRUNCATED");
    expect(truncation?.occurrenceCount).toBeUndefined();
    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("discovered-model-");
    expect(serialized).not.toContain("llm-gateway.example.com");
    expect(serialized).not.toContain("example-secret-token");
    deps.store.close();
  });

  // ADR-0173 D5 g12: the discovery-truncation diagnostic must join the SAME trace as the rest of
  // this setup attempt (e.g. the gateway.chat probe lines), not mint a disconnected id of its own
  // — otherwise an operator cannot tell which setup attempt a truncation diagnostic belongs to.
  it("threads the request's correlation id onto the discovery-truncation diagnostic (g12)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-discovery-truncated-corr-");
    const evidenceDir = await tempDir("keiko-gw-ev-discovery-truncated-corr-");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const oversized = Array.from({ length: MAX_DISCOVERED_MODELS + 5 }, (_unused, index) => ({
      id: `discovered-model-${String(index)}`,
    }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      // See the sibling "emits an operator diagnostic when model discovery truncates" test above
      // for why KEIKO_DEFAULT_API_KEY is set here: it keeps ~100 discovered providers off the
      // per-model vault-sealing path (real ~28-29s of sequential whole-file-rewrite disk I/O in
      // credentialVault.ts, unrelated to what this test asserts) so the test stays within budget.
      env: { ...VAULT_ENV, KEIKO_DEFAULT_API_KEY: "example-secret-token" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(parseModelDiscovery({ data: oversized })),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([...modelIds]),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    await handleGatewaySetup(
      ctx(
        { baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" },
        "corr-discovery-truncation-g12",
      ),
      deps,
    );

    const truncation = diagnostics.find((record) => record.code === "GATEWAY_DISCOVERY_TRUNCATED");
    expect(truncation?.correlationId).toBe("corr-discovery-truncation-g12");
    deps.store.close();
  });

  it("does not emit the truncation diagnostic when discovery fits the cap (KEIKO-0325)", async () => {
    const uiDir = await tempDir("keiko-gw-ui-discovery-fits-");
    const evidenceDir = await tempDir("keiko-gw-ev-discovery-fits-");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const withinCap = Array.from({ length: 3 }, (_unused, index) => ({
      id: `discovered-model-${String(index)}`,
    }));
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(parseModelDiscovery({ data: withinCap })),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([...modelIds]),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });

    await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );

    expect(
      diagnostics.filter((record) => record.code === "GATEWAY_DISCOVERY_TRUNCATED"),
    ).toHaveLength(0);
    deps.store.close();
  });

  it("explains local provider reachability failures without exposing credentials", async () => {
    const uiDir = await tempDir("keiko-gw-ui-network-failure-");
    const evidenceDir = await tempDir("keiko-gw-ev-network-failure-");
    const networkError = Object.assign(new AggregateError([]), { code: "EACCES" });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.reject(networkError),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(502);
    expect(JSON.stringify(result.body)).toContain("local setup service could not reach");
    expect(JSON.stringify(result.body)).toContain("internet access");
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(JSON.stringify(result.body)).not.toContain("https://llm-gateway.example.com");
    deps.store.close();
  });

  it("classifies nested provider status failures without reflecting upstream details", async () => {
    const uiDir = await tempDir("keiko-gw-ui-classified-failure-");
    const evidenceDir = await tempDir("keiko-gw-ev-classified-failure-");
    const upstreamDetails = "private upstream details";
    const discoveryError = Object.assign(new AggregateError([]), {
      errors: [Object.assign(new Error(`upstream said: ${upstreamDetails}`), { httpStatus: 429 })],
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.reject(discoveryError),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(502);
    expect(JSON.stringify(result.body)).toContain("provider rate-limited setup verification");
    expect(JSON.stringify(result.body)).not.toContain(upstreamDetails);
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    deps.store.close();
  });

  it("classifies provider auth and model smoke-test failures", async () => {
    const uiDir = await tempDir("keiko-gw-ui-auth-model-failure-");
    const evidenceDir = await tempDir("keiko-gw-ev-auth-model-failure-");
    let attempt = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => {
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(Object.assign(new Error("provider body hidden"), { status: 401 }));
        }
        return Promise.reject(Object.assign(new Error("provider body hidden"), { status: 404 }));
      },
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(502);
    expect(JSON.stringify(result.body)).toContain("provider rejected the credential");
    expect(JSON.stringify(result.body)).toContain(
      "no discovered model accepted the chat smoke test",
    );
    expect(JSON.stringify(result.body)).not.toContain("provider body hidden");
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    deps.store.close();
  });

  it("classifies a plain 401 discovery response as a credential failure", async () => {
    // LiteLLM production audit: a wrong or model-restricted proxy key surfaced as the generic
    // body-free 502 because fetchDiscoveryJson threw a plain Error with the status only inside
    // the message string. The PRODUCTION function must attach the HTTP status for the
    // classifier — the mock deliberately returns unmodified 401 Responses.
    const uiDir = await tempDir("keiko-gw-ui-discovery-401-");
    const evidenceDir = await tempDir("keiko-gw-ev-discovery-401-");
    const originalFetch = globalThis.fetch;
    const fakeFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "private upstream key details" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(502);
      expect(JSON.stringify(result.body)).toContain("provider rejected the credential");
      expect(JSON.stringify(result.body)).not.toContain("private upstream key details");
      expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("classifies an all-probes-failed smoke test by its most severe probe failure", async () => {
    // LiteLLM production audit: a model-restricted key passes /models discovery but 401s every
    // chat probe — the aggregate "no model accepted" error reached the classifier as a plain
    // Error, so the operator saw the generic body-free 502 instead of the credential guidance.
    const uiDir = await tempDir("keiko-gw-ui-probes-401-");
    const evidenceDir = await tempDir("keiko-gw-ev-probes-401-");
    const originalFetch = globalThis.fetch;
    const fakeFetch: typeof fetch = (url) => {
      const href = fetchInputUrl(url);
      if (href.endsWith("/model/info")) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "not found" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (href.endsWith("/models")) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "restricted-chat" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: "key lacks model access" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(502);
      expect(JSON.stringify(result.body)).toContain("provider rejected the credential");
      expect(JSON.stringify(result.body)).not.toContain("key lacks model access");
      expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it.each([
    {
      name: "authentication",
      code: ERROR_CODES.AUTHENTICATION,
      expected: "provider rejected the credential",
    },
    {
      name: "rate limit",
      code: ERROR_CODES.RATE_LIMIT,
      expected: "provider rate-limited setup verification",
    },
    {
      name: "unknown model",
      code: ERROR_CODES.UNKNOWN_MODEL,
      expected: "no discovered model accepted the chat smoke test",
    },
    {
      name: "proxy egress",
      code: ERROR_CODES.PROXY_EGRESS_FAILED,
      expected: "local setup service could not reach",
    },
  ])("classifies nested provider $name codes without reflecting upstream details", async (item) => {
    const uiDir = await tempDir(`keiko-gw-ui-code-${item.name.replace(/\W/gu, "-")}-`);
    const evidenceDir = await tempDir(`keiko-gw-ev-code-${item.name.replace(/\W/gu, "-")}-`);
    const upstreamDetails = `private provider details for ${item.name}`;
    const discoveryError = Object.assign(new Error("outer provider setup failure"), {
      cause: Object.assign(new Error(`upstream said: ${upstreamDetails}`), {
        code: item.code,
      }),
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.reject(discoveryError),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
      deps,
    );

    expect(result.status).toBe(502);
    expect(JSON.stringify(result.body)).toContain(item.expected);
    expect(JSON.stringify(result.body)).not.toContain(upstreamDetails);
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(JSON.stringify(result.body)).not.toContain("https://llm-gateway.example.com");
    deps.store.close();
  });

  it("falls back for malformed provider errors without traversing hostile properties", async () => {
    const uiDir = await tempDir("keiko-gw-ui-generic-hostile-failure-");
    const evidenceDir = await tempDir("keiko-gw-ev-generic-hostile-failure-");
    const providerDetails = "private primitive provider details";
    const hostileError = new Error("hostile provider wrapper") as Error & Record<string, unknown>;
    Object.defineProperties(hostileError, {
      code: {
        get: () => {
          throw new Error("secret code getter");
        },
      },
      httpStatus: {
        get: () => {
          throw new Error("secret http status getter");
        },
      },
      status: {
        get: () => {
          throw new Error("secret status getter");
        },
      },
      cause: { get: () => hostileError },
      errors: { get: () => [null, "ignored nested value", hostileError] },
    });
    let attempt = 0;
    const genericError = new Error(providerDetails);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => {
        attempt += 1;
        return Promise.reject(attempt === 1 ? genericError : hostileError);
      },
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
      deps,
    );

    const body = JSON.stringify(result.body);
    expect(result.status).toBe(502);
    expect(body).toContain(
      "Provider verification failed without exposing upstream response details",
    );
    expect(body).not.toContain(providerDetails);
    expect(body).not.toContain("secret code getter");
    expect(body).not.toContain("secret http status getter");
    expect(body).not.toContain("secret status getter");
    expect(body).not.toContain("example-secret-token");
    expect(body).not.toContain("https://llm-gateway.example.com");
    deps.store.close();
  });

  it("rejects malformed gateway endpoint URLs before discovery", async () => {
    const uiDir = await tempDir("keiko-gw-ui-bad-url-");
    const evidenceDir = await tempDir("keiko-gw-ev-bad-url-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.reject(new Error("discovery should not run")),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1?api-version=latest",
        apiKey: "example-secret-token",
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("query string or fragment");
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("requires deployment names for Azure AI Foundry endpoints", async () => {
    const uiDir = await tempDir("keiko-gw-ui-azure-required-");
    const evidenceDir = await tempDir("keiko-gw-ev-azure-required-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.reject(new Error("discovery should not run")),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://workspace.example.services.ai.azure.com/openai/v1",
        apiKey: "example-secret-token",
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("GATEWAY_DEPLOYMENTS_REQUIRED");
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("preserves Azure embedding deployments for Knowledge Connector", async () => {
    const uiDir = await tempDir("keiko-gw-ui-azure-deployments-");
    const evidenceDir = await tempDir("keiko-gw-ev-azure-deployments-");
    const originalFetch = globalThis.fetch;
    const seenModels: string[] = [];
    const fakeFetch: typeof fetch = (url, init) => {
      // Setup probes the declared embedding models with a real request (LiteLLM field incident).
      // A gateway that rejects chat for an embedding model still answers /embeddings.
      const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      expect(fetchInputUrl(url)).not.toContain("/models");
      if (init?.body !== undefined && typeof init.body !== "string") {
        throw new Error("expected JSON string request body");
      }
      const body = JSON.parse(init?.body ?? "{}") as { model?: string };
      if (body.model !== undefined) {
        seenModels.push(body.model);
      }
      if (body.model === "text-embedding-3-large") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "not a chat deployment" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://workspace.example.services.ai.azure.com/openai/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["phi-4", "text-embedding-3-large", "gpt-oss-120b"],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(seenModels).toEqual([
        "phi-4",
        "gpt-oss-120b",
        "phi-4",
        "gpt-oss-120b",
        "phi-4",
        "gpt-oss-120b",
        // The tool-calling check offers the tool first and, for a model that called none, asks once
        // more with the forced call (#4351): the plain answers here make it a fourth request each.
        "phi-4",
        "gpt-oss-120b",
      ]);
      expect((result.body as { testedModelIds?: readonly string[] }).testedModelIds).toEqual([
        "phi-4",
        "gpt-oss-120b",
      ]);
      const config = currentGatewayConfig(deps);
      expect(config?.providers.map((provider) => provider.modelId)).toEqual([
        "phi-4",
        "gpt-oss-120b",
        "text-embedding-3-large",
      ]);
      expect(selectEmbeddingModelId(config)).toBe("text-embedding-3-large");
      const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
      expect(saved).toContain("text-embedding-3-large");
      expect(saved).toContain('"kind": "embedding"');
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("normalizes Foundry project URLs and stores only Keiko-compatible chat deployments", async () => {
    const uiDir = await tempDir("keiko-gw-ui-azure-project-url-");
    const evidenceDir = await tempDir("keiko-gw-ev-azure-project-url-");
    const originalFetch = globalThis.fetch;
    const seen: {
      readonly url: string;
      readonly model: string | undefined;
      readonly firstRole: string | undefined;
    }[] = [];
    const fakeFetch: typeof fetch = (url, init) => {
      // Setup probes the declared embedding models with a real request (LiteLLM field incident).
      // A gateway that rejects chat for an embedding model still answers /embeddings.
      const embeddingProbeResponse = fakeAzureNonChatResponse(url, init);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      const href = fetchInputUrl(url);
      expect(href).not.toContain("api/projects/proj-oscharko-dev");
      if (init?.body !== undefined && typeof init.body !== "string") {
        throw new Error("expected JSON string request body");
      }
      const body = JSON.parse(init?.body ?? "{}") as {
        readonly model?: string;
        readonly messages?: readonly { readonly role?: string }[];
      };
      seen.push({ url: href, model: body.model, firstRole: body.messages?.[0]?.role });
      const rejection = nonConversationRejection(body.model);
      if (rejection !== undefined) return rejection;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 32, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://workspace.example.services.ai.azure.com/api/projects/proj-oscharko-dev",
          apiKey: "example-secret-token",
          deploymentNames: ["Mistral-Large-3", "gpt-5.4", "text-embedding-3-large"],
          imageInputModelIds: ["gpt-5.4"],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(seen.map((call) => call.model)).toEqual([
        "Mistral-Large-3",
        "gpt-5.4",
        // A generic incompatible-model 400 is terminal; only an explicit optional-field
        // rejection may trigger the compatibility retry.
        "gpt-5.4",
        "gpt-5.4",
        // A model that called no tool in the offered request is asked once more, forced (#4351).
        "gpt-5.4",
      ]);
      expect(seen.every((call) => call.firstRole === "system")).toBe(true);
      expect((result.body as { testedModelIds?: readonly string[] }).testedModelIds).toEqual([
        "gpt-5.4",
      ]);
      expect((result.body as { skippedModelIds?: readonly string[] }).skippedModelIds).toEqual([
        "Mistral-Large-3",
      ]);
      const config = currentGatewayConfig(deps);
      expect(config?.providers.map((provider) => provider.modelId)).toEqual([
        "gpt-5.4",
        "text-embedding-3-large",
      ]);
      expect(config?.providers.every((provider) => provider.baseUrl.endsWith("/openai/v1"))).toBe(
        true,
      );
      const gptCapability = config?.capabilities?.find((capability) => capability.id === "gpt-5.4");
      expect(gptCapability?.kind).toBe("chat");
      expect(gptCapability?.supportsImageInput).toBe(true);
      expect(selectEmbeddingModelId(config)).toBe("text-embedding-3-large");
      const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
      expect(saved).not.toContain("Mistral-Large-3");
      expect(saved).toContain("gpt-5.4");
      expect(saved).toContain("text-embedding-3-large");
      expect(saved).toContain('"kind": "embedding"');
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("stores Mistral chat deployments without claiming tool-calling support by default", async () => {
    const uiDir = await tempDir("keiko-gw-ui-mistral-capability-");
    const evidenceDir = await tempDir("keiko-gw-ev-mistral-capability-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://workspace.example.services.ai.azure.com/openai/v1",
        apiKey: "example-secret-token",
        deploymentNames: ["Mistral-Large-3"],
      }),
      deps,
    );

    expect(result.status).toBe(200);
    const config = currentGatewayConfig(deps);
    const capability = config?.capabilities?.find(
      (candidate) => candidate.id === "Mistral-Large-3",
    );
    expect(capability).toMatchObject({
      id: "Mistral-Large-3",
      kind: "chat",
      toolCalling: false,
      structuredOutput: false,
      streaming: true,
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.recordVerifiedCapability(
      "Mistral-Large-3",
      { toolCalling: true },
      "2026-08-02T08:00:00.000Z",
      gatewayConfig.generation(),
    );
    expect(
      (
        await handleApplyGatewayVerifiedCapabilities(
          {
            ...ctx({ fields: { toolCalling: true } }),
            params: { modelId: "Mistral-Large-3" },
          },
          deps,
        )
      ).status,
    ).toBe(200);
    expect(
      requiredCapability(requiredGatewayConfig(deps), "Mistral-Large-3").knownLimitations,
    ).not.toContain(
      "Tool calling is disabled by default for Mistral deployments until endpoint readiness verifies it",
    );

    const updated = await handleGatewaySetup(
      ctx({
        baseUrl: "https://workspace.example.services.ai.azure.com/openai/v1",
        apiKey: "example-secret-token",
        deploymentNames: ["Mistral-Large-3"],
      }),
      deps,
    );

    expect(updated.status).toBe(200);
    const preserved = requiredCapability(requiredGatewayConfig(deps), "Mistral-Large-3");
    expect(preserved.toolCalling).toBe(true);
    expect(preserved.knownLimitations).not.toContain(
      "Tool calling is disabled by default for Mistral deployments until endpoint readiness verifies it",
    );
    deps.store.close();
  });

  // #3905 AC2: a management declaration (`supports_function_calling: true`) is the gateway's claim,
  // not evidence that this deployment accepted Keiko's forced tool call. Only the live probe grants
  // `toolCalling`; the positive control proves the same declaration does reach the capability once
  // the probe verified it.
  it.each([
    { observation: "none", expected: false, verification: undefined },
    { observation: "unverified", expected: false, verification: "unverified" },
    { observation: "unsupported", expected: false, verification: "unsupported" },
    { observation: "verified", expected: true, verification: "verified" },
  ] as const)(
    "grants tool calling from the live probe, never from a declaration ($observation)",
    async ({ observation, expected, verification }) => {
      const uiDir = await tempDir("keiko-gw-ui-declared-tools-");
      const discovered = parseModelDiscovery({
        data: [
          {
            model_name: "declared-tools",
            model_info: { mode: "chat", supports_function_calling: true, max_input_tokens: 64_000 },
          },
        ],
      });
      expect(discovered.modelMetadata?.["declared-tools"]?.toolCalling).toBe(true);
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir: await tempDir("keiko-gw-ev-declared-tools-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(uiDir, "keiko-ui.db"),
        gatewayModelDiscovery: () => Promise.resolve(discovered),
        gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
        gatewaySetupTester: (_config, modelIds) =>
          Promise.resolve({
            testedModelIds: modelIds,
            responseFormatModelIds: [],
            toolCallingObservations:
              observation === "none"
                ? []
                : modelIds.map((modelId) => ({
                    modelId,
                    status: observation,
                    checkedAt: new Date().toISOString(),
                  })),
          }),
      });
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      const capability = requiredCapability(requiredGatewayConfig(deps), "declared-tools");
      expect(capability.toolCalling).toBe(expected);
      expect(capability.toolCallingVerification?.status).toBe(verification);
      deps.store.close();
    },
  );

  // #3905: Settings builds providers from the same discovery, so the observed deployment must reach
  // the stored provider there too, survive a save whose discovery states none, and follow a re-point.
  it("keeps the observed deployment identity on the provider across saves", async () => {
    const uiDir = await tempDir("keiko-gw-ui-deployment-identity-");
    const alias = (model: string | undefined): ReturnType<typeof parseModelDiscovery> =>
      parseModelDiscovery({
        data: [
          {
            model_name: "identity-chat",
            ...(model === undefined ? {} : { litellm_params: { model } }),
            model_info: { mode: "chat" },
          },
        ],
      });
    let discovery = alias("ollama/gemma-3");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-deployment-identity-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(discovery),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const identity = (): string | undefined =>
      requiredGatewayConfig(deps).providers.find((provider) => provider.modelId === "identity-chat")
        ?.deploymentIdentitySha256;
    const save = async (body: Record<string, unknown>): Promise<void> => {
      expect((await handleGatewaySetup(ctx(body), deps)).status).toBe(200);
    };

    await save({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" });
    const first = identity();
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(first).toBe(
      alias("ollama/gemma-3").modelMetadata?.["identity-chat"]?.deploymentIdentitySha256,
    );

    // A discovery that states no deployment is silence, not a change: the identity is kept.
    discovery = alias(undefined);
    await save({ preserveExisting: true, apiKey: "rotated-secret-token" });
    expect(identity()).toBe(first);

    discovery = alias("ollama/qwen-3");
    await save({ preserveExisting: true, apiKey: "rotated-secret-token" });
    expect(identity()).toMatch(/^[a-f0-9]{64}$/u);
    expect(identity()).not.toBe(first);
    deps.store.close();
  });

  // Walk of 1.5.3 against a gateway that reports the deployment behind each alias: after Gateway
  // Setup the Coding Workbench offered no model. The setup bound the tool-calling proof to the
  // probe's view of the provider, which lacks the deployment identity the same setup stored on the
  // provider, so the loader withdrew the proof the moment the saved configuration was read.
  it("binds the setup's tool-calling proof to the provider it stores, deployment included", async () => {
    const uiDir = await tempDir("keiko-gw-ui-proof-binding-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-proof-binding-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve(
          parseModelDiscovery({
            data: [
              {
                model_name: "identity-chat",
                litellm_params: { model: "ollama/gemma-3" },
                model_info: { mode: "chat" },
              },
            ],
          }),
        ),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve({
          testedModelIds: modelIds,
          responseFormatModelIds: [],
          toolCallingObservations: modelIds.map((modelId) => ({
            modelId,
            status: "verified" as const,
            checkedAt: new Date().toISOString(),
          })),
        }),
    });

    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    const result = await handleGatewaySetup(
      ctx(
        { baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" },
        "corr-proof-binding",
      ),
      deps,
    );
    resetServerLogger();

    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    const provider = config.providers.find((candidate) => candidate.modelId === "identity-chat");
    if (provider === undefined) throw new TypeError("Expected the stored provider.");
    // The premise: the stored provider carries the observed deployment, which joins the binding.
    expect(provider.deploymentIdentitySha256).toMatch(/^[a-f0-9]{64}$/u);
    const capability = requiredCapability(config, "identity-chat");
    expect(capability.toolCallingVerification).toMatchObject({
      status: "verified",
      configurationFingerprint: toolCallingConfigurationFingerprint(provider),
    });
    // The loader keeps the proof, so the model is usable for coding right after setup.
    expect(capability.toolCalling).toBe(true);
    expect(codingWorkbenchModelEligibility(capability)).toBe("eligible");
    // The setup records the verdict once, with the fingerprint of the proof it stored.
    expect(
      sink.events.filter((event) => event.op === "gateway.tool-calling.verification"),
    ).toMatchObject([
      {
        correlationId: "corr-proof-binding",
        extra: {
          verificationStatus: "verified",
          configurationFingerprint: toolCallingConfigurationFingerprint(provider),
        },
      },
    ]);
    deps.store.close();
  });

  it("lets the operator explicitly mark one discovered chat model as coding-safe", async () => {
    const uiDir = await tempDir("keiko-gw-ui-coding-safe-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-coding-safe-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve({
          testedModelIds: modelIds,
          responseFormatModelIds: [],
          toolCallingObservations: modelIds.map((modelId) => ({
            modelId,
            status: "verified" as const,
            checkedAt: new Date().toISOString(),
          })),
        }),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        deploymentNames: ["coding-chat"],
        workflowEligibleModelIds: ["coding-chat"],
      }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(resolveCodingSafeSidecarGatewayProfile(currentGatewayConfig(deps))).toMatchObject({
      status: "available",
    });
    expect(
      currentGatewayConfig(deps)?.capabilities?.find(
        (capability) => capability.id === "coding-chat",
      ),
    ).toMatchObject({ workflowEligible: true, preferredUseCases: ["Chat", "Coding"] });
    deps.store.close();
  });

  it("preserves coding-safe enrichment across a verified credential rotation", async () => {
    const uiDir = await tempDir("keiko-gw-ui-coding-rotation-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-coding-rotation-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "first-secret-token",
            deploymentNames: ["coding-chat"],
            workflowEligibleModelIds: ["coding-chat"],
          }),
          deps,
        )
      ).status,
    ).toBe(200);

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        apiKey: "rotated-secret-token",
        deploymentNames: ["coding-chat"],
      }),
      deps,
    );

    expect(rotated.status).toBe(200);
    expect(
      currentGatewayConfig(deps)?.capabilities?.find(
        (capability) => capability.id === "coding-chat",
      ),
    ).toMatchObject({ workflowEligible: true, preferredUseCases: ["Chat", "Coding"] });
    deps.store.close();
  });

  it("clears coding-safe enrichment when an explicit empty workflow list is submitted", async () => {
    const uiDir = await tempDir("keiko-gw-ui-coding-revoke-");
    let verificationCalls = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-coding-revoke-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        verificationCalls += 1;
        if (verificationCalls > 1) {
          return Promise.reject(new Error("gateway is temporarily unavailable"));
        }
        return Promise.resolve(modelIds);
      },
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "first-secret-token",
            deploymentNames: ["coding-chat"],
            workflowEligibleModelIds: ["coding-chat"],
          }),
          deps,
        )
      ).status,
    ).toBe(200);

    const revoked = await handleGatewaySetup(
      ctx({ preserveExisting: true, workflowEligibleModelIds: [] }),
      deps,
    );

    expect(revoked.status).toBe(200);
    expect(
      currentGatewayConfig(deps)?.capabilities?.find(
        (capability) => capability.id === "coding-chat",
      ),
    ).toMatchObject({
      workflowEligible: false,
      preferredUseCases: ["Chat", "Coding"],
    });
    expect(resolveCodingSafeSidecarGatewayProfile(currentGatewayConfig(deps))).toMatchObject({
      status: "unavailable",
    });
    expect(verificationCalls).toBe(1);
    deps.store.close();
  });

  it("updates a non-empty workflow list without rerunning provider verification", async () => {
    const uiDir = await tempDir("keiko-gw-ui-coding-update-");
    let verificationCalls = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-coding-update-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        verificationCalls += 1;
        if (verificationCalls > 1) {
          return Promise.reject(new Error("gateway is temporarily unavailable"));
        }
        return Promise.resolve(modelIds);
      },
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "first-secret-token",
            deploymentNames: ["coding-chat", "general-chat"],
            workflowEligibleModelIds: ["coding-chat"],
          }),
          deps,
        )
      ).status,
    ).toBe(200);

    const updated = await handleGatewaySetup(
      ctx({ preserveExisting: true, workflowEligibleModelIds: ["general-chat"] }),
      deps,
    );

    expect(updated.status).toBe(200);
    expect(verificationCalls).toBe(1);
    expect(
      currentGatewayConfig(deps)?.capabilities?.filter((capability) => capability.workflowEligible),
    ).toMatchObject([{ id: "general-chat" }]);
    deps.store.close();
  });

  it("rejects an unknown workflow-eligible model without changing the stored selection", async () => {
    const uiDir = await tempDir("keiko-gw-ui-coding-unknown-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-coding-unknown-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    expect(
      (
        await handleGatewaySetup(
          ctx({
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "first-secret-token",
            deploymentNames: ["coding-chat", "general-chat"],
            workflowEligibleModelIds: ["coding-chat"],
          }),
          deps,
        )
      ).status,
    ).toBe(200);

    const rejected = await handleGatewaySetup(
      ctx({ preserveExisting: true, workflowEligibleModelIds: ["coding-cht"] }),
      deps,
    );

    expect(rejected).toMatchObject({
      status: 400,
      body: { error: { code: "BAD_REQUEST" } },
    });
    expect(
      currentGatewayConfig(deps)?.capabilities?.filter((capability) => capability.workflowEligible),
    ).toMatchObject([{ id: "coding-chat" }]);
    deps.store.close();
  });

  it("preserves stored egress when only workflow eligibility changes", async () => {
    const uiDir = await tempDir("keiko-gw-ui-workflow-egress-");
    const configPath = join(uiDir, "keiko.config.json");
    const egress = {
      httpsProxy: "http://proxy.internal.example:8443",
      caBundlePath: "/etc/keiko/private-ca.pem",
      allowPrivateNetwork: false,
      denyLoopback: true,
    };
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: [
          {
            modelId: "coding-chat",
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "first-secret-token",
            capability: { ...createDefaultChatCapability("coding-chat"), workflowEligible: true },
          },
        ],
        egress,
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath,
      evidenceDir: await tempDir("keiko-gw-ev-workflow-egress-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const updated = await handleGatewaySetup(
      ctx({ preserveExisting: true, workflowEligibleModelIds: [] }),
      deps,
    );

    expect(updated.status).toBe(200);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ egress });
    expect(requiredGatewayConfig(deps).capabilities?.[0]?.workflowEligible).toBe(false);
    deps.store.close();
  });

  it("materializes implicit legacy capabilities when workflow eligibility is updated", async () => {
    const uiDir = await tempDir("keiko-gw-ui-coding-legacy-");
    let verificationCalls = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-coding-legacy-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        verificationCalls += 1;
        return Promise.resolve(modelIds);
      },
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected runtime gateway config");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "legacy-chat",
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "legacy-token",
          },
        ],
      }),
      true,
    );
    expect(requiredGatewayConfig(deps).capabilities).toBeUndefined();

    const updated = await handleGatewaySetup(
      ctx({ preserveExisting: true, workflowEligibleModelIds: ["legacy-chat"] }),
      deps,
    );

    expect(updated.status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "legacy-chat")).toMatchObject({
      workflowEligible: true,
    });
    expect(verificationCalls).toBe(0);
    deps.store.close();
  });

  it.each([false, true])(
    "uses LiteLLM model info while preserving explicit deployments=%s",
    async (explicit) => {
      const uiDir = await tempDir("keiko-gw-ui-litellm-");
      const evidenceDir = await tempDir("keiko-gw-ev-litellm-");
      const originalFetch = globalThis.fetch;
      const seenUrls: string[] = [];
      const seenModels: string[] = [];
      const seenAuthHeaders: { auth: string | null; custom: string | null }[] = [];
      const fakeFetch: typeof fetch = (url, init) => {
        // Setup probes the declared embedding models with a real request (LiteLLM field incident).
        // A gateway that rejects chat for an embedding model still answers /embeddings.
        const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
        if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
        const href = fetchInputUrl(url);
        seenUrls.push(href);
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push({
          auth: headers.get("authorization"),
          custom: headers.get("x-litellm-key"),
        });
        if (href.endsWith("/model/info")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: [
                  {
                    model_name: "litellm-chat-large",
                    model_info: {
                      mode: "chat",
                      max_input_tokens: 1_050_000,
                      max_output_tokens: 128_000,
                      supports_function_calling: false,
                    },
                  },
                  {
                    model_name: "litellm-vision-chat",
                    model_info: { mode: "chat", supports_vision: true },
                  },
                  { model_name: "litellm-embedding", model_info: { mode: "embedding" } },
                  { model_name: "litellm-image", model_info: { mode: "image_generation" } },
                  { model_name: "litellm-unknown-mode" },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        if (href.endsWith("/models"))
          return Promise.resolve(
            Response.json({
              data: [
                "litellm-chat-large",
                "litellm-vision-chat",
                "litellm-embedding",
                "litellm-image",
                "litellm-unknown-mode",
              ].map((id) => ({ id })),
            }),
          );
        expect(href).toContain("/chat/completions");
        const body = { model: requestModel(init) };
        if (body.model !== undefined) {
          seenModels.push(body.model);
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 3, completion_tokens: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      };
      globalThis.fetch = fakeFetch;
      const deps = buildUiHandlerDeps({
        configPath: undefined,
        evidenceDir,
        env: { ...MOCK_FETCH_EGRESS_ENV },
        uiDbPath: join(uiDir, "keiko-ui.db"),
      });
      try {
        const apiKey = ["example-secret-token"].join("");
        const result = await handleGatewaySetup(
          ctx({
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey,
            apiKeyHeaderName: "X-Litellm-Key",
            ...explicitLiteLlmDeploymentFields(explicit),
          }),
          deps,
        );
        expect(result.status).toBe(200);
        expect(seenUrls).toContain("https://llm-gateway.example.com/v1/model/info");
        expect(seenUrls).not.toContain("https://llm-gateway.example.com/model/info");
        expect(seenUrls.some((url) => url.endsWith("/models"))).toBe(!explicit);
        // #4351: explicitly named deployments are all verified; a discovered listing verifies only
        // the model that becomes the default (four requests: the tool-calling check asks a second,
        // forced time of a model that called no tool), the rest enters as listed.
        const verified = verifiedLiteLlmModels(explicit);
        expect(seenModels).toEqual([...verified, ...verified, ...verified, ...verified]);
        expect((result.body as { testedModelIds?: readonly string[] }).testedModelIds).toEqual(
          verified,
        );
        expect(
          seenAuthHeaders.every(
            (headers) => headers.auth === null && headers.custom === `Bearer ${apiKey}`,
          ),
        ).toBe(true);
        expect(
          currentGatewayConfig(deps)?.providers.map((provider) => provider.apiKeyHeaderName),
        ).toEqual(["x-litellm-key", "x-litellm-key", "x-litellm-key", "x-litellm-key"]);
        const config = currentGatewayConfig(deps);
        expect(config?.providers.map((provider) => provider.modelId)).toEqual([
          "litellm-chat-large",
          "litellm-vision-chat",
          "litellm-unknown-mode",
          "litellm-embedding",
        ]);
        expect(
          config?.capabilities?.find((capability) => capability.id === "litellm-vision-chat")
            ?.supportsImageInput,
        ).toBe(true);
        expect(
          config?.capabilities?.find((capability) => capability.id === "litellm-chat-large"),
        ).toMatchObject({
          contextWindow: 1_050_000,
          maxOutputTokens: 128_000,
          toolCalling: false,
        });
        expectLiteLlmCounter(config);
        expect(selectEmbeddingModelId(config)).toBe("litellm-embedding");
        const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
        expect(saved).toContain('"apiKeyHeaderName": "x-litellm-key"');
        expect(saved).toContain("litellm-embedding");
        expect(saved).toContain('"kind": "embedding"');
        expect(saved).not.toContain("litellm-image");
        expect(saved).toContain('"tokenCounter": "litellm"');
      } finally {
        globalThis.fetch = originalFetch;
        deps.store.close();
      }
    },
  );

  it("falls back to OpenAI-compatible model discovery when LiteLLM model info is unavailable", async () => {
    const uiDir = await tempDir("keiko-gw-ui-litellm-fallback-");
    const evidenceDir = await tempDir("keiko-gw-ev-litellm-fallback-");
    const originalFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    const seenAuthHeaders: { auth: string | null; custom: string | null }[] = [];
    const fakeFetch: typeof fetch = (url, init) => {
      // Setup probes the declared embedding models with a real request (LiteLLM field incident).
      // A gateway that rejects chat for an embedding model still answers /embeddings.
      const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      const href = fetchInputUrl(url);
      seenUrls.push(href);
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push({
        auth: headers.get("authorization"),
        custom: headers.get("x-litellm-key"),
      });
      if (href.endsWith("/model/info")) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "not found" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (href.endsWith("/models")) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "openai-compatible-chat" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const apiKey = ["example-secret-token"].join("");
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey,
          apiKeyHeaderName: "X-Litellm-Key",
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(seenUrls).toContain("https://llm-gateway.example.com/v1/model/info");
      expect(seenUrls).toContain("https://llm-gateway.example.com/v1/models");
      expect(
        seenAuthHeaders.every(
          (headers) => headers.auth === null && headers.custom === `Bearer ${apiKey}`,
        ),
      ).toBe(true);
      expect((result.body as { testedModelIds?: readonly string[] }).testedModelIds).toEqual([
        "openai-compatible-chat",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("uses LiteLLM model group metadata when detailed model info is restricted", async () => {
    const uiDir = await tempDir("keiko-gw-ui-litellm-group-");
    const evidenceDir = await tempDir("keiko-gw-ev-litellm-group-");
    const originalFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = (url): Promise<Response> => {
      const href = fetchInputUrl(url);
      seenUrls.push(href);
      if (href.endsWith("/model/info")) return Promise.resolve(new Response(null, { status: 403 }));
      if (href.endsWith("/models"))
        return Promise.resolve(
          Response.json({ data: [{ id: "customer-chat" }, { id: "customer-whisper" }] }),
        );
      if (href.endsWith("/model_group/info")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: [
                { model_group: "customer-chat", mode: "chat" },
                { model_group: "customer-whisper", mode: "audio_transcription" },
              ],
            }),
            { headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { headers: { "content-type": "application/json" } },
        ),
      );
    };
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(seenUrls).toContain("https://llm-gateway.example.com/v1/model_group/info");
      expect(seenUrls).toContain("https://llm-gateway.example.com/v1/models");
      const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
      expect(saved).toContain('"modelId": "customer-whisper"');
      const config = JSON.parse(saved) as {
        providers: { modelId: string; capability?: { kind?: string } }[];
      };
      expect(
        config.providers.find((provider) => provider.modelId === "customer-whisper"),
      ).toHaveProperty("capability.kind", "voice");
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });

  it("rejects unsafe setup model ids before storage or provider calls", async () => {
    const uiDir = await tempDir("keiko-gw-ui-invalid-ids-");
    const evidenceDir = await tempDir("keiko-gw-ev-invalid-ids-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        deploymentNames: ["valid-model", `bad-${"x".repeat(200)}`],
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("invalid model id");
    expect(JSON.stringify(result.body)).not.toContain("bad-");
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("rejects unsupported API key headers before discovery or storage", async () => {
    const uiDir = await tempDir("keiko-gw-ui-invalid-header-");
    const evidenceDir = await tempDir("keiko-gw-ev-invalid-header-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.reject(new Error("discovery should not run")),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        apiKeyHeaderName: "X-Forwarded-Host",
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("apiKeyHeaderName");
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("rejects non-loopback HTTP setup URLs before discovery or storage", async () => {
    const uiDir = await tempDir("keiko-gw-ui-http-url-");
    const evidenceDir = await tempDir("keiko-gw-ev-http-url-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.reject(new Error("discovery should not run")),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "http://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("must use https");
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("rejects link-local metadata gateway URLs before discovery or storage", async () => {
    const uiDir = await tempDir("keiko-gw-ui-metadata-url-");
    const evidenceDir = await tempDir("keiko-gw-ev-metadata-url-");
    let discoveryCalls = 0;
    let testerCalls = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => {
        discoveryCalls += 1;
        return Promise.resolve(["example-chat-model"]);
      },
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        testerCalls += 1;
        return Promise.resolve(modelIds);
      },
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://169.254.169.254/v1",
        apiKey: "example-secret-token",
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("link-local metadata");
    expect(JSON.stringify(result.body)).not.toContain("example-secret-token");
    expect(discoveryCalls).toBe(0);
    expect(testerCalls).toBe(0);
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("allows link-local gateway URLs only with the explicit metadata override", async () => {
    const uiDir = await tempDir("keiko-gw-ui-metadata-override-");
    const evidenceDir = await tempDir("keiko-gw-ev-metadata-override-");
    let discoveryCalls = 0;
    let testerCalls = 0;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: {
        ...MOCK_FETCH_EGRESS_ENV,
        KEIKO_ALLOW_LINK_LOCAL_GATEWAY: "1",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => {
        discoveryCalls += 1;
        return Promise.resolve(["example-chat-model"]);
      },
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => {
        testerCalls += 1;
        return Promise.resolve(modelIds);
      },
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://169.254.169.254/v1",
        apiKey: "example-secret-token",
      }),
      deps,
    );
    expect(result.status).toBe(200);
    expect(discoveryCalls).toBe(1);
    expect(testerCalls).toBe(1);
    expect(currentGatewayConfig(deps)?.providers[0]?.baseUrl).toBe("https://169.254.169.254/v1");
    deps.store.close();
  });

  it("rejects excessive deployment-name lists before provider calls", async () => {
    const uiDir = await tempDir("keiko-gw-ui-too-many-");
    const evidenceDir = await tempDir("keiko-gw-ev-too-many-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () => Promise.reject(new Error("tester should not run")),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "example-secret-token",
        deploymentNames: Array.from({ length: 101 }, (_unused, index) => `model-${String(index)}`),
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain("model setup limit");
    expect(deps.gatewayConfig?.present()).toBe(false);
    deps.store.close();
  });

  it("production setup discovers models and stores chat plus embedding-capable models", async () => {
    const uiDir = await tempDir("keiko-gw-ui-all-");
    const evidenceDir = await tempDir("keiko-gw-ev-all-");
    const originalFetch = globalThis.fetch;
    const seenModels: string[] = [];
    const fakeFetch: typeof fetch = (url, init) => {
      // Setup probes the declared embedding models with a real request (LiteLLM field incident).
      // A gateway that rejects chat for an embedding model still answers /embeddings.
      const embeddingProbeResponse = fakeEmbeddingProbeResponse(url);
      if (embeddingProbeResponse !== undefined) return embeddingProbeResponse;
      if (fetchInputUrl(url).endsWith("/models")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: [
                {
                  id: "example-image-model",
                  capabilities: { chat_completion: false },
                },
                { id: "example-chat-model-large" },
                { id: "example-chat-model-fast" },
                { id: "example-embedding-model" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      if (init?.body !== undefined && typeof init.body !== "string") {
        throw new Error("expected JSON string request body");
      }
      const body = JSON.parse(init?.body ?? "{}") as { model?: string };
      if (body.model !== undefined) {
        seenModels.push(body.model);
      }
      if (body.model === "example-embedding-model") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "not a chat model" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    globalThis.fetch = fakeFetch;
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://llm-gateway.example.com", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      // #4351: only the model that becomes the default is verified (four requests: the tool-calling
      // check asks a second, forced time of a model that called no tool); the second listed chat
      // model is configured as listed and unverified and receives none.
      expect(seenModels).toEqual([
        "example-chat-model-large",
        "example-chat-model-large",
        "example-chat-model-large",
        "example-chat-model-large",
      ]);
      expect((result.body as { testedModelIds?: readonly string[] }).testedModelIds).toEqual([
        "example-chat-model-large",
      ]);
      expect(currentGatewayConfig(deps)?.providers.map((provider) => provider.modelId)).toEqual([
        "example-chat-model-large",
        "example-chat-model-fast",
        "example-embedding-model",
      ]);
      expect(selectEmbeddingModelId(currentGatewayConfig(deps))).toBe("example-embedding-model");
      expect(deps.gatewayConfig?.present()).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      deps.store.close();
    }
  });
  it("persists an explicitly submitted generic endpoint style over the environment default", async () => {
    // Codex finding on #3042: the setup request had no generic endpointStyle field, so an
    // uploaded LiteLLM config declaring openai-compatible was rebuilt style-less and a server
    // running KEIKO_DEFAULT_ENDPOINT_STYLE=azure-openai-deployment resolved the env default —
    // wrong URL shape after a reported upload success.
    const uiDir = await tempDir("keiko-gw-ui-generic-style-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-generic-style-"),
      env: {
        ...VAULT_ENV,
        KEIKO_DEFAULT_ENDPOINT_STYLE: "azure-openai-deployment",
        KEIKO_DEFAULT_API_VERSION: "2025-04-01-preview",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "chat-token",
        endpointStyle: "openai-compatible",
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const provider = currentGatewayConfig(deps)?.providers.find(
      (item) => item.modelId === "example-chat-model",
    );
    expect(provider?.endpointStyle).toBe("openai-compatible");
    // The default api version is azure-only: an openai-compatible provider must not carry it,
    // which is the half of the override this test exists for (review finding on #3046).
    expect(provider?.apiVersion).toBeUndefined();
    deps.store.close();
  });
  it("persists a submitted Azure endpoint style with its api version on generic providers", async () => {
    const uiDir = await tempDir("keiko-gw-ui-generic-azure-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-generic-azure-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://resource.example.com",
        apiKey: "azure-token",
        deploymentNames: ["azure-chat"],
        endpointStyle: "azure-openai-deployment",
        apiVersion: "2025-04-01-preview",
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const provider = currentGatewayConfig(deps)?.providers.find(
      (item) => item.modelId === "azure-chat",
    );
    expect(provider?.endpointStyle).toBe("azure-openai-deployment");
    expect(provider?.apiVersion).toBe("2025-04-01-preview");
    deps.store.close();
  });
  it("moves a shared restored provider onto the new gateway protocol", async () => {
    // Review finding on #3046: the restored provider followed the shared connection's URL, token
    // and header but kept its own endpointStyle, so one connection ended up carrying two
    // protocols and the restored provider kept requesting the obsolete route.
    const uiDir = await tempDir("keiko-gw-ui-shared-protocol-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
          },
          {
            modelId: "scan-ocr",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: durableOcrCapability("scan-ocr"),
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-shared-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(modelIds.filter((modelId) => modelId !== "scan-ocr")),
    });

    const updated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        apiKey: "rotated-token",
        endpointStyle: "openai-compatible",
      }),
      deps,
    );
    expect(updated.status).toBe(200);
    const byId = new Map(
      (currentGatewayConfig(deps)?.providers ?? []).map((provider) => [provider.modelId, provider]),
    );
    expect(byId.get("example-chat")?.endpointStyle).toBe("openai-compatible");
    expect(byId.get("scan-ocr")?.endpointStyle).toBe("openai-compatible");
    expect(byId.get("scan-ocr")?.apiVersion).toBeUndefined();
    deps.store.close();
  });

  it("leaves a restored provider that spoke its own protocol alone", async () => {
    // Review finding on #3046: making a shared provider follow the gateway's protocol went one
    // step too far. A provider on the same URL, credential and header that deliberately used a
    // DIFFERENT valid protocol had its own overwritten by a rotation, even though the gateway's
    // request shape was never verified for it.
    const uiDir = await tempDir("keiko-gw-ui-own-protocol-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
          },
          {
            modelId: "scan-ocr",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "openai-compatible",
            capability: durableOcrCapability("scan-ocr"),
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-own-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(modelIds.filter((modelId) => modelId !== "scan-ocr")),
    });

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const ocr = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "scan-ocr",
    );
    // It follows the dead credential, because that is the connection it shared…
    expect(ocr?.apiKey).toBe("rotated-token");
    // …but keeps the protocol it chose.
    expect(ocr?.endpointStyle).toBe("openai-compatible");
    expect(ocr?.apiVersion).toBeUndefined();
    deps.store.close();
  });

  it("validates the connection with the protocol the setup will persist", async () => {
    // Found while pinning the env-completed tuple (review findings on #3046): the connection
    // probe parsed a provider with NO protocol, so on a server that sets only
    // KEIKO_DEFAULT_ENDPOINT_STYLE the environment turned every probe into an Azure provider
    // with no api version and the canonical pairing rejected EVERY setup request — including one
    // that explicitly submits a protocol of its own.
    const uiDir = await tempDir("keiko-gw-ui-probe-protocol-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-probe-protocol-"),
      env: { ...VAULT_ENV, KEIKO_DEFAULT_ENDPOINT_STYLE: "azure-openai-deployment" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["example-chat"],
        endpointStyle: "openai-compatible",
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const saved = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "example-chat",
    );
    expect(saved?.endpointStyle).toBe("openai-compatible");
    // …and the environment must not complete the tuple it was told not to use.
    expect(saved?.apiVersion).toBeUndefined();
    deps.store.close();
  });

  it("rotates a declared api version whose style comes from the environment", async () => {
    // Review finding on #3046, the inverse of the pin below: a file that declares apiVersion
    // while KEIKO_DEFAULT_ENDPOINT_STYLE supplies the Azure style is a valid completed tuple, and
    // clearing the env half left a version with no style — rejected on the next rotation.
    const uiDir = await tempDir("keiko-gw-ui-env-style-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            apiVersion: "2025-03-01-preview",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-env-style-"),
      env: { ...VAULT_ENV, KEIKO_DEFAULT_ENDPOINT_STYLE: "azure-openai-deployment" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://llm.example.com/v1",
        apiKey: "rotated-token",
        deploymentNames: ["example-chat"],
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const saved = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "example-chat",
    );
    expect(saved?.apiVersion).toBe("2025-03-01-preview");
    deps.store.close();
  });

  it("discards observations when an import switches away from an env-resolved Azure tuple", async () => {
    // Review finding on #3046: comparing the DURABLE view against the submitted one read a file
    // that declares nothing while KEIKO_DEFAULT_* resolves Azure as "unchanged" when the request
    // explicitly switched to openai-compatible — so observations made over the deployment path
    // survived onto a different request shape.
    const uiDir = await tempDir("keiko-gw-ui-env-switch-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: { kind: "chat", contextWindow: 8_192, supportsDocumentInput: true },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-env-switch-"),
      env: {
        ...VAULT_ENV,
        KEIKO_DEFAULT_ENDPOINT_STYLE: "azure-openai-deployment",
        KEIKO_DEFAULT_API_VERSION: "2025-04-01-preview",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const switched = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["example-chat"],
        endpointStyle: "openai-compatible",
      }),
      deps,
    );
    expect(switched.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (entry) => entry.id === "example-chat",
    );
    expect(capability).toMatchObject({ supportsDocumentInput: false });
    deps.store.close();
  });

  it("keeps observations when an import only spells out the default protocol", async () => {
    // Review finding on #3046: a stored provider with no endpointStyle and a same-URL import that
    // declares "openai-compatible" are the SAME protocol — the adapter sends the identical
    // request shape — but the raw comparison read it as a change and discarded verified
    // observations the setup probe never re-establishes.
    const uiDir = await tempDir("keiko-gw-ui-default-protocol-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-default-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    deps.gatewayConfig?.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "plain-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: { kind: "chat", contextWindow: 8_192, supportsDocumentInput: true },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const imported = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://llm.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["plain-chat"],
        endpointStyle: "openai-compatible",
      }),
      deps,
    );
    expect(imported.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (entry) => entry.id === "plain-chat",
    );
    expect(capability).toMatchObject({ supportsDocumentInput: true });
    deps.store.close();
  });

  it("requires deployments when the environment puts the setup on the Azure path", async () => {
    // Review finding on #3046: the guard read the RAW request style, so a fresh setup that omits
    // the field while KEIKO_DEFAULT_ENDPOINT_STYLE supplies the deployment path fell through to
    // generic /models discovery and failed there instead of naming the missing deployments.
    const uiDir = await tempDir("keiko-gw-ui-env-deployments-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-env-deployments-"),
      env: {
        ...VAULT_ENV,
        KEIKO_DEFAULT_ENDPOINT_STYLE: "azure-openai-deployment",
        KEIKO_DEFAULT_API_VERSION: "2025-04-01-preview",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://my-azure.openai.azure.com", apiKey: "azure-token" }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_DEPLOYMENTS_REQUIRED" } });
    deps.store.close();
  });

  it("leaves a dedicated embedding that spoke its own protocol alone", async () => {
    // Review finding on #3046: an embedding sharing the primary's URL, credential and header but
    // deliberately using a different valid protocol was classified as sharing, so a same-URL
    // protocol update rebuilt it with a request shape nothing probed for it.
    const uiDir = await tempDir("keiko-gw-ui-embed-protocol-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
          },
          {
            modelId: "embed-small",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "openai-compatible",
            capability: { kind: "embedding", dimensions: 1536 },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-embed-protocol-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve(modelIds.filter((modelId) => modelId !== "embed-small")),
    });

    const rotated = await handleGatewaySetup(
      ctx({ preserveExisting: true, apiKey: "rotated-token" }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const embedding = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "embed-small",
    );
    expect(embedding?.endpointStyle).toBe("openai-compatible");
    expect(embedding?.apiVersion).toBeUndefined();
    deps.store.close();
  });

  it("rotates a declared Azure endpoint whose required version comes from the environment", async () => {
    // Review finding on #3046: dropping every undeclared protocol value from the durable view
    // left a file that DECLARES azure-openai-deployment and takes its required version from
    // KEIKO_MODEL_<ID>_API_VERSION carrying azure with no version — and inheritance then
    // rejected a routine credential rotation with 400. Only a version the pair does not need is
    // dropped.
    const uiDir = await tempDir("keiko-gw-ui-env-version-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            endpointStyle: "azure-openai-deployment",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-env-version-"),
      env: { ...VAULT_ENV, KEIKO_MODEL_EXAMPLE_CHAT_API_VERSION: "2025-04-01-preview" },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://llm.example.com/v1",
        apiKey: "rotated-token",
        deploymentNames: ["example-chat"],
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const saved = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "example-chat",
    );
    expect(saved?.endpointStyle).toBe("azure-openai-deployment");
    deps.store.close();
  });

  it("keeps verified observations when a rotation only re-resolves an env protocol", async () => {
    // Review finding on #3046: comparing the capability identity against the env-RESOLVED view
    // made a plain rotation look like a protocol change whenever KEIKO_DEFAULT_* supplied a
    // tuple the file never declared — discarding verified observations for nothing.
    const uiDir = await tempDir("keiko-gw-ui-env-capability-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
            capability: { kind: "chat", contextWindow: 8_192, supportsDocumentInput: true },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-env-capability-"),
      env: {
        ...VAULT_ENV,
        KEIKO_DEFAULT_ENDPOINT_STYLE: "azure-openai-deployment",
        KEIKO_DEFAULT_API_VERSION: "2025-04-01-preview",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://llm.example.com/v1",
        apiKey: "rotated-token",
        deploymentNames: ["example-chat"],
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (entry) => entry.id === "example-chat",
    );
    expect(capability).toMatchObject({ supportsDocumentInput: true });
    deps.store.close();
  });

  it("never seals an environment-supplied protocol into the stored file", async () => {
    // Review finding on #3046: inheritance read the env-RESOLVED view, so a rotation wrote a
    // protocol the file never declared into the sealed config — removing the variable afterwards
    // no longer restored the file's own behavior.
    const uiDir = await tempDir("keiko-gw-ui-env-protocol-");
    writeFileSync(
      join(uiDir, "keiko.config.json"),
      JSON.stringify({
        providers: [
          {
            modelId: "example-chat",
            baseUrl: "https://llm.example.com/v1",
            apiKey: "chat-token",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      "utf8",
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-env-protocol-"),
      env: {
        ...VAULT_ENV,
        KEIKO_DEFAULT_ENDPOINT_STYLE: "azure-openai-deployment",
        KEIKO_DEFAULT_API_VERSION: "2025-04-01-preview",
      },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://llm.example.com/v1",
        apiKey: "rotated-token",
        deploymentNames: ["example-chat"],
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const saved: unknown = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8"));
    const providers = (saved as { providers: readonly Record<string, unknown>[] }).providers;
    const chat = providers.find((provider) => provider.modelId === "example-chat");
    expect(chat).toBeDefined();
    expect(chat).not.toHaveProperty("endpointStyle");
    expect(chat).not.toHaveProperty("apiVersion");
    deps.store.close();
  });

  it("does not reuse verified chat observations across a protocol change", async () => {
    // Review finding on #3046: capability reuse keyed on modelId and base URL only, so a
    // same-URL protocol change kept observations made over the OLD request route. The setup
    // probe performs buffered chat and reverifies none of them.
    const uiDir = await tempDir("keiko-gw-ui-protocol-capability-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-protocol-capability-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "azure-chat",
            baseUrl: "https://resource.example.com",
            apiKey: "azure-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
            capability: { kind: "chat", contextWindow: 8_192, supportsDocumentInput: true },
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const changed = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://resource.example.com",
        apiKey: "azure-token",
        deploymentNames: ["azure-chat"],
        endpointStyle: "openai-compatible",
      }),
      deps,
    );
    expect(changed.status).toBe(200);
    const capability = currentGatewayConfig(deps)?.capabilities?.find(
      (entry) => entry.id === "azure-chat",
    );
    expect(capability?.kind).toBe("chat");
    // supportsDocumentInput defaults to false and has no authoritative request list, so it can
    // only be true here by REUSING the stored capability — which is what a protocol change must
    // stop doing.
    expect(capability).toMatchObject({ supportsDocumentInput: false });
    deps.store.close();
  });

  it("inherits the generic protocol from the primary chat provider, not from position zero", async () => {
    // Review finding on #3046: the inheritance compared against providers[0]. Array order is not
    // a contract — a valid stored file may list a dedicated voice provider first — so a stored
    // Azure chat endpoint lost its protocol on an unchanged-endpoint rotation, and the gateway
    // was reprobed and persisted with the wrong shape.
    const uiDir = await tempDir("keiko-gw-ui-generic-primary-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-generic-primary-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "keiko-stt",
            baseUrl: "https://speech.example.com",
            apiKey: "voice-token",
            capability: {
              kind: "voice",
              supportsSpeechInput: true,
              voiceProviderLocality: "customer-hosted",
            },
          },
          {
            modelId: "azure-chat",
            baseUrl: "https://resource.example.com",
            apiKey: "azure-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://resource.example.com",
        apiKey: "rotated-token",
        deploymentNames: ["azure-chat"],
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const afterRotation = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-chat",
    );
    expect(afterRotation?.endpointStyle).toBe("azure-openai-deployment");
    expect(afterRotation?.apiVersion).toBe("2025-03-01-preview");
    deps.store.close();
  });
  it("requires deployment names when the submitted protocol IS the Azure deployment path", async () => {
    // Review finding on #3046: the requirement keyed only off a *.services.ai.azure.com
    // hostname. Now that the protocol can be stated explicitly, a classic Azure OpenAI host on
    // the deployment path with no deployments fell through to generic /models discovery and
    // failed there instead of naming what was missing.
    const uiDir = await tempDir("keiko-gw-ui-azure-style-deployments-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-azure-style-deployments-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://my-azure.openai.azure.com",
        apiKey: "azure-token",
        endpointStyle: "azure-openai-deployment",
        apiVersion: "2025-04-01-preview",
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_DEPLOYMENTS_REQUIRED" } });
    deps.store.close();
  });
  it("inherits a stored generic protocol on the SAME endpoint and drops it on a move", async () => {
    // Both branches of the inheritance guard (review finding on #3046): a protocol was declared
    // for one endpoint, so it survives a credential rotation there and must NOT follow the
    // connection to a different host, where nothing declared it.
    const uiDir = await tempDir("keiko-gw-ui-generic-inherit-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-generic-inherit-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "azure-chat",
            baseUrl: "https://resource.example.com",
            apiKey: "azure-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    // SAME endpoint, protocol omitted: the stored declaration still applies.
    const rotated = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://resource.example.com",
        apiKey: "rotated-token",
        deploymentNames: ["azure-chat"],
      }),
      deps,
    );
    expect(rotated.status).toBe(200);
    const afterRotation = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-chat",
    );
    expect(afterRotation?.endpointStyle).toBe("azure-openai-deployment");
    expect(afterRotation?.apiVersion).toBe("2025-03-01-preview");

    // DIFFERENT endpoint, protocol omitted: nothing declared it for the new host.
    const moved = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://other-resource.example.com",
        apiKey: "moved-token",
        deploymentNames: ["azure-chat"],
      }),
      deps,
    );
    expect(moved.status).toBe(200);
    const afterMove = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-chat",
    );
    expect(afterMove?.baseUrl).toBe("https://other-resource.example.com");
    expect(afterMove?.endpointStyle).toBeUndefined();
    expect(afterMove?.apiVersion).toBeUndefined();
    deps.store.close();
  });
  it("replaces the stored protocol atomically when a new style is submitted", async () => {
    // Review finding on #3046: a submitted style with an inherited api version is a MIXED
    // protocol the canonical parser refuses (a version requires the Azure style), so switching
    // an Azure provider to openai-compatible on the same URL failed the save instead of
    // replacing the protocol. The submitted protocol is a unit.
    const uiDir = await tempDir("keiko-gw-ui-protocol-atomic-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-protocol-atomic-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "azure-chat",
            baseUrl: "https://resource.example.com",
            apiKey: "azure-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const switched = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://resource.example.com",
        apiKey: "azure-token",
        deploymentNames: ["azure-chat"],
        endpointStyle: "openai-compatible",
      }),
      deps,
    );
    expect(switched.status).toBe(200);
    const saved = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-chat",
    );
    expect(saved?.endpointStyle).toBe("openai-compatible");
    expect(saved?.apiVersion).toBeUndefined();
    deps.store.close();
  });

  it("verifies and saves a protocol-only preserve-mode update", async () => {
    // Review finding on #3046: with only endpointStyle/apiVersion submitted, the request took
    // the settings-only path, which never rebuilds providers — the protocol change was accepted
    // and silently dropped.
    const uiDir = await tempDir("keiko-gw-ui-protocol-only-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-protocol-only-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "azure-chat",
            baseUrl: "https://resource.example.com",
            apiKey: "azure-token",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );

    const protocolOnly = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        endpointStyle: "azure-openai-deployment",
        apiVersion: "2025-04-01-preview",
      }),
      deps,
    );
    expect(protocolOnly.status).toBe(200);
    const saved = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-chat",
    );
    expect(saved?.endpointStyle).toBe("azure-openai-deployment");
    expect(saved?.apiVersion).toBe("2025-04-01-preview");
    // A protocol-only update changes the protocol and nothing else — without this the test would
    // pass over a rebuild that dropped the connection (review finding on #3046).
    expect(saved?.baseUrl).toBe("https://resource.example.com");
    expect(saved?.apiKey).toBe("azure-token");
    deps.store.close();
  });

  it("names the pairing when an api version has no Azure endpoint to belong to", async () => {
    // Review finding on #3046: an api version with no style (fresh) or over an inherited
    // openai-compatible style built a pair the canonical parser refuses. The throw surfaced as an
    // opaque 502 "credentials could not be verified", which is a request problem reported as an
    // upstream one. Bumping the version of a stored Azure endpoint stays legal — same pair.
    const uiDir = await tempDir("keiko-gw-ui-orphan-version-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-orphan-version-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const orphan = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["example-chat"],
        apiVersion: "2025-04-01-preview",
      }),
      deps,
    );
    expect(orphan.status).toBe(400);
    expect(orphan.body).toMatchObject({
      error: { code: "GATEWAY_API_VERSION_REQUIRES_AZURE_ENDPOINT" },
    });

    // The other direction of the same rule: the deployment path needs the version that builds
    // its URL, and left unnamed it produced the same misleading 502.
    const styleWithoutVersion = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["example-chat"],
        endpointStyle: "azure-openai-deployment",
      }),
      deps,
    );
    expect(styleWithoutVersion.status).toBe(400);
    expect(styleWithoutVersion.body).toMatchObject({
      error: { code: "GATEWAY_AZURE_ENDPOINT_REQUIRES_API_VERSION" },
    });

    // A malformed version is a malformed request, not an upstream failure.
    const malformed = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["example-chat"],
        endpointStyle: "azure-openai-deployment",
        apiVersion: "not-a-date",
      }),
      deps,
    );
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ error: { code: "GATEWAY_API_VERSION_INVALID" } });

    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          {
            modelId: "azure-chat",
            baseUrl: "https://resource.example.com",
            apiKey: "azure-token",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2025-03-01-preview",
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      }),
      true,
    );
    // The legal case the blunt "reject apiVersion without endpointStyle" rule would have broken.
    const bumped = await handleGatewaySetup(
      ctx({
        preserveExisting: true,
        baseUrl: "https://resource.example.com",
        apiKey: "azure-token",
        deploymentNames: ["azure-chat"],
        apiVersion: "2025-04-01-preview",
      }),
      deps,
    );
    expect(bumped.status).toBe(200);
    const saved = currentGatewayConfig(deps)?.providers.find(
      (provider) => provider.modelId === "azure-chat",
    );
    expect(saved?.endpointStyle).toBe("azure-openai-deployment");
    expect(saved?.apiVersion).toBe("2025-04-01-preview");
    deps.store.close();
  });

  it("rejects an unsupported generic endpoint style", async () => {
    const uiDir = await tempDir("keiko-gw-ui-generic-style-bad-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-generic-style-bad-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://llm-gateway.example.com/v1",
        apiKey: "chat-token",
        deploymentNames: ["example-chat"],
        endpointStyle: "bogus-style",
      }),
      deps,
    );
    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    deps.store.close();
  });
});

// Issue #144: discovery-normalization seam tests. Synthetic generic IDs only —
// no customer model names. These pin AC #4 ("Discovery handles additional
// customer gateway models without requiring code changes for each model name")
// by exercising the wrapper with every documented payload shape.
describe("normalizeDiscoveryPayload", () => {
  it("honors an explicit smaller total context ceiling beside an input declaration", () => {
    const normalized = normalizeDiscoveryPayloadForSetup({
      data: [
        {
          model_name: "context-ceiling-alias",
          model_info: { mode: "chat", max_input_tokens: 32_768, context_window: 8_192 },
        },
      ],
    });
    expect(normalized.modelMetadata?.["context-ceiling-alias"]?.contextWindow).toBe(8_192);
  });

  it("does not reinterpret an output max_tokens field as an input context window", () => {
    const normalized = normalizeDiscoveryPayloadForSetup({
      data: [{ id: "test-chat-1", model_info: { max_tokens: 4_096 } }],
    });

    expect(normalized.modelMetadata?.["test-chat-1"]?.contextWindow).toBeUndefined();
    expect(normalized.modelMetadata?.["test-chat-1"]?.maxOutputTokens).toBe(4_096);
  });

  it("deduplicates discovered reasoning efforts while preserving provider order", () => {
    const normalized = normalizeDiscoveryPayloadForSetup({
      data: [
        {
          id: "test-chat-1",
          supported_reasoning_efforts: ["LOW", "high"],
          model_info: { reasoning_efforts: ["high", "medium", "low"] },
        },
      ],
    });

    expect(normalized.modelMetadata?.["test-chat-1"]?.reasoningEfforts).toEqual([
      "low",
      "high",
      "medium",
    ]);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "ignores invalid discovered token limits (%s)",
    (maxInputTokens) => {
      const normalized = normalizeDiscoveryPayloadForSetup({
        data: [{ id: "test-chat-1", model_info: { max_input_tokens: maxInputTokens } }],
      });

      expect(normalized.modelMetadata?.["test-chat-1"]?.contextWindow).toBeUndefined();
    },
  );

  it("uses the canonical embedding model-id families", () => {
    // Discovery orders the embedding lane declared-first, then by id (never by listing order), so
    // this all-name-inferred list is written in id order: the assertion stays an exact match.
    const embeddingModelIds = [
      "bge-large-en-v1.5",
      "hkunlp/instructor-xl",
      "intfloat/e5-large-v2",
      "thenlper/gte-large",
    ];
    expect(
      normalizeDiscoveryPayloadForSetup({
        data: embeddingModelIds.map((id) => ({ id })),
      }).embeddingModelIds,
    ).toEqual(embeddingModelIds);
  });

  it("returns OpenAI-compatible ids in original order", () => {
    const payload = { data: [{ id: "test-chat-1" }, { id: "test-chat-2" }] };
    expect(normalizeDiscoveryPayload(payload)).toEqual(["test-chat-1", "test-chat-2"]);
  });

  it("keeps LiteLLM model_info.mode === 'embedding' for Local Knowledge", () => {
    const payload = {
      data: [
        { model_name: "x", model_info: { mode: "chat" } },
        { model_name: "y", model_info: { mode: "embedding" } },
      ],
    };
    expect(normalizeDiscoveryPayload(payload)).toEqual(["x", "y"]);
    expect(normalizeDiscoveryPayloadForSetup(payload)).toMatchObject({
      chatModelIds: ["x"],
      embeddingModelIds: ["y"],
    });
  });

  it("records a declared chat-compatible mode and stays silent for mode-less models", () => {
    // Customer field incident (0.3.12): a mode-less OCR model first in the list captured the
    // conversation default. The affirmative `mode` declaration must survive discovery into the
    // capability metadata so the conversation-default rank can prefer declared models; "no
    // mode" is NO signal — it must never be recorded as false.
    const normalized = normalizeDiscoveryPayloadForSetup({
      data: [
        { model_name: "test-modeless-1" },
        { model_name: "test-chat-1", model_info: { mode: "chat" } },
        { model_name: "test-completion-1", model_info: { mode: "completion" } },
      ],
    });
    expect(normalized.chatModelIds).toEqual([
      "test-modeless-1",
      "test-chat-1",
      "test-completion-1",
    ]);
    expect(normalized.modelMetadata?.["test-chat-1"]?.chatModeDeclared).toBe(true);
    expect(normalized.modelMetadata?.["test-completion-1"]?.chatModeDeclared).toBe(true);
    expect("chatModeDeclared" in (normalized.modelMetadata?.["test-modeless-1"] ?? {})).toBe(false);
  });

  it("detects LiteLLM image-input chat models from metadata without keeping image generators", () => {
    const payload = {
      data: [
        { model_name: "plain-chat", model_info: { mode: "chat" } },
        {
          model_name: "vision-chat",
          model_info: { mode: "chat", input_modalities: ["text", "image"] },
        },
        { model_name: "generated-image", model_info: { mode: "image_generation" } },
      ],
    };

    expect(normalizeDiscoveryPayloadForSetup(payload)).toMatchObject({
      chatModelIds: ["plain-chat", "vision-chat"],
      embeddingModelIds: [],
      imageInputModelIds: ["vision-chat"],
    });
  });

  it("infers image-input support from every supported model-id family", () => {
    const imageInputModelIds = [
      "vision-chat",
      "multimodal-chat",
      "multi-modal-chat",
      "llava-13b",
      "pixtral-large",
      "omni-chat",
      "gpt-4o",
      "vendor-vl",
      "qwen-vl",
      "qwen2-vl",
      "qwen2.5-vl",
      "qwen3-vl",
    ];
    const payload = {
      data: [
        ...imageInputModelIds.map((model_name) => ({ model_name, model_info: { mode: "chat" } })),
        { model_name: "evolution-chat", model_info: { mode: "chat" } },
      ],
    };

    expect(normalizeDiscoveryPayloadForSetup(payload).imageInputModelIds).toEqual(
      imageInputModelIds,
    );
  });

  it("keeps LiteLLM embedding params but drops unsupported non-chat modes", () => {
    const payload = {
      data: [
        { model_name: "chat-via-params", litellm_params: { mode: "chat" } },
        { model_name: "embedding-via-params", litellm_params: { mode: "embedding" } },
        { model_name: "audio-via-params", litellm_params: { mode: "audio_transcription" } },
      ],
    };
    expect(normalizeDiscoveryPayload(payload)).toEqual(["chat-via-params", "embedding-via-params"]);
    expect(normalizeDiscoveryPayloadForSetup(payload)).toMatchObject({
      chatModelIds: ["chat-via-params"],
      embeddingModelIds: ["embedding-via-params"],
    });
  });

  it("discovers LiteLLM Whisper and speech models for their voice roles without chat probing", () => {
    const discovered = normalizeDiscoveryPayloadForSetup({
      data: [
        { model_name: "customer-chat", model_info: { mode: "chat" } },
        { model_name: "customer-whisper", model_info: { mode: "audio_transcription" } },
        { model_name: "customer-speech", model_info: { mode: "audio_speech" } },
        { model_name: "customer-realtime", model_info: { mode: "realtime" } },
      ],
    });
    expect(discovered.chatModelIds).toEqual(["customer-chat"]);
    expect(discovered.voiceSpeechInputModelIds).toEqual(["customer-whisper"]);
    expect(discovered.voiceSpeechOutputModelIds).toEqual(["customer-speech"]);
    expect(discovered.voiceRealtimeModelIds).toEqual(["customer-realtime"]);
    expect(discovered.unsupportedModels).toBeUndefined();
  });

  it("stores a discovered LiteLLM Whisper alias as an STT provider", async () => {
    const uiDir = await tempDir("keiko-gw-ui-whisper-discovery-");
    const evidenceDir = await tempDir("keiko-gw-ev-whisper-discovery-");
    const seenChatCandidates: string[][] = [];
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve(
          parseModelDiscovery({
            data: [
              { model_name: "customer-chat", model_info: { mode: "chat" } },
              { model_name: "customer-whisper", model_info: { mode: "audio_transcription" } },
            ],
          }),
        ),
      gatewaySetupTester: (_config, modelIds) => {
        seenChatCandidates.push([...modelIds]);
        return Promise.resolve([...modelIds]);
      },
    });
    try {
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://gateway.example.com/v1", apiKey: "example-secret-token" }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(seenChatCandidates).toEqual([["customer-chat"]]);
      const config = currentGatewayConfig(deps);
      expect(
        config?.capabilities?.find((capability) => capability.id === "customer-whisper"),
      ).toMatchObject({
        kind: "voice",
        supportsSpeechInput: true,
        voiceProviderLocality: "gateway-managed",
      });
      expect(
        config?.capabilities?.find((capability) => capability.id === "customer-whisper")
          ?.supportsSpeechOutput,
      ).not.toBe(true);
      expect(config?.providers.some((provider) => provider.modelId === "customer-whisper")).toBe(
        true,
      );
    } finally {
      deps.store.close();
    }
  });

  it("lets a customer complete a discovered speech model by providing only its supported voice ID", async () => {
    const uiDir = await tempDir("keiko-gw-ui-discovered-voice-id-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-ev-discovered-voice-id-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () =>
        Promise.resolve(
          parseModelDiscovery({
            data: [
              { model_name: "customer-chat", model_info: { mode: "chat" } },
              { model_name: "customer-whisper", model_info: { mode: "audio_transcription" } },
              { model_name: "customer-speech", model_info: { mode: "audio_speech" } },
            ],
          }),
        ),
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([...modelIds]),
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      expect(
        (
          await handleGatewaySetup(
            ctx({ baseUrl: "https://gateway.example.com/v1", apiKey: "example-token" }),
            deps,
          )
        ).status,
      ).toBe(200);
      expect(
        requiredProvider(requiredGatewayConfig(deps), "customer-speech").voiceProfiles,
      ).toBeUndefined();

      const completion = await handleGatewaySetup(
        ctx({ preserveExisting: true, voiceOutputVoiceId: "customer-voice" }),
        deps,
      );
      expect(completion.status).toBe(200);
      const config = requiredGatewayConfig(deps);
      expect(requiredProvider(config, "customer-speech").voiceProfiles).toEqual([
        { persona: "neutral", voiceId: "customer-voice" },
      ]);
      expect(
        config.capabilities?.find((capability) => capability.id === "customer-speech")
          ?.supportedVoicePersonas,
      ).toEqual(["neutral"]);
      const resolved = sink.events.filter((event) => event.op === "gateway.voice.setup.resolved");
      expect(resolved).toHaveLength(2);
      expect(resolved[0]?.extra).toMatchObject({
        speechInputModels: 1,
        incompleteSpeechOutputModels: 1,
        usableSpeechOutputModels: 0,
      });
      expect(resolved[1]?.extra).toMatchObject({
        speechInputModels: 1,
        incompleteSpeechOutputModels: 0,
        usableSpeechOutputModels: 1,
      });
      expect(
        activityLogEventRegistration(
          resolved[1] as unknown as Readonly<Record<PropertyKey, unknown>>,
        ),
      ).toBeDefined();
      expect(
        expectActivityLogProof(
          "gateway.voice.setup.resolved.line",
          formatActivityLogProofLine(resolved[1] ?? {}),
        ),
      ).toMatchObject({ usableSpeechOutputModels: 1, incompleteSpeechOutputModels: 0 });
    } finally {
      resetServerLogger();
      deps.store.close();
    }
  });

  it("uses the verified Azure gateway connection for a speech deployment without duplicate credentials", async () => {
    const uiDir = await tempDir("keiko-gw-ui-azure-voice-shared-");
    const evidenceDir = await tempDir("keiko-gw-ev-azure-voice-shared-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewaySetupTester: (_config, modelIds) => Promise.resolve([...modelIds]),
    });
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://example.openai.azure.com/openai",
          apiKey: "example-secret-token",
          apiKeyHeaderName: "api-key",
          endpointStyle: "azure-openai-deployment",
          apiVersion: "2024-10-21",
          deploymentNames: ["customer-chat"],
          voiceSpeechToTextModelId: "customer-transcription",
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(
        currentGatewayConfig(deps)?.providers.find(
          (provider) => provider.modelId === "customer-transcription",
        ),
      ).toMatchObject({
        baseUrl: "https://example.openai.azure.com/openai",
        apiKeyHeaderName: "api-key",
        endpointStyle: "azure-openai-deployment",
        apiVersion: "2024-10-21",
      });
    } finally {
      deps.store.close();
    }
  });

  // Field incident (LiteLLM customer, 2026-08): the declared mode is the ONLY affirmative
  // statement a gateway makes about what a model IS. A name heuristic that overrides it bound a
  // rerank endpoint to every Knowledge Pod as its embedding model — unprobed — and indexing wrote
  // zero vectors. Reproduced locally against a real LiteLLM before this pin was written.
  it("never lets a model id override the declared mode", () => {
    const payload = {
      data: [
        // Declared rerank, name matches the embedding id heuristic. Must NOT become an embedding.
        { model_name: "bge-reranker-v2-m3", model_info: { mode: "rerank" } },
        // Declared chat, name matches the embedding id heuristic. Must stay chat.
        { model_name: "e5-house-chat", model_info: { mode: "chat" } },
        // Declared embedding, name matches NOTHING. Must be recognised from the declaration alone.
        { model_name: "hausvektor-v2", model_info: { mode: "embedding" } },
      ],
    };

    expect(normalizeDiscoveryPayloadForSetup(payload)).toMatchObject({
      chatModelIds: ["e5-house-chat"],
      embeddingModelIds: ["hausvektor-v2"],
      // Absence is not enough: the refused model must be REPORTED, with the declared reason, or
      // the operator is back in front of a gateway whose models vanished without explanation.
      unsupportedModels: [{ id: "bge-reranker-v2-m3", reason: "rerank" }],
    });
  });

  it("keeps the id heuristic for gateways that declare no mode at all", () => {
    // /models-only gateways carry no mode field; the heuristic stays the fallback there.
    const payload = { data: [{ id: "text-embedding-3-small" }, { id: "some-chat" }] };
    expect(normalizeDiscoveryPayloadForSetup(payload)).toMatchObject({
      chatModelIds: ["some-chat"],
      embeddingModelIds: ["text-embedding-3-small"],
    });
  });

  it("drops entries with capabilities.chat_completion === false", () => {
    const payload = {
      data: [
        { id: "test-chat-1" },
        { id: "test-image-1", capabilities: { chat_completion: false } },
      ],
    };
    expect(normalizeDiscoveryPayload(payload)).toEqual(["test-chat-1"]);
  });

  it("deduplicates repeated ids", () => {
    const payload = {
      data: [{ id: "test-chat-1" }, { id: "test-chat-1" }, { id: "test-chat-2" }],
    };
    expect(normalizeDiscoveryPayload(payload)).toEqual(["test-chat-1", "test-chat-2"]);
  });

  it("drops entries with no recognised id field, keeping healthy peers", () => {
    const payload = {
      data: [{ id: "test-chat-1" }, { unrecognised: "no-id-here" }, { id: "test-chat-2" }],
    };
    expect(normalizeDiscoveryPayload(payload)).toEqual(["test-chat-1", "test-chat-2"]);
  });

  it("drops ids containing disallowed control characters", () => {
    const payload = {
      data: [{ id: "test-chat-1" }, { id: "bad\nmodel" }, { id: "test-chat-2" }],
    };
    expect(normalizeDiscoveryPayload(payload)).toEqual(["test-chat-1", "test-chat-2"]);
  });

  it("throws when data is not an array (schema-level malformation)", () => {
    expect(() => normalizeDiscoveryPayload({ data: "not-an-array" })).toThrow(
      "model discovery response must contain a data array",
    );
  });

  it("throws when every entry is dropped (no usable models)", () => {
    const payload = { data: [{ unrecognised: "x" }, { capabilities: { chat_completion: false } }] };
    expect(() => normalizeDiscoveryPayload(payload)).toThrow(
      "model discovery returned no model ids",
    );
  });

  it("truncates to MAX_DISCOVERED_MODELS when the payload is oversized", () => {
    const payload = {
      data: Array.from({ length: MAX_DISCOVERED_MODELS + 5 }, (_unused, index) => ({
        id: `m-${String(index)}`,
      })),
    };
    expect(normalizeDiscoveryPayload(payload)).toHaveLength(MAX_DISCOVERED_MODELS);
  });

  it("flags .truncated at exactly MAX_DISCOVERED_MODELS + 1 (KEIKO-0325 boundary)", () => {
    // Test the exact boundary so a regression from `>` to `>=` cannot pass this pin.
    const boundary = {
      data: Array.from({ length: MAX_DISCOVERED_MODELS + 1 }, (_unused, index) => ({
        id: `m-${String(index)}`,
      })),
    };
    expect(normalizeDiscoveryPayloadForSetup(boundary).truncated).toBe(true);
  });

  it("leaves .truncated absent at exactly MAX_DISCOVERED_MODELS (KEIKO-0325 boundary)", () => {
    // Exact-fit case: N == cap is still not truncated. Keep the wire representation
    // tight — no redundant `truncated: false` on the happy path.
    const exact = {
      data: Array.from({ length: MAX_DISCOVERED_MODELS }, (_unused, index) => ({
        id: `m-${String(index)}`,
      })),
    };
    expect(normalizeDiscoveryPayloadForSetup(exact).truncated).toBeUndefined();
  });
});

// Issue #144: cover the lower-level helpers directly so a future split into
// `discovery-normalization.ts` keeps the same observable surface.
describe("modelIdFromDiscoveryItem", () => {
  it("returns the id for a healthy OpenAI-compatible record", () => {
    expect(modelIdFromDiscoveryItem({ id: "test-chat-1" })).toBe("test-chat-1");
  });

  it("returns the id for an explicitly embedding record", () => {
    expect(
      modelIdFromDiscoveryItem({ id: "test-embed-1", model_info: { mode: "embedding" } }),
    ).toBe("test-embed-1");
  });

  it("returns undefined for non-record input", () => {
    expect(modelIdFromDiscoveryItem("not-an-object")).toBeUndefined();
    expect(modelIdFromDiscoveryItem(null)).toBeUndefined();
  });

  it("accepts a model id containing a supplementary-plane character (not a control character)", () => {
    // "😀" (U+1F600) is a 2-UTF-16-code-unit surrogate pair; the disallowed-character scan must
    // keep treating it as ordinary text (codes <= 31 or === 127), not reject it as unusable.
    expect(modelIdFromDiscoveryItem({ id: "gpt-😀-mini" })).toBe("gpt-😀-mini");
  });
});

describe("isExplicitlyNonChatModel", () => {
  it("returns true when capabilities.chat_completion is explicitly false", () => {
    expect(isExplicitlyNonChatModel({ capabilities: { chat_completion: false } })).toBe(true);
  });

  it("returns true for a non-chat-compatible mode", () => {
    expect(isExplicitlyNonChatModel({ mode: "embedding" })).toBe(true);
  });

  it("returns true for an unrecognised mode (only chat-compatible modes survive)", () => {
    // CHAT_COMPATIBLE_MODES is a closed allow-list ("chat", "completion",
    // "responses"). Anything else explicitly disqualifies the record. The
    // LiteLLM fallback for entries with NO mode field is the absence path,
    // covered below.
    expect(isExplicitlyNonChatModel({ mode: "unrecognised-mode" })).toBe(true);
  });

  it("returns false when no chat-disqualifying signal is present", () => {
    expect(isExplicitlyNonChatModel({ id: "test-chat-1" })).toBe(false);
  });

  it("returns false when mode field is absent (entry is kept for smoke testing)", () => {
    // Matches the LiteLLM fixture in handleGatewaySetup tests: a record with
    // model_name and no model_info.mode is smoke-tested because we can't
    // disqualify it from the discovery payload alone.
    expect(isExplicitlyNonChatModel({ model_name: "test-chat-1" })).toBe(false);
  });
});

// Issue #144: smoke-test seam — pure helper extracted from
// `defaultGatewaySetupTester`. Concurrency, order preservation, and the
// terminal "all rejected" error are the three pieces of the observable
// contract that downstream code depends on.
describe("smokeTestCandidates", () => {
  it("returns every candidate when every probe resolves (original order)", async () => {
    const result = await smokeTestCandidates(
      ["test-chat-1", "test-chat-2", "test-chat-3"],
      () => Promise.resolve(),
      2,
    );
    expect(result).toEqual(["test-chat-1", "test-chat-2", "test-chat-3"]);
  });

  it("drops rejected probes and preserves order among survivors", async () => {
    const rejected = new Set(["test-chat-2"]);
    const result = await smokeTestCandidates(
      ["test-chat-1", "test-chat-2", "test-chat-3", "test-chat-4"],
      (modelId) => (rejected.has(modelId) ? Promise.reject(new Error("nope")) : Promise.resolve()),
      2,
    );
    expect(result).toEqual(["test-chat-1", "test-chat-3", "test-chat-4"]);
  });

  it("throws the documented error when every probe rejects", async () => {
    await expect(
      smokeTestCandidates(
        ["test-chat-1", "test-chat-2"],
        () => Promise.reject(new Error("nope")),
        2,
      ),
    ).rejects.toThrow("no discovered model accepted the chat-completions smoke test");
  });

  it("carries the most severe classified probe failure on the all-rejected error", async () => {
    // LiteLLM production audit: the aggregate reaches setupCandidateError, which classifies by
    // code/httpStatus — as a plain Error every all-probes failure surfaced as the generic 502.
    // Only classification evidence (code/status) is captured, never probe messages or bodies.
    await expect(
      smokeTestCandidates(
        ["test-chat-1", "test-chat-2"],
        (modelId) =>
          Promise.reject(
            modelId === "test-chat-1"
              ? Object.assign(new Error("model missing"), { httpStatus: 404 })
              : Object.assign(new Error("denied"), { httpStatus: 403 }),
          ),
        2,
      ),
    ).rejects.toMatchObject({
      message: "no discovered model accepted the chat-completions smoke test",
      httpStatus: 403,
    });
  });

  it("respects the concurrency cap (peak in-flight <= 2 with 5 candidates)", async () => {
    const tracker = { inflight: 0, peak: 0 };
    const probe = async (): Promise<void> => {
      tracker.inflight += 1;
      tracker.peak = Math.max(tracker.peak, tracker.inflight);
      // Yield once so concurrent workers have an opportunity to enter the
      // probe before we decrement. A microtask is enough — no timers needed.
      await Promise.resolve();
      tracker.inflight -= 1;
    };
    await smokeTestCandidates(
      ["test-chat-1", "test-chat-2", "test-chat-3", "test-chat-4", "test-chat-5"],
      probe,
      2,
    );
    expect(tracker.peak).toBeLessThanOrEqual(2);
    expect(tracker.peak).toBeGreaterThanOrEqual(1);
  });
});

// PR #3602 review: `admitChatSmokeCandidates` is the per-candidate counterpart of
// `smokeTestCandidates` above — exported for the same reason (Issue #144) — with two additional
// decision rules under direct test here rather than through the full HTTP-mocked
// `handleGatewaySetup` route, which would need either a real multi-minute wait or an intrusive
// global timer/clock stub for every scenario: (1) which per-candidate failures are transient enough
// to keep the candidate unverified rather than drop it, and (2) the round's own patience budget.
describe("admitChatSmokeCandidates", () => {
  async function unitTestDeps(prefix: string): Promise<ReturnType<typeof buildUiHandlerDeps>> {
    const uiDir = await tempDir(`${prefix}-ui-`);
    return buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir(`${prefix}-ev-`),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
  }

  it("keeps a rate-limited, an overloaded, and a caller-deadline-cancelled candidate unverified, and drops a real 4xx rejection", async () => {
    const deps = await unitTestDeps("keiko-gw-smoke-classify");
    const outcomes: Readonly<Record<string, { code?: string; httpStatus?: number }>> = {
      "rate-limited-model": { code: ERROR_CODES.RATE_LIMIT, httpStatus: 429 },
      "overloaded-model": { httpStatus: 503 },
      // The per-candidate `AbortSignal.timeout` this function's caller composes into the smoke call
      // can surface as either TimeoutError or CancelledError depending on exactly when the retry
      // loop notices the already-fired signal (PR #3602 review) — both must classify the same way.
      "cancelled-deadline-model": { code: ERROR_CODES.CANCELLED },
      "bad-request-model": { httpStatus: 400 },
      "not-found-model": { httpStatus: 404 },
      "unprocessable-model": { httpStatus: 422 },
      // Carries neither a code nor an HTTP status at all — the branch where classification has
      // nothing to go on and must fail closed (dropped), not default to keeping it.
      "unclassified-model": {},
    };
    try {
      const result = await admitChatSmokeCandidates(
        Object.keys(outcomes),
        (modelId) => {
          const outcome = outcomes[modelId];
          if (outcome === undefined) return Promise.resolve();
          return Promise.reject(Object.assign(new Error(`probe rejected for ${modelId}`), outcome));
        },
        Object.keys(outcomes).length,
        deps,
        "corr-smoke-classify",
      );
      expect(result.tested).toEqual([]);
      expect([...result.unverifiedKept].sort()).toEqual([
        "cancelled-deadline-model",
        "overloaded-model",
        "rate-limited-model",
      ]);
      expect([...result.droppedRejected].sort()).toEqual([
        "bad-request-model",
        "not-found-model",
        "unclassified-model",
        "unprocessable-model",
      ]);
    } finally {
      deps.store.close();
    }
  });

  // PR #3602 review: a manually entered deployment's 30 s timeout must not cut a setup probe short
  // on a gateway that answers in 45 s; the smoke deadline never drops below the discovery floor.
  it.each([
    ["a manually entered deployment", 30_000, DISCOVERED_MODEL_SMOKE_TIMEOUT_MS],
    [
      "a discovered candidate",
      DISCOVERED_MODEL_SMOKE_TIMEOUT_MS,
      DISCOVERED_MODEL_SMOKE_TIMEOUT_MS,
    ],
    ["a generously configured deployment", 180_000, 180_000],
  ])(
    "bounds the smoke probe of %s by at least the discovery floor",
    (_label, timeoutMs, expected) => {
      const config: GatewayConfig = {
        providers: [
          {
            modelId: "smoke-model",
            baseUrl: "https://gateway.example.invalid/v1",
            apiKey: "k",
            timeoutMs,
            maxRetries: 0,
            retryBaseDelayMs: 0,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 1 },
      };
      expect(candidateSmokeDeadlineMs(config, "smoke-model")).toBe(expected);
      expect(candidateSmokeDeadlineMs(config, "unknown-model")).toBe(
        DISCOVERED_MODEL_SMOKE_TIMEOUT_MS,
      );
    },
  );

  it("keeps every candidate past the round's own deadline unverified without ever probing them", async () => {
    const deps = await unitTestDeps("keiko-gw-smoke-round-deadline");
    const probed: string[] = [];
    let clock = 0;
    try {
      const result = await admitChatSmokeCandidates(
        ["first", "second", "third"],
        (modelId) => {
          probed.push(modelId);
          // The first candidate's own probe is what spends the round's whole patience budget —
          // simulating a probe that takes long enough itself, never a real timer, so the test is
          // instant and deterministic.
          clock += CHAT_SMOKE_ROUND_DEADLINE_MS;
          return Promise.resolve();
        },
        1, // sequential: proves the ORDER later candidates are skipped in, not just the aggregate.
        deps,
        "corr-smoke-round-deadline",
        () => clock,
      );
      expect(probed).toEqual(["first"]);
      expect(result.tested).toEqual(["first"]);
      expect(result.unverifiedKept).toEqual(["second", "third"]);
      // Told apart from candidates that were tried and timed out (PR #3602 review).
      expect(result.skippedByDeadline).toEqual(["second", "third"]);
      expect(result.droppedRejected).toEqual([]);
    } finally {
      deps.store.close();
    }
  });
});

// SonarCloud S8786: normalizeBaseUrl used to strip trailing slashes with `/\/+$/u`. That pattern is
// anchored at the end but not at the start, so a backtracking engine retries the match at every
// start position looking for a run of "/" that reaches the true end of the string — quadratic
// whenever the string never ends in "/" (or has such a run far from the end). stripTrailingSlashes
// replaces it with a single backward scan that cannot backtrack.
describe("stripTrailingSlashes", () => {
  it.each([
    ["https://example.com", "https://example.com"],
    ["https://example.com/", "https://example.com"],
    ["https://example.com///", "https://example.com"],
    ["", ""],
    ["///", ""],
    ["no/trailing/slash/here", "no/trailing/slash/here"],
  ])("strips trailing slashes from %s -> %s", (input, expected) => {
    expect(stripTrailingSlashes(input)).toBe(expected);
  });

  // The adversarial shape for the OLD `/\/+$/u` regex is a long run of "/" that is blocked from
  // reaching the true end of the string by one trailing non-"/" character: a backtracking engine
  // tries every position within the run, and at each one exhausts every possible run length before
  // concluding "$" can never be reached from here. A run with NO "/" at all is fast even for the
  // old regex (the very first character check fails immediately at every position), so it would not
  // have caught a regression — this shape is the one that actually distinguishes old from new.
  // Wall-clock enforcement is consolidated in grounded-orchestrator.workspace-pattern.test.ts;
  // required-path Vitest remains behavioral under ADR-0139 D1.
  it("preserves a long slash run blocked by a trailing character", () => {
    const adversarial = `${"/".repeat(100_000)}!`;
    const result = stripTrailingSlashes(adversarial);
    expect(result).toBe(adversarial);
  });
});

// Issue #1557 (Epic #1556, ADR-0094 D2 / HAZARD-3): the preserve-existing save path round-trips a
// parsed config back to raw via `rawConfigFromCurrent`. A configured voice provider's persona mapping
// must survive that round-trip without tripping the strict capability parser on reload.
describe("rawConfigFromCurrent — voice persona persistence round-trip", () => {
  const voiceRaw = {
    providers: [
      {
        modelId: "keiko-tts",
        baseUrl: "https://voice.example/v1",
        apiKey: "voice-key",
        capability: {
          kind: "voice",
          supportsSpeechOutput: true,
          voiceProviderLocality: "customer-hosted",
        },
        voiceProfiles: [
          { persona: "male", voiceId: "voice-male-01" },
          { persona: "neutral", voiceId: "voice-neutral-01" },
        ],
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
  };

  it("preserves voiceProfiles and re-derives supportedVoicePersonas on reload", () => {
    const config = parseGatewayConfig(voiceRaw);
    expect(config.capabilities?.find((c) => c.id === "keiko-tts")?.supportedVoicePersonas).toEqual([
      "male",
      "neutral",
    ]);

    const persisted = rawConfigFromCurrent(config, undefined);
    const persistedJson = JSON.stringify(persisted);
    // The derived view is NEVER persisted (the strict parser rejects it as an input key); the
    // credential-tier mapping IS persisted so the personas survive.
    expect(persistedJson).not.toContain("supportedVoicePersonas");
    expect(persistedJson).toContain("voiceProfiles");

    // Reload must succeed (no strict-parser rejection) and reproduce the same effective config.
    const reloaded = parseGatewayConfig(persisted);
    expect(reloaded.providers.find((p) => p.modelId === "keiko-tts")?.voiceProfiles).toEqual([
      { persona: "male", voiceId: "voice-male-01" },
      { persona: "neutral", voiceId: "voice-neutral-01" },
    ]);
    expect(
      reloaded.capabilities?.find((c) => c.id === "keiko-tts")?.supportedVoicePersonas,
    ).toEqual(["male", "neutral"]);
  });

  it("preserves the provider-backed reranker on reload", () => {
    const config = parseGatewayConfig({
      ...voiceRaw,
      reranker: {
        modelId: "qwen3-reranker",
        baseUrl: "https://reranker.example.invalid/v1",
        apiKey: "reranker-fixture-key",
        apiKeyHeaderName: "x-litellm-key",
        timeoutMs: 12_000,
      },
    });

    const reloaded = parseGatewayConfig(rawConfigFromCurrent(config, undefined));

    expect(reloaded.reranker).toEqual(config.reranker);
  });

  // PR #3678: operator policy blocks no setup step produces survive a setup save verbatim.
  it("preserves the grounded-answer policy and the PR branding on reload", () => {
    const config = parseGatewayConfig({
      ...voiceRaw,
      atlassian: {
        privateTargets: [
          { baseUrl: "https://jira.operator.test/context", addressClass: "private" },
        ],
      },
      groundedAnswers: { ownAssessment: "disabled" },
      branding: { logoUrl: "https://assets.example.invalid/keiko.svg" },
    });

    const reloaded = parseGatewayConfig(rawConfigFromCurrent(config, undefined));

    expect(reloaded.atlassian).toEqual(config.atlassian);
    expect(reloaded.groundedAnswers).toEqual({ ownAssessment: "disabled" });
    expect(reloaded.branding).toEqual({ logoUrl: "https://assets.example.invalid/keiko.svg" });
  });

  // #3873/#3878: the coding opt-outs are operator blocks no setup step produces. Without this, an
  // operator who switched off live streaming or the reasoning display was silently switched back
  // to the default by an unrelated credential or capability update.
  it("preserves the coding streaming and reasoning-display opt-outs on reload", () => {
    const config = parseGatewayConfig({
      ...voiceRaw,
      codingStreaming: "off",
      codingReasoningDisplay: "off",
    });

    const reloaded = parseGatewayConfig(rawConfigFromCurrent(config, undefined));

    expect(reloaded).toMatchObject({ codingStreaming: "off", codingReasoningDisplay: "off" });
  });

  it("leaves the coding switches absent on reload when no operator set them", () => {
    const reloaded = parseGatewayConfig(
      rawConfigFromCurrent(parseGatewayConfig(voiceRaw), undefined),
    );

    expect(reloaded).not.toHaveProperty("codingStreaming");
    expect(reloaded).not.toHaveProperty("codingReasoningDisplay");
  });

  it("keeps the coding opt-outs through a preserve-mode setup rebuild", async () => {
    const uiDir = await tempDir("keiko-gw-ui-coding-switches-");
    const evidenceDir = await tempDir("keiko-gw-ev-coding-switches-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) => Promise.resolve(modelIds),
    });
    const gatewayConfig = deps.gatewayConfig;
    if (gatewayConfig === undefined) throw new Error("expected gateway config store");
    gatewayConfig.set(
      parseGatewayConfig({
        providers: [
          { modelId: "example-chat", baseUrl: "https://llm.example.com/v1", apiKey: "chat-token" },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        codingStreaming: "off",
        codingReasoningDisplay: "off",
      }),
      true,
    );

    const result = await handleGatewaySetup(
      ctx({ preserveExisting: true, imageInputModelIds: [] }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(currentGatewayConfig(deps)).toMatchObject({
      codingStreaming: "off",
      codingReasoningDisplay: "off",
    });
    deps.store.close();
  });

  it("preserves an explicit output-token parameter override on reload", () => {
    const config = parseGatewayConfig({
      ...voiceRaw,
      providers: [
        {
          ...voiceRaw.providers[0],
          outputTokenParameter: "max_completion_tokens",
        },
      ],
    });

    const reloaded = parseGatewayConfig(rawConfigFromCurrent(config, undefined));

    expect(reloaded.providers[0]?.outputTokenParameter).toBe("max_completion_tokens");
  });
});

// First-run setup is where an operator's endpoint is wrong in a way no UI message can name: a
// proxy that blocks CONNECT, a gateway that answers 404 for every model, an embedding route that
// rejects what the chat route accepts. Both model-gateway surfaces setup drives — the smoke
// Gateway and the embedding probe — reach the activity log only through a sink this module has to
// pass. The assertions below are on lines `keiko-model-gateway` writes, so deleting either wiring
// fails them; nothing here inspects a constructor argument.
describe("gateway setup writes the process activity log", () => {
  afterEach(() => {
    resetServerLogger();
    // The stubbed fetch is undone here rather than in the test body: a throw between installing it
    // and entering the `try` would otherwise leave the patched global installed for every later
    // test in this file. `afterEach` runs whatever the test did.
    vi.unstubAllGlobals();
  });

  function answerSetupCall(url: Parameters<typeof fetch>[0]): Promise<Response> {
    // The embedding route answers 500 while chat succeeds — the shape of the field incident, and
    // the one that makes the probe emit an outcome line instead of a silent success.
    if (fetchInputUrl(url).endsWith("/embeddings")) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: { message: "unavailable" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  }

  it("records the smoke-test chat call and the rejected embedding probe", async () => {
    const uiDir = await tempDir("keiko-gw-activity-ui-");
    const evidenceDir = await tempDir("keiko-gw-activity-ev-");
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]): Promise<Response> =>
      answerSetupCall(url),
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://llm-gateway.example.com/v1",
          apiKey: "example-secret-token",
          deploymentNames: ["chat-model", "text-embedding-3-small"],
        }),
        deps,
      );

      expect(result.status).toBe(200);
      // `new Gateway(config)` without deps resolves the frozen no-op sink: no smoke call, no
      // retry and no breaker trip would appear here no matter how logging is configured.
      expect(sink.events.map((event) => event.op)).toContain("gateway.chat.completed");
      // …and the probe's own request carries the sink independently of the Gateway's.
      expect(sink.events.find((event) => event.category === "embedding")).toBeDefined();
    } finally {
      deps.store.close();
    }
  });

  // Discovery used to call `gatewayFetch` without a sink: a refused `/model/info` or `/models`
  // request wrote `http.gateway.fetch.failed` into the null sink and only bumped `portUnwired`.
  it("records a failed discovery request on the Activity Log under the setup correlation id", async () => {
    const uiDir = await tempDir("keiko-gw-discovery-log-ui-");
    const evidenceDir = await tempDir("keiko-gw-discovery-log-ev-");
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]): Promise<Response> => {
      const href = fetchInputUrl(url);
      if (href.endsWith("/model/info") || href.endsWith("/model/group/info")) {
        return Promise.reject(new TypeError("fetch failed"));
      }
      if (href.endsWith("/models")) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "fallback-chat" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return answerSetupCall(url);
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const result = await handleGatewaySetup(
        ctx(
          { baseUrl: "https://llm-gateway.example.com/v1", apiKey: "example-secret-token" },
          "corr-discovery-log",
        ),
        deps,
      );

      expect(result.status).toBe(200);
      const failures = sink.events.filter((event) => event.op === "http.gateway.fetch.failed");
      expect(failures.length).toBeGreaterThan(0);
      expect(failures.every((event) => event.correlationId === "corr-discovery-log")).toBe(true);
      expect(JSON.stringify(sink.events)).not.toContain("example-secret-token");
    } finally {
      deps.store.close();
    }
  });

  it("records a failed Figma credential smoke request instead of counting it port-unwired", async () => {
    const uiDir = await tempDir("keiko-gw-figma-log-ui-");
    const evidenceDir = await tempDir("keiko-gw-figma-log-ev-");
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]): Promise<Response> => {
      if (new URL(fetchInputUrl(url)).hostname === "api.figma.com") {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return answerSetupCall(url);
    });
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...MOCK_FETCH_EGRESS_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(["example-chat-model"]),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, modelIds) =>
        Promise.resolve([modelIds[0] ?? "example-chat-model"]),
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      await handleGatewaySetup(
        ctx(
          {
            baseUrl: "https://llm-gateway.example.com",
            apiKey: "example-secret-token",
            figmaAccessToken: "figd_log-smoke-token",
          },
          "corr-figma-log",
        ),
        deps,
      );

      const failures = sink.events.filter((event) => event.op === "http.gateway.fetch.failed");
      expect(failures.length).toBeGreaterThan(0);
      expect(failures.every((event) => event.correlationId === "corr-figma-log")).toBe(true);
      expect(failures.every((event) => event.errorKind !== undefined)).toBe(true);
      expect(JSON.stringify(sink.events)).not.toContain("figd_log-smoke-token");
    } finally {
      deps.store.close();
    }
  });

  it("records an unsupported tool-calling verification without an error kind", async () => {
    const uiDir = await tempDir("keiko-gw-tool-unsupported-ui-");
    const evidenceDir = await tempDir("keiko-gw-tool-unsupported-ev-");
    // The endpoint answers the tool-calling probe with plain text instead of the requested tool
    // call: a concluded capability verdict, not a failure.
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]): Promise<Response> =>
      answerSetupCall(url),
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const result = await handleGatewaySetup(
        ctx(
          {
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "example-secret-token",
            deploymentNames: ["chat-model"],
          },
          "corr-tool-unsupported",
        ),
        deps,
      );

      expect(result.status).toBe(200);
      const verificationEvent = sink.events.find(
        (event) => event.op === "gateway.tool-calling.verification",
      );
      expect(verificationEvent).toMatchObject({
        category: "gateway",
        correlationId: "corr-tool-unsupported",
        status: 200,
        extra: { verificationStatus: "unsupported", completeness: "complete", loss: "none" },
      });
      // The logger normalizes an absent errorKind to undefined, so the written line carries none.
      expect(verificationEvent?.errorKind).toBeUndefined();
    } finally {
      deps.store.close();
    }
  });

  it("records an unverified tool-calling verification as unavailable", async () => {
    const uiDir = await tempDir("keiko-gw-tool-unverified-ui-");
    const evidenceDir = await tempDir("keiko-gw-tool-unverified-ev-");
    // Chat answers, but the tool-calling probe meets a transient 503 and cannot conclude either way.
    vi.stubGlobal(
      "fetch",
      (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          readonly tools?: unknown;
        };
        if (body.tools === undefined) return answerSetupCall(url);
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "unavailable" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    );
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir,
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const result = await handleGatewaySetup(
        ctx(
          {
            baseUrl: "https://llm-gateway.example.com/v1",
            apiKey: "example-secret-token",
            deploymentNames: ["chat-model"],
          },
          "corr-tool-unverified",
        ),
        deps,
      );

      expect(result.status).toBe(200);
      const verificationEvent = sink.events.find(
        (event) => event.op === "gateway.tool-calling.verification",
      );
      expect(verificationEvent).toMatchObject({
        category: "gateway",
        correlationId: "corr-tool-unverified",
        status: 503,
        errorKind: "unavailable",
        extra: { verificationStatus: "unverified", completeness: "complete", loss: "none" },
      });
      // PR #3602 review: `probeGatewayToolCalling` classifies this exact 503 as `"transient"`
      // (`transientGatewayStatus`), which proves nothing about the model either way — the
      // PERSISTED capability must read "unverified", never "unsupported" (a real verdict) or the
      // unmapped "transient" value itself, which the closed `toolCallingVerification.status`
      // vocabulary does not even admit.
      expect(requiredCapability(requiredGatewayConfig(deps), "chat-model")).toMatchObject({
        toolCalling: false,
        toolCallingVerification: { status: "unverified", probe: "gateway-tool-calling-v1" },
      });
    } finally {
      deps.store.close();
    }
  });

  // A temporarily unreachable chat deployment is saved with an "unverified" tool-calling proof. The
  // probe path logs every conclusion it reaches; this one must leave the same line, or the log
  // cannot say why a deployment that was just set up refuses tools.
  it("records the unverified tool-calling status a temporary chat admission persists", async () => {
    const uiDir = await tempDir("keiko-gw-activity-transient-ui-");
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: await tempDir("keiko-gw-activity-transient-ev-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(uiDir, "keiko-ui.db"),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: () =>
        Promise.reject(Object.assign(new Error("provider unavailable"), { code: "ETIMEDOUT" })),
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const result = await handleGatewaySetup(
        ctx(
          {
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "test-token",
            deploymentNames: ["temporarily-offline"],
          },
          "corr-temporary-admission",
        ),
        deps,
      );

      expect(result.status).toBe(200);
      const proof = requiredCapability(
        requiredGatewayConfig(deps),
        "temporarily-offline",
      ).toolCallingVerification;
      expect(proof?.status).toBe("unverified");
      expect(
        sink.events.filter((event) => event.op === "gateway.tool-calling.verification"),
      ).toMatchObject([
        {
          category: "gateway",
          correlationId: "corr-temporary-admission",
          status: 503,
          errorKind: "unavailable",
          extra: {
            verificationStatus: "unverified",
            configurationFingerprint: proof?.configurationFingerprint,
          },
        },
      ]);
    } finally {
      deps.store.close();
    }
  });
});

describe("gateway setup embedding spend ceiling", () => {
  it("reserves every embedding retry before dispatching it", async () => {
    const stateDir = await tempDir("keiko-gw-embedding-budget-");
    const provider: ModelProviderConfig = {
      modelId: "text-embedding-budgeted",
      baseUrl: "https://llm-gateway.example.com/v1",
      apiKey: "example-secret-token",
      timeoutMs: 30_000,
      maxRetries: 0,
      retryBaseDelayMs: 0,
    };
    const config: GatewayConfig = {
      providers: [provider],
      capabilities: [
        {
          id: provider.modelId,
          kind: "embedding",
          contextWindow: 100,
          maxOutputTokens: 0,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          workflowEligible: false,
          costClass: "low",
          latencyClass: "fast",
          throughputHint: "test embedding deployment",
          preferredUseCases: ["Embeddings"],
          knownLimitations: [],
          pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    };
    const originalFetch = globalThis.fetch;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "temporarily unavailable" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
      ),
    ) as typeof fetch;
    globalThis.fetch = fetchImpl;
    try {
      const accepted = await defaultGatewayEmbeddingProbe(
        config,
        [provider.modelId],
        {
          ...MOCK_FETCH_EGRESS_ENV,
          [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "0.0001",
          [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(stateDir, "spend.json"),
        },
        "setup-embedding-budget-correlation",
      );

      expect(accepted).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

function expectLiteLlmCounter(config: GatewayConfig | undefined): void {
  expect(config?.providers).toContainEqual(
    expect.objectContaining({ modelId: "litellm-chat-large", tokenCounter: "litellm" }),
  );
}

function explicitLiteLlmDeploymentFields(explicit: boolean): Record<string, unknown> {
  return explicit
    ? {
        deploymentNames: [
          "litellm-chat-large",
          "litellm-vision-chat",
          "litellm-unknown-mode",
          "litellm-embedding",
        ],
        imageInputModelIds: ["litellm-vision-chat"],
      }
    : {};
}

it("bounds discovery evidence by selected aliases instead of raw replica count", () => {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  try {
    const replicas = Array.from({ length: 2_000 }, () => ({
      model_name: "replicated-chat",
      model_info: { mode: "chat" },
    }));
    parseModelDiscovery({ data: replicas }, "bounded-discovery");
    const events = sink.events.filter(
      (event) => event.op === "gateway.discovery.alias-intersection",
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.extra).toMatchObject({
      deploymentCount: replicas.length,
      undeclaredLimit: true,
    });
  } finally {
    resetServerLogger();
  }
});

const MODEL_GEOMETRY_MATRIX = [
  [4_096, 256],
  [8_192, 512],
  [16_384, 1_024],
  [24_576, 2_048],
  [32_768, 4_096],
  [48_000, 6_000],
  [64_000, 8_000],
  [96_000, 12_000],
  [128_000, 16_000],
  [160_000, 20_000],
  [200_000, 24_000],
  [256_000, 32_000],
  [500_000, 48_000],
  [1_000_000, 64_000],
  [2_000_000, 128_000],
] as const;

function matrixDiscovery(): ReturnType<typeof parseModelDiscovery> {
  return parseModelDiscovery({
    data: [
      ...MODEL_GEOMETRY_MATRIX.map(([window, output], index) => ({
        model_name: `matrix-alias-${String(index)}`,
        model_info: {
          mode: "chat",
          context_window: window,
          max_input_tokens: Math.floor(window / 2),
          max_output_tokens: output,
        },
      })),
      { model_name: "matrix-unknown", model_info: { mode: "chat" } },
    ],
  });
}

function assertSelectedModelGeometry(deps: UiHandlerDeps, chatId: string, index: number): void {
  const row = MODEL_GEOMETRY_MATRIX[index];
  if (row === undefined) throw new Error("Missing matrix model geometry");
  const modelId = `matrix-alias-${String(index)}`;
  const capability = requiredCapability(requiredGatewayConfig(deps), modelId);
  const expected = deriveContextProfileFromCapability(capability);
  expect(capability.contextWindow).toBe(row[0]);
  expect(capability.maxOutputTokens).toBe(row[1]);
  expect(capability.maxInputTokens).toBe(Math.floor(row[0] / 2));
  expect(currentContextProfileForModel(deps, modelId)).toEqual(expected);
  expect(modelWindowAwareBudget(deps, modelId)).toMatchObject({
    modelInputTokensMax: expected.effectiveInputBudget,
    modelOutputTokensMax: expected.reservedOutputTokens,
  });
  const status = readChatContextStatus(deps, chatId, modelId);
  expect(status).toMatchObject({
    modelId,
    inputLimitTokens: Math.floor(row[0] / 2),
    contextWindowTokens: row[0],
    inputBudgetTokens: expected.effectiveInputBudget,
    reservedOutputTokens: expected.reservedOutputTokens,
    safetyMarginTokens: expected.safetyMarginTokens,
  });
  expect(status.segments?.reduce((sum, segment) => sum + segment.tokens, 0)).toBe(row[0]);
  expect(status.contextWindowAssumed).toBeUndefined();
}

describe("model-specific LiteLLM conversation geometry", () => {
  it.each([false, true])(
    "intersects independent input and total limits for alias replicas, reversed=%s",
    (reversed) => {
      const replicas = [
        {
          model_name: "replicated-alias",
          model_info: {
            mode: "chat",
            context_window: 128_000,
            max_input_tokens: 96_000,
            max_output_tokens: 16_000,
          },
        },
        {
          model_name: "replicated-alias",
          model_info: {
            mode: "chat",
            context_window: 64_000,
            max_input_tokens: 16_000,
            max_output_tokens: 8_000,
          },
        },
      ];
      const discovered = parseModelDiscovery({
        data: reversed ? [...replicas].reverse() : replicas,
      });
      expect(discovered.modelMetadata?.["replicated-alias"]).toMatchObject({
        contextWindow: 64_000,
        maxInputTokens: 16_000,
        maxOutputTokens: 8_000,
      });
    },
  );

  it("carries fifteen distinct aliases through discovery, persisted setup, budgets and context status", async () => {
    const directory = await tempDir("keiko-model-matrix-");
    const discovered = matrixDiscovery();
    const deps = buildUiHandlerDeps({
      configPath: join(directory, "keiko.config.json"),
      evidenceDir: await tempDir("keiko-model-matrix-evidence-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(directory, "ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(discovered),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
      gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
    });
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://matrix.example.invalid/v1", apiKey: "synthetic-matrix-key" }),
      deps,
    );
    expect(result.status).toBe(200);
    deps.store.createProject(directory, "Model matrix");
    const chatId = deps.store.createChat(directory, "Model matrix", "matrix-alias-0").id;
    for (let index = 0; index < MODEL_GEOMETRY_MATRIX.length; index += 1)
      assertSelectedModelGeometry(deps, chatId, index);
    const unknown = readChatContextStatus(deps, chatId, "matrix-unknown");
    expect(unknown.contextWindowAssumed).toBe(true);
    expect(unknown.contextWindowTokens).toBe(
      deriveContextProfileFromCapability(
        requiredCapability(requiredGatewayConfig(deps), "matrix-unknown"),
      ).maxInputTokens,
    );
    deps.store.close();
  });
});

function selectedDeploymentMetadata(): ReturnType<typeof parseModelDiscovery> {
  return parseModelDiscovery({
    data: [
      {
        model_name: "selected-small",
        model_info: {
          mode: "chat",
          context_window: 4_096,
          max_input_tokens: 3_000,
          max_output_tokens: 512,
        },
      },
      {
        model_name: "selected-large",
        model_info: { mode: "chat", context_window: 128_000, max_output_tokens: 8_000 },
      },
      { model_name: "not-selected", model_info: { mode: "chat", context_window: 1_000_000 } },
    ],
  });
}

function seedSelectedDeployments(deps: UiHandlerDeps, removedVision: boolean): void {
  const store = deps.gatewayConfig;
  if (store === undefined) throw new TypeError("Missing fixture gateway store");
  const ids = ["selected-small", "selected-large", ...(removedVision ? ["old-vision"] : [])];
  const raw = {
    providers: ids.map((modelId) => ({
      modelId,
      baseUrl: "https://previous.example.invalid/v1",
      apiKey: "synthetic-previous-key",
      capability: {
        ...createDefaultChatCapability(modelId),
        supportsImageInput: modelId === "old-vision",
        contextWindowAssumed: true,
      },
    })),
  };
  store.set(parseGatewayConfig(raw), true);
  writeFileSync(store.storagePath, JSON.stringify(raw), "utf8");
}

function expectSelectedDeploymentMetadata(deps: UiHandlerDeps): void {
  const config = requiredGatewayConfig(deps);
  expect(config.providers.map((provider) => provider.modelId)).toEqual([
    "selected-small",
    "selected-large",
  ]);
  const small = requiredCapability(config, "selected-small");
  expect(small).toMatchObject({
    contextWindow: 4_096,
    maxInputTokens: 3_000,
    maxOutputTokens: 512,
  });
  expect(small.contextWindowAssumed).toBeUndefined();
  expect(requiredCapability(config, "selected-large").contextWindow).toBe(128_000);
  const profile = deriveContextProfileFromCapability(small);
  expect(modelWindowAwareBudget(deps, "selected-small")).toMatchObject({
    modelInputTokensMax: profile.effectiveInputBudget,
    modelOutputTokensMax: profile.reservedOutputTokens,
  });
  expect(config.capabilities?.every((capability) => !capability.supportsImageInput)).toBe(true);
  const persisted = JSON.parse(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")) as {
    readonly providers?: readonly {
      readonly modelId: string;
      readonly capability?: ModelCapability;
    }[];
  };
  expect(
    persisted.providers?.find((provider) => provider.modelId === "selected-small")?.capability,
  ).toMatchObject({ contextWindow: 4_096, maxInputTokens: 3_000, maxOutputTokens: 512 });
}

describe("selected deployment discovery metadata", () => {
  it("keeps a named rerank declaration from a metadata inventory with no listed chat model", async () => {
    const deps = await metadataResponsivenessDeps();
    const modelId = "house-quality";
    const fetchImpl = vi.fn<typeof fetch>((url) => {
      expect(fetchInputUrl(url)).toMatch(/\/model\/info$/u);
      return Promise.resolve(
        Response.json({ data: [{ model_name: modelId, model_info: { mode: "rerank" } }] }),
      );
    });
    Object.assign(deps, {
      gatewayModelDiscovery: undefined,
      rerankRequest: (request: LiteLLMRerankRequest): Promise<RerankOutcome> =>
        Promise.resolve({
          ok: true,
          value: {
            modelId: request.modelId,
            results: request.documents
              .map((text, index) => ({ index, relevanceScore: text === request.query ? 0.9 : 0.1 }))
              .sort((left, right) => right.relevanceScore - left.relevanceScore),
          },
        }),
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://selected.example.invalid/v1",
          apiKey: "synthetic-selected-key",
          deploymentNames: ["selected-small", modelId],
        }),
        deps,
      );

      expect(result.status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledOnce();
      const config = requiredGatewayConfig(deps);
      expect(config.reranker?.modelId).toBe(modelId);
      expect(config.providers.map((provider) => provider.modelId)).toEqual(["selected-small"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each(["missing", "different-role"] as const)(
    "records a body-free explicit selection when metadata is %s",
    async (state) => {
      const deps = await metadataResponsivenessDeps();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      Object.assign(deps, {
        gatewayModelDiscovery: () =>
          Promise.resolve(
            parseModelDiscovery({
              data: [
                {
                  model_name: state === "missing" ? "not-selected" : "selected-small",
                  model_info: { mode: "embedding", context_window: 32_768 },
                },
              ],
            }),
          ),
      });
      try {
        expect((await handleGatewaySetup(selectedMetadataContext(), deps)).status).toBe(200);
        const events = sink.events.filter(
          (event) => event.op === "gateway.setup.metadata.resolved",
        );
        expect(events).toHaveLength(1);
        expect(events[0]?.extra).toMatchObject({
          selectedModelCount: 1,
          metadataEnrichedModelCount: 0,
          roleMismatchModelCount: state === "different-role" ? 1 : 0,
          notDiscoveredModelCount: state === "missing" ? 1 : 0,
        });
        expect(JSON.stringify(events)).not.toContain("selected-small");
        expect(JSON.stringify(events)).not.toContain("selected.example.invalid");
      } finally {
        resetServerLogger();
      }
    },
  );

  it("reports discovery truncation before projecting explicitly selected deployment metadata", async () => {
    const deps = await metadataResponsivenessDeps();
    const diagnostics: ServerDiagnosticRecord[] = [];
    Object.assign(deps, {
      gatewayModelDiscovery: () =>
        Promise.resolve(
          parseModelDiscovery({
            data: [
              ...Array.from({ length: MAX_DISCOVERED_MODELS }, (_unused, index) => ({
                model_name: `other-chat-${String(index)}`,
                model_info: { mode: "chat", context_window: 16_000 },
              })),
              { model_name: "selected-small", model_info: { mode: "chat", context_window: 4_096 } },
            ],
          }),
        ),
      diagnostics: {
        record: (record: ServerDiagnosticRecord): void => {
          diagnostics.push(record);
        },
      },
    });
    const result = await handleGatewaySetup(selectedMetadataContext(), deps);
    expect(result.status).toBe(200);
    expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toEqual([
      "selected-small",
    ]);
    expect(diagnostics.filter((record) => record.code === "GATEWAY_DISCOVERY_TRUNCATED")).toEqual([
      expect.objectContaining({ retainedModelCount: MAX_DISCOVERED_MODELS }),
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("other-chat-");
    expect(JSON.stringify(diagnostics)).not.toContain("selected.example.invalid");
  });

  it("enriches explicitly selected embedding geometry without adding discovered deployments", async () => {
    const deps = await metadataResponsivenessDeps();
    Object.assign(deps, {
      gatewayModelDiscovery: () =>
        Promise.resolve(
          parseModelDiscovery({
            data: [
              { model_name: "selected-small", model_info: { mode: "chat", context_window: 4_096 } },
              {
                model_name: "selected-vectorizer",
                model_info: { mode: "embedding", context_window: 32_768 },
              },
              {
                model_name: "not-selected",
                model_info: { mode: "embedding", context_window: 128_000 },
              },
            ],
          }),
        ),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
    });
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://selected.example.invalid/v1",
        apiKey: "synthetic-selected-key",
        deploymentNames: ["selected-small", "selected-vectorizer"],
        embeddingModelIds: ["selected-vectorizer"],
      }),
      deps,
    );
    expect(result.status).toBe(200);
    const config = requiredGatewayConfig(deps);
    expect(config.providers.map((provider) => provider.modelId)).toEqual([
      "selected-small",
      "selected-vectorizer",
    ]);
    expect(requiredCapability(config, "selected-vectorizer")).toMatchObject({
      kind: "embedding",
      contextWindow: 32_768,
    });
    expect(requiredCapability(config, "selected-vectorizer").contextWindowAssumed).not.toBe(true);
  });

  it.each(["reported", "unavailable", "model-list", "no-limits"] as const)(
    "refreshes an omitted input ceiling only when selected metadata is %s",
    async (state) => {
      const directory = await tempDir("keiko-refresh-input-ceiling-");
      let first = true;
      const deps = buildUiHandlerDeps({
        configPath: join(directory, "keiko.config.json"),
        evidenceDir: await tempDir("keiko-refresh-input-evidence-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(directory, "ui.db"),
        gatewayModelDiscovery: () => {
          if (!first && state === "unavailable") return Promise.reject(new Error("No discovery"));
          if (!first && state === "model-list") {
            return Promise.resolve(parseModelDiscovery({ data: [{ id: "selected-small" }] }));
          }
          if (!first && state === "no-limits") {
            return Promise.resolve(
              parseModelDiscovery({
                data: [
                  {
                    model_name: "selected-small",
                    model_info: { mode: "chat" },
                  },
                ],
              }),
            );
          }
          return Promise.resolve(
            parseModelDiscovery({
              data: [
                {
                  model_name: "selected-small",
                  model_info: {
                    mode: "chat",
                    context_window: 128_000,
                    max_output_tokens: 8_000,
                    ...(first ? { max_input_tokens: 16_000 } : {}),
                  },
                },
              ],
            }),
          );
        },
        gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
      });
      const body = {
        baseUrl: "https://selected.example.invalid/v1",
        apiKey: "synthetic-selected-key",
        deploymentNames: ["selected-small"],
      };
      expect((await handleGatewaySetup(ctx(body), deps)).status).toBe(200);
      expect(requiredCapability(requiredGatewayConfig(deps), "selected-small").maxInputTokens).toBe(
        16_000,
      );
      first = false;
      expect((await handleGatewaySetup(ctx(body), deps)).status).toBe(200);
      const capability = requiredCapability(requiredGatewayConfig(deps), "selected-small");
      expect(capability.maxInputTokens).toBe(state === "reported" ? undefined : 16_000);
      expect(capability.contextWindow).toBe(128_000);
    },
  );

  it.each(["explicit", "preserved", "replacement"] as const)(
    "persists discovered model geometry without widening %s deployment selection",
    async (selection) => {
      const directory = await tempDir("keiko-selected-metadata-");
      const discovery = vi.fn(() => Promise.resolve(selectedDeploymentMetadata()));
      const deps = buildUiHandlerDeps({
        configPath: join(directory, "keiko.config.json"),
        evidenceDir: await tempDir("keiko-selected-metadata-evidence-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(directory, "ui.db"),
        gatewayModelDiscovery: discovery,
        gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
      });
      if (selection !== "explicit") seedSelectedDeployments(deps, selection === "replacement");
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://selected.example.invalid/v1",
          apiKey: "synthetic-selected-key",
          preserveExisting: selection !== "explicit",
          deploymentNames: selection === "preserved" ? [] : ["selected-small", "selected-large"],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expectSelectedDeploymentMetadata(deps);
      expect(discovery).toHaveBeenCalledOnce();
    },
  );

  it.each(["unavailable", "legacy", "different-role"] as const)(
    "keeps explicit deployment ownership when discovery is %s",
    async (discoveryState) => {
      const directory = await tempDir("keiko-selected-metadata-control-");
      const deps = buildUiHandlerDeps({
        configPath: join(directory, "keiko.config.json"),
        evidenceDir: await tempDir("keiko-selected-metadata-control-evidence-"),
        env: { ...VAULT_ENV },
        uiDbPath: join(directory, "ui.db"),
        gatewayModelDiscovery: () => {
          if (discoveryState === "unavailable") return Promise.reject(new Error("No discovery"));
          if (discoveryState === "legacy") return Promise.resolve(["not-selected"]);
          return Promise.resolve(
            parseModelDiscovery({
              data: [{ model_name: "selected-small", model_info: { mode: "embedding" } }],
            }),
          );
        },
        gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
      });
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://selected.example.invalid/v1",
          apiKey: "synthetic-selected-key",
          deploymentNames: ["selected-small"],
        }),
        deps,
      );
      expect(result.status).toBe(200);
      const config = requiredGatewayConfig(deps);
      expect(config.providers.map((provider) => provider.modelId)).toEqual(["selected-small"]);
      expect(requiredCapability(config, "selected-small")).toMatchObject({
        kind: "chat",
        contextWindowAssumed: true,
        maxOutputTokens: 0,
      });
    },
  );

  it("still rejects an explicitly asserted image model omitted from replacement deployments", async () => {
    const directory = await tempDir("keiko-selected-metadata-image-guard-");
    const deps = buildUiHandlerDeps({
      configPath: join(directory, "keiko.config.json"),
      evidenceDir: await tempDir("keiko-selected-metadata-image-evidence-"),
      env: { ...VAULT_ENV },
      uiDbPath: join(directory, "ui.db"),
      gatewayModelDiscovery: () => Promise.resolve(selectedDeploymentMetadata()),
      gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
    });
    seedSelectedDeployments(deps, true);
    const before = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
    const result = await handleGatewaySetup(
      ctx({
        baseUrl: "https://selected.example.invalid/v1",
        apiKey: "synthetic-selected-key",
        preserveExisting: true,
        deploymentNames: ["selected-small", "selected-large"],
        imageInputModelIds: ["old-vision"],
      }),
      deps,
    );
    expect(result.status).toBe(502);
    expect(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")).toBe(before);
    expect(requiredCapability(requiredGatewayConfig(deps), "old-vision").supportsImageInput).toBe(
      true,
    );
  });
});

async function metadataResponsivenessDeps(): Promise<UiHandlerDeps> {
  const directory = await tempDir("keiko-metadata-responsiveness-");
  return buildUiHandlerDeps({
    configPath: join(directory, "keiko.config.json"),
    evidenceDir: await tempDir("keiko-metadata-responsiveness-evidence-"),
    env: { ...MOCK_FETCH_EGRESS_ENV },
    uiDbPath: join(directory, "ui.db"),
    gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
  });
}

function selectedMetadataContext(): RouteContext {
  return ctx({
    baseUrl: "https://selected.example.invalid/v1",
    apiKey: "synthetic-selected-key",
    deploymentNames: ["selected-small"],
  });
}

function expectFailureMetadataCounts(
  sink: ReturnType<typeof createBufferedServerLogSink>,
  selectedModelCount: number | undefined,
): void {
  const events = sink.events.filter((event) => event.op === "gateway.setup.metadata.resolved");
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error("Expected a metadata outcome.");
  if (selectedModelCount === undefined)
    expect(event.extra).not.toHaveProperty("selectedModelCount");
  else expect(event.extra).toMatchObject({ selectedModelCount });
  expect(event.extra).not.toHaveProperty("metadataEnrichedModelCount");
  expect(event.extra).not.toHaveProperty("roleMismatchModelCount");
  expect(event.extra).not.toHaveProperty("notDiscoveredModelCount");
  expectActivityLogProof("gateway.setup.metadata.resolved.line", formatActivityLogProofLine(event));
}

function metadataContextForSelection(explicitSelection: boolean): RouteContext {
  return explicitSelection
    ? selectedMetadataContext()
    : ctx({ baseUrl: "https://selected.example.invalid/v1", apiKey: "synthetic-selected-key" });
}

function metadataAbortTimers(): void {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException("Timed out", "TimeoutError"));
    }, milliseconds);
    return controller.signal;
  });
}

function selectedMetadataResponse(): Response {
  return new Response(
    JSON.stringify({
      data: [
        {
          model_name: "selected-small",
          model_info: {
            mode: "chat",
            max_input_tokens: 32_768,
            max_output_tokens: 4_096,
          },
        },
      ],
    }),
    { headers: { "content-type": "application/json" } },
  );
}

function slowMetadataResponse(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      clearTimeout(timer);
      const cause: unknown = signal?.reason;
      reject(cause instanceof Error ? cause : new Error("Metadata request aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(selectedMetadataResponse());
    }, 14_000);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

describe("selected metadata responsiveness", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetServerLogger();
  });
  it.each(["removed-metadata", "new-runtime-model"] as const)(
    "uses the current key-scoped model list during fresh onboarding: %s",
    async (scenario) => {
      const deps = await metadataResponsivenessDeps();
      expect(currentGatewayConfig(deps)).toBeUndefined();
      Object.assign(deps, { gatewayModelDiscovery: undefined });
      const runtimeIds =
        scenario === "new-runtime-model" ? ["current-chat", "new-chat"] : ["current-chat"];
      const requested: string[] = [];
      vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]): Promise<Response> => {
        const endpoint = new URL(fetchInputUrl(url)).pathname;
        requested.push(endpoint);
        if (endpoint.endsWith("/models"))
          return Promise.resolve(Response.json({ data: runtimeIds.map((id) => ({ id })) }));
        return Promise.resolve(
          Response.json({
            data: ["removed-chat", "current-chat"].map((model_name) => ({
              model_name,
              model_info: { mode: "chat", max_input_tokens: 32_768 },
            })),
          }),
        );
      });
      const result = await handleGatewaySetup(metadataContextForSelection(false), deps);
      expect(result.status).toBe(200);
      expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toEqual(
        runtimeIds,
      );
      expect(requested.filter((endpoint) => endpoint.endsWith("/models"))).toHaveLength(1);
      expect(requiredCapability(requiredGatewayConfig(deps), "current-chat").contextWindow).toBe(
        32_768,
      );
    },
  );

  it.each(["forbidden", "empty"] as const)(
    "does not replace the %s serving catalog with successful management metadata",
    async (scenario) => {
      const deps = await metadataResponsivenessDeps();
      Object.assign(deps, { gatewayModelDiscovery: undefined });
      const tested: string[] = [];
      Object.assign(deps, {
        gatewaySetupTester: (
          _config: unknown,
          ids: readonly string[],
        ): Promise<readonly string[]> => {
          tested.push(...ids);
          return Promise.resolve(ids);
        },
      });
      vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]): Promise<Response> => {
        if (fetchInputUrl(url).endsWith("/models"))
          return Promise.resolve(
            scenario === "forbidden"
              ? new Response(null, { status: 403 })
              : Response.json({ data: [] }),
          );
        return Promise.resolve(selectedMetadataResponse());
      });
      expect((await handleGatewaySetup(metadataContextForSelection(false), deps)).status).toBe(502);
      expect(currentGatewayConfig(deps)).toBeUndefined();
      expect(tested).toEqual([]);
    },
  );

  it("retains declared geometry from a management route responding after fourteen seconds", async () => {
    const deps = await metadataResponsivenessDeps();
    Object.assign(deps, { gatewayModelDiscovery: undefined });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    vi.useFakeTimers();
    metadataAbortTimers();
    // Setup reads the management route before it saves the configuration. The save starts the
    // background catalog refresh on the same handler graph, which reads the route again under the
    // next configuration generation, so each request is attributed to the generation it ran under.
    const metadataGenerations: number[] = [];
    const fetcher = vi.fn((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!fetchInputUrl(url).endsWith("/model/info"))
        return Promise.resolve(new Response(null, { status: 404 }));
      metadataGenerations.push(deps.gatewayConfig?.generation() ?? -1);
      return slowMetadataResponse(init?.signal);
    });
    vi.stubGlobal("fetch", fetcher);
    const setupGeneration = deps.gatewayConfig?.generation() ?? -1;
    const setup = handleGatewaySetup(selectedMetadataContext(), deps);
    await vi.advanceTimersByTimeAsync(14_000);
    expect((await setup).status).toBe(200);
    expect(requiredCapability(requiredGatewayConfig(deps), "selected-small")).toMatchObject({
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
    });
    // Exactly one request belongs to setup; any other is the refresh the save started.
    const savedGeneration = deps.gatewayConfig?.generation() ?? -1;
    expect(savedGeneration).toBeGreaterThan(setupGeneration);
    const [setupRequest, ...refreshRequests] = metadataGenerations;
    expect(setupRequest).toBe(setupGeneration);
    expect(refreshRequests).toEqual(refreshRequests.map(() => savedGeneration));
    const event = sink.events.find((entry) => entry.op === "gateway.setup.metadata.resolved");
    expect(event?.extra).toMatchObject({
      outcome: "available",
      discoverySource: "model-info",
      modelInfoOutcome: "available",
      modelGroupInfoOutcome: "not-attempted",
      modelListOutcome: "not-attempted",
    });
    expectActivityLogProof(
      "gateway.setup.metadata.resolved.line",
      formatActivityLogProofLine(event ?? {}),
    );
  });

  it.each(["http-error", "transport-error", "unusable", "invalid-json"] as const)(
    "retains the %s management outcome when a fallback supplies metadata",
    async (outcome) => {
      const deps = await metadataResponsivenessDeps();
      Object.assign(deps, { gatewayModelDiscovery: undefined });
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      vi.stubGlobal(
        "fetch",
        vi.fn((url: Parameters<typeof fetch>[0]) => {
          if (!fetchInputUrl(url).endsWith("/model/info"))
            return Promise.resolve(selectedMetadataResponse());
          if (outcome === "transport-error")
            return Promise.reject(new TypeError("Private transport cause"));
          return Promise.resolve(
            outcome === "http-error"
              ? new Response(null, { status: 503 })
              : new Response(
                  outcome === "invalid-json" ? "not-json" : JSON.stringify({ data: [] }),
                  {
                    headers: { "content-type": "application/json" },
                  },
                ),
          );
        }),
      );
      const context = { ...selectedMetadataContext(), correlationId: "metadata-fallback" };
      expect((await handleGatewaySetup(context, deps)).status).toBe(200);
      const event = sink.events.find((entry) => entry.op === "gateway.setup.metadata.resolved");
      expect(event).toMatchObject({
        correlationId: "metadata-fallback",
        extra: {
          outcome: "available",
          discoverySource: "model-group-info",
          modelInfoOutcome: outcome === "invalid-json" ? "unusable" : outcome,
          modelGroupInfoOutcome: "available",
          modelListOutcome: "not-attempted",
        },
      });
      expectActivityLogProof(
        "gateway.setup.metadata.resolved.line",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(JSON.stringify(event)).not.toContain("Private transport cause");
    },
  );

  it.each(["empty", "unsupported"] as const)(
    "classifies an answered but %s discovery as validation failure",
    async (failure) => {
      const deps = await metadataResponsivenessDeps();
      Object.assign(deps, { gatewayModelDiscovery: undefined });
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const data =
        failure === "empty"
          ? []
          : [{ model_name: "private-image-model", model_info: { mode: "image_generation" } }];
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({ data }), {
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );
      const context = selectedMetadataContext();
      expect(
        (await handleGatewaySetup({ ...context, correlationId: "metadata-unusable" }, deps)).status,
      ).toBe(200);
      const event = sink.events.find((entry) => entry.op === "gateway.setup.metadata.resolved");
      expect(event).toMatchObject({
        correlationId: "metadata-unusable",
        errorKind: "validation-failed",
        extra: { outcome: "unavailable", selectedModelCount: 1 },
      });
      expectFailureMetadataCounts(sink, 1);
      expect(event?.status).toBeUndefined();
      expect(event?.extra).not.toHaveProperty("httpStatus");
      expect(JSON.stringify(event)).not.toMatch(
        /private-image-model|synthetic-selected-key|selected\.example\.invalid/,
      );
    },
  );

  it.each(["timeout", "transport"] as const)(
    "records closed metadata failure context for %s",
    async (failure) => {
      const deps = await metadataResponsivenessDeps();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const cause =
        failure === "timeout"
          ? new DOMException("private-cause", "TimeoutError")
          : new Error("private-cause");
      Object.assign(deps, { gatewayModelDiscovery: () => Promise.reject(cause) });
      try {
        expect((await handleGatewaySetup(selectedMetadataContext(), deps)).status).toBe(200);
        const event = sink.events.find((entry) => entry.op === "gateway.setup.metadata.resolved");
        expect(event).toMatchObject({
          errorKind: failure === "timeout" ? "timeout" : "unavailable",
          extra: { outcome: "unavailable", selectedModelCount: 1 },
        });
        expectFailureMetadataCounts(sink, 1);
        expect(event?.status).toBeUndefined();
        expectActivityLogProof(
          "gateway.setup.metadata.resolved.line",
          formatActivityLogProofLine(event ?? {}),
        );
        expect(JSON.stringify(event)).not.toContain("private-cause");
      } finally {
        resetServerLogger();
      }
    },
  );

  it.each([
    [401, "permission-denied"],
    [404, "unavailable"],
    [429, "rate-limited"],
  ] as const)(
    "records closed metadata failure context for HTTP %s without raw response text",
    async (httpStatus, errorKind) => {
      const deps = await metadataResponsivenessDeps();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      Object.assign(deps, {
        gatewayModelDiscovery: () =>
          Promise.reject(Object.assign(new Error("synthetic-private-response"), { httpStatus })),
      });
      try {
        expect((await handleGatewaySetup(selectedMetadataContext(), deps)).status).toBe(200);
        const event = sink.events.find((entry) => entry.op === "gateway.setup.metadata.resolved");
        expect(event).toMatchObject({
          errorKind,
          extra: { outcome: "unavailable", selectedModelCount: 1, httpStatus },
        });
        expect(event?.status).toBeUndefined();
        expectFailureMetadataCounts(sink, 1);
        expectActivityLogProof(
          "gateway.setup.metadata.resolved.line",
          formatActivityLogProofLine(event ?? {}),
        );
        expect(JSON.stringify(event)).not.toContain("synthetic-private-response");
      } finally {
        resetServerLogger();
      }
    },
  );

  it("falls back to the healthy model list within the shared budget after management routes hang", async () => {
    const deps = await metadataResponsivenessDeps();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    Object.assign(deps, { gatewayModelDiscovery: undefined });
    vi.useFakeTimers();
    metadataAbortTimers();
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const endpoint = fetchInputUrl(url);
        requests.push(endpoint);
        if (endpoint.endsWith("/models")) {
          return Promise.resolve(
            new Response(JSON.stringify({ data: [{ id: "selected-small" }] }), {
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Timed out", "TimeoutError"));
            },
            { once: true },
          );
        });
      }),
    );
    const setup = handleGatewaySetup(
      ctx({
        baseUrl: "https://selected.example.invalid/v1",
        apiKey: "synthetic-selected-key",
      }),
      deps,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await setup).status).toBe(200);
    expect(requests.some((endpoint) => endpoint.endsWith("/models"))).toBe(true);
    const event = sink.events.find((entry) => entry.op === "gateway.setup.metadata.resolved");
    expect(event?.extra).toMatchObject({
      outcome: "available",
      discoverySource: "model-list",
      modelInfoOutcome: "timeout",
      modelGroupInfoOutcome: "timeout",
      modelListOutcome: "available",
    });
    expectActivityLogProof(
      "gateway.setup.metadata.resolved.line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(currentGatewayConfig(deps)?.providers.map((provider) => provider.modelId)).toEqual([
      "selected-small",
    ]);
  });

  it("spends the existing discovery timeout once before probing explicit deployments", async () => {
    const deps = await metadataResponsivenessDeps();
    Object.assign(deps, { gatewayModelDiscovery: undefined });
    vi.useFakeTimers();
    metadataAbortTimers();
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        requests.push(fetchInputUrl(url));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Timed out", "TimeoutError"));
            },
            {
              once: true,
            },
          );
        });
      }),
    );
    const setup = handleGatewaySetup(selectedMetadataContext(), deps);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(currentGatewayConfig(deps)?.providers.map((provider) => provider.modelId)).toEqual([
      "selected-small",
    ]);
    expect(requests.map((endpoint) => new URL(endpoint).pathname)).toEqual([
      "/v1/model/info",
      "/v1/model_group/info",
      "/v1/models",
    ]);
    expect((await setup).status).toBe(200);
  });

  it.each([true, false])(
    "does not swallow a programming failure or fabricate discovery counts (explicit=%s)",
    async (explicitSelection) => {
      const deps = await metadataResponsivenessDeps();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      Object.assign(deps, {
        gatewayModelDiscovery: () =>
          Promise.reject(
            new TypeError("Synthetic defect", {
              cause: new RangeError("Private nested cause"),
            }),
          ),
      });
      const context = metadataContextForSelection(explicitSelection);
      expect((await handleGatewaySetup(context, deps)).status).toBe(502);
      expect(currentGatewayConfig(deps)).toBeUndefined();
      expectFailureMetadataCounts(sink, explicitSelection ? 1 : undefined);
      expect(
        sink.events.find((event) => event.op === "gateway.setup.metadata.resolved"),
      ).toMatchObject({
        errorKind: "internal",
        extra: {
          outcome: "failed",
          causeChain: ["RangeError"],
        },
      });
      const event = sink.events.find((entry) => entry.op === "gateway.setup.metadata.resolved");
      expect(event?.extra?.frames).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^packages\/keiko-server\/src\/gateway-setup\.test\.ts:\d+:\d+$/),
        ]),
      );
      expect(JSON.stringify(sink.events)).not.toContain("Private nested cause");
      expect(JSON.stringify(sink.events)).not.toContain("Synthetic defect");
      expect(JSON.stringify(sink.events)).not.toContain("synthetic-selected-key");
      expect(JSON.stringify(sink.events)).not.toContain("selected.example.invalid");
    },
  );

  it.each([true, false])(
    "does not start probes, persist or fabricate counts after client disconnect (explicit=%s)",
    async (explicitSelection) => {
      const deps = await metadataResponsivenessDeps();
      const diagnostics: ServerDiagnosticRecord[] = [];
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      let started: (() => void) | undefined;
      const discoveryStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const probe = vi.fn((_config: GatewayConfig, ids: readonly string[]) => Promise.resolve(ids));
      Object.assign(deps, {
        gatewaySetupTester: probe,
        diagnostics: {
          record: (record: ServerDiagnosticRecord): void => {
            diagnostics.push(record);
          },
        },
        gatewayModelDiscovery: () => {
          started?.();
          return new Promise<readonly string[]>(() => undefined);
        },
      });
      const context = metadataContextForSelection(explicitSelection);
      const setup = handleGatewaySetup(context, deps);
      await discoveryStarted;
      context.res.emit("close");
      expect((await setup).status).toBe(502);
      expect(probe).not.toHaveBeenCalled();
      expect(
        diagnostics.filter((record) => record.source === "gateway.setup.provider-verify"),
      ).toHaveLength(0);
      expect(
        sink.events.find((event) => event.op === "gateway.setup.metadata.resolved")?.extra?.outcome,
      ).toBe("cancelled");
      expectFailureMetadataCounts(sink, explicitSelection ? 1 : undefined);
      expect(
        sink.events.find((event) => event.op === "gateway.setup.metadata.resolved"),
      ).toMatchObject({ errorKind: "cancelled" });
      expect(JSON.stringify(sink.events)).not.toContain("synthetic-selected-key");
      expect(JSON.stringify(sink.events)).not.toContain("selected.example.invalid");
      expect(currentGatewayConfig(deps)).toBeUndefined();
      expect(context.res.listenerCount("close")).toBe(0);
    },
  );
});

it.each(["available", "unavailable", "failed"] as const)(
  "records a body-free selected metadata %s outcome",
  async (outcome) => {
    const deps = await metadataResponsivenessDeps();
    Object.assign(deps, {
      gatewayModelDiscovery: () => {
        if (outcome === "unavailable")
          return Promise.reject(new Error("Synthetic availability failure"));
        if (outcome === "failed")
          return Promise.reject(new TypeError("Synthetic programming failure"));
        return Promise.resolve(selectedDeploymentMetadata());
      },
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      await handleGatewaySetup(selectedMetadataContext(), deps);
      const events = sink.events.filter((event) => event.op === "gateway.setup.metadata.resolved");
      expect(events).toHaveLength(1);
      expect(events[0]?.extra).toMatchObject({
        outcome,
        completeness: "complete",
        loss: "none",
      });
      expect(typeof events[0]?.extra?.elapsedMs).toBe("number");
      expect(JSON.stringify(events)).not.toContain("synthetic-selected-key");
      expect(JSON.stringify(events)).not.toContain("selected.example.invalid");
      expect(JSON.stringify(events)).not.toContain("Synthetic programming failure");
      const event = events[0];
      if (event === undefined) throw new Error("Expected the metadata outcome event.");
      expectActivityLogProof(
        "gateway.setup.metadata.resolved.line",
        formatActivityLogProofLine(event),
      );
    } finally {
      resetServerLogger();
    }
  },
);

type SetupProbePhase = "smoke" | "format" | "tool" | "embedding";

function probePhaseOf(url: Parameters<typeof fetch>[0], init?: RequestInit): SetupProbePhase {
  if (fetchInputUrl(url).includes("/embeddings")) return "embedding";
  const body = typeof init?.body === "string" ? init.body : "";
  if (body.includes('"tools"')) return "tool";
  return body.includes("Reply with exactly: OK") ? "smoke" : "format";
}

function setupProbeReply(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      data: [{ embedding: [0.1, 0.2] }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

function pendingSetupProbe(phase: SetupProbePhase): {
  readonly fetch: typeof fetch;
  readonly ready: Promise<void>;
  readonly signals: AbortSignal[];
  readonly release: () => void;
} {
  const signals: AbortSignal[] = [];
  const releases: (() => void)[] = [];
  let released = false;
  let ready: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  return {
    signals,
    ready: started,
    release: (): void => {
      released = true;
      for (const release of releases) release();
    },
    fetch: (url, init): Promise<Response> => {
      if (released || probePhaseOf(url, init) !== phase) return Promise.resolve(setupProbeReply());
      return new Promise<Response>((resolve, reject) => {
        if (init?.signal === undefined || init.signal === null)
          throw new Error("Expected native fetch signal.");
        signals.push(init.signal);
        releases.push(() => {
          resolve(setupProbeReply());
        });
        init.signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Probe cancelled", "AbortError"));
          },
          { once: true },
        );
        if (signals.length >= (phase === "smoke" ? 4 : 1)) ready?.();
      });
    },
  };
}

describe("setup native probe cancellation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("bounds a format probe by its existing candidate deadline and preserves prior verified support", async () => {
    const deps = await metadataResponsivenessDeps();
    const stored = deps.gatewayConfig;
    if (stored === undefined) throw new TypeError("Expected gateway configuration store");
    const raw = {
      providers: [
        {
          modelId: "selected-small",
          baseUrl: "https://selected.example.invalid/v1",
          apiKey: "synthetic-selected-key",
          capability: {
            ...createDefaultChatCapability("selected-small"),
            contextWindow: 128_000,
            maxOutputTokens: 8_000,
            structuredOutput: true,
            supportsResponseFormat: true,
          },
        },
      ],
    };
    stored.set(parseGatewayConfig(raw), true);
    writeFileSync(stored.storagePath, JSON.stringify(raw), "utf8");
    Object.assign(deps, { gatewaySetupTester: undefined });
    vi.useFakeTimers();
    metadataAbortTimers();
    const pending = pendingSetupProbe("format");
    vi.stubGlobal("fetch", pending.fetch);
    const setup = handleGatewaySetup(
      ctx({
        baseUrl: "https://selected.example.invalid/v1",
        apiKey: "synthetic-selected-key",
        deploymentNames: ["selected-small"],
        preserveExisting: true,
      }),
      deps,
    );
    try {
      await pending.ready;
      await vi.advanceTimersByTimeAsync(
        candidateSmokeDeadlineMs(requiredGatewayConfig(deps), "selected-small"),
      );
      expect(pending.signals).toHaveLength(1);
      expect(pending.signals[0]?.aborted).toBe(true);
      expect((await setup).status).toBe(200);
      expect(
        requiredCapability(requiredGatewayConfig(deps), "selected-small").supportsResponseFormat,
      ).toBe(true);
    } finally {
      pending.release();
      await setup;
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it.each(["smoke", "format", "tool", "embedding"] as const)(
    "aborts in-flight %s probes without probing further or reporting a provider failure",
    async (phase) => {
      const deps = await metadataResponsivenessDeps();
      const diagnostics: ServerDiagnosticRecord[] = [];
      Object.assign(deps, {
        gatewaySetupTester: undefined,
        gatewayEmbeddingProbe: undefined,
        diagnostics: {
          record: (record: ServerDiagnosticRecord): void => {
            diagnostics.push(record);
          },
        },
      });
      const deploymentNames =
        phase === "smoke"
          ? Array.from({ length: 8 }, (_, index) => `cancel-chat-${String(index)}`)
          : ["cancel-chat"];
      if (phase === "embedding") deploymentNames.push("text-embedding-cancel");
      const context = ctx({
        baseUrl: "https://selected.example.invalid/v1",
        apiKey: "synthetic-selected-key",
        deploymentNames,
      });
      const pending = pendingSetupProbe(phase);
      vi.stubGlobal("fetch", pending.fetch);
      const setup = handleGatewaySetup(context, deps);
      try {
        await pending.ready;
        context.res.emit("close");
        expect(pending.signals.every((signal) => signal.aborted)).toBe(true);
        expect((await setup).status).toBe(502);
        expect(pending.signals).toHaveLength(phase === "smoke" ? 4 : 1);
        expect(
          diagnostics.filter((record) => record.source.startsWith("gateway.setup.")),
        ).toHaveLength(0);
        expect(currentGatewayConfig(deps)).toBeUndefined();
      } finally {
        pending.release();
        await setup;
      }
    },
  );
});

it("cancels the embedding retry wait before starting another attempt", async () => {
  const deps = await metadataResponsivenessDeps();
  Object.assign(deps, { gatewaySetupTester: undefined, gatewayEmbeddingProbe: undefined });
  vi.useFakeTimers();
  let embeddingRequests = 0;
  let settled = false;
  vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]): Promise<Response> => {
    if (fetchInputUrl(url).includes("/embeddings")) {
      embeddingRequests += 1;
      return Promise.resolve(new Response("{}", { status: 429 }));
    }
    return Promise.resolve(setupProbeReply());
  });
  const context = ctx({
    baseUrl: "https://selected.example.invalid/v1",
    apiKey: "synthetic-selected-key",
    deploymentNames: ["cancel-chat", "text-embedding-cancel"],
  });
  const setup = handleGatewaySetup(context, deps).then((result) => {
    settled = true;
    return result;
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(embeddingRequests).toBe(1);
    expect(settled).toBe(false);
    context.res.emit("close");
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(embeddingRequests).toBe(1);
    expect((await setup).status).toBe(502);
  } finally {
    await vi.advanceTimersByTimeAsync(500);
    await setup;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

describe("gateway catalog source persistence", () => {
  async function catalogSetupDeps(): Promise<UiHandlerDeps> {
    const directory = await tempDir("keiko-catalog-source-");
    return buildUiHandlerDeps({
      configPath: join(directory, "keiko.config.json"),
      evidenceDir: join(directory, "evidence"),
      uiDbPath: join(directory, "ui.db"),
      env: { ...VAULT_ENV },
      gatewayModelDiscovery: () =>
        Promise.resolve({
          modelIds: ["catalog-chat", "hidden-chat"],
          chatModelIds: ["catalog-chat", "hidden-chat"],
          embeddingModelIds: [],
        }),
      gatewaySetupTester: (_config, ids) => Promise.resolve(ids),
      gatewayEmbeddingProbe: PASSTHROUGH_EMBEDDING_PROBE,
    });
  }

  it.each([false, true])(
    "records actual submitted deployment origin explicit=%s",
    async (explicit) => {
      const deps = await catalogSetupDeps();
      const result = await handleGatewaySetup(
        ctx({
          baseUrl: "https://catalog.example.invalid/v1",
          apiKey: "synthetic-catalog-secret",
          ...(explicit ? { deploymentNames: ["catalog-chat"] } : {}),
        }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(requiredProvider(requiredGatewayConfig(deps), "catalog-chat").catalogOrigin).toBe(
        explicit ? "explicit" : "discovered",
      );
      const saved = readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8");
      expect(saved).toContain(`"catalogOrigin": "${explicit ? "explicit" : "discovered"}"`);
      await deps.dispose?.();
    },
  );

  it("does not invent origin during a legacy metadata-only save", async () => {
    const deps = await catalogSetupDeps();
    const legacy = parseGatewayConfig({
      providers: [
        {
          modelId: "catalog-chat",
          baseUrl: "https://catalog.example.invalid/v1",
          apiKey: "synthetic-catalog-secret",
          timeoutMs: 1000,
          maxRetries: 0,
          retryBaseDelayMs: 1,
        },
      ],
    });
    deps.gatewayConfig?.set(legacy, true);
    expect(
      (await handleGatewaySetup(ctx({ preserveExisting: true, imageInputModelIds: [] }), deps))
        .status,
    ).toBe(200);
    expect(
      requiredProvider(requiredGatewayConfig(deps), "catalog-chat").catalogOrigin,
    ).toBeUndefined();
    expect(readFileSync(deps.gatewayConfig?.storagePath ?? "", "utf8")).not.toContain(
      "catalogOrigin",
    );
    await deps.dispose?.();
  });

  it.each([false, true])(
    "consumes unrelated tool-only evidence on apply, chat evidence present=%s",
    async (withChatEvidence) => {
      const deps = await catalogSetupDeps();
      expect(
        (
          await handleGatewaySetup(
            ctx({
              baseUrl: "https://catalog.example.invalid/v1",
              apiKey: "synthetic-catalog-secret",
            }),
            deps,
          )
        ).status,
      ).toBe(200);
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new TypeError("Expected catalog owner.");
      const checkedAt = new Date().toISOString();
      holder.recordVerifiedCapability("catalog-chat", { toolCalling: true }, checkedAt);
      holder.recordVerifiedCapability(
        "hidden-chat",
        { toolCalling: true, ...(withChatEvidence ? { conversationReady: true } : {}) },
        checkedAt,
      );
      expect(
        (
          await handleApplyGatewayVerifiedCapabilities(
            { ...ctx({ fields: { toolCalling: true } }), params: { modelId: "catalog-chat" } },
            deps,
          )
        ).status,
      ).toBe(200);
      expect(holder.verifiedCapability("hidden-chat")?.fields.toolCalling).toBeUndefined();
      expect(
        (
          await handleApplyGatewayVerifiedCapabilities(
            { ...ctx({ fields: { toolCalling: true } }), params: { modelId: "hidden-chat" } },
            deps,
          )
        ).status,
      ).toBe(409);
      await deps.dispose?.();
    },
  );

  it("persists the accepted source without restoring removed active models during capability apply", async () => {
    const deps = await catalogSetupDeps();
    expect(
      (
        await handleGatewaySetup(
          ctx({
            baseUrl: "https://catalog.example.invalid/v1",
            apiKey: "synthetic-catalog-secret",
          }),
          deps,
        )
      ).status,
    ).toBe(200);
    const holder = deps.gatewayConfig;
    if (holder?.replaceCatalog === undefined) throw new TypeError("Expected catalog owner.");
    const configured = requiredGatewayConfig(deps);
    expect(
      holder.replaceCatalog(
        {
          ...configured,
          providers: configured.providers.filter((provider) => provider.modelId === "catalog-chat"),
          capabilities:
            configured.capabilities?.filter((model) => model.id === "catalog-chat") ?? [],
        },
        holder.generation(),
      ),
    ).toBe(true);
    holder.recordVerifiedCapability(
      "catalog-chat",
      { toolCalling: true },
      "2026-10-08T08:00:00.000Z",
    );
    const result = await handleApplyGatewayVerifiedCapabilities(
      { ...ctx({ fields: { toolCalling: true } }), params: { modelId: "catalog-chat" } },
      deps,
    );
    expect(result.status).toBe(200);
    expect(requiredGatewayConfig(deps).providers.map((provider) => provider.modelId)).toEqual([
      "catalog-chat",
    ]);
    const raw = JSON.parse(readFileSync(holder.storagePath, "utf8")) as {
      providers: { modelId: string }[];
    };
    expect(raw.providers.map((provider) => provider.modelId)).toEqual([
      "catalog-chat",
      "hidden-chat",
    ]);
    expect(
      openProviderCredentialVault({ configPath: holder.storagePath, env: VAULT_ENV }).get(
        providerSecretRef("hidden-chat"),
      ),
    ).toBe("synthetic-catalog-secret");
    await deps.dispose?.();
  });
  it("does not restore an empty active inventory on a metadata-only settings save", async () => {
    const deps = await catalogSetupDeps();
    expect(
      (
        await handleGatewaySetup(
          ctx({
            baseUrl: "https://catalog.example.invalid/v1",
            apiKey: "synthetic-catalog-secret",
          }),
          deps,
        )
      ).status,
    ).toBe(200);
    const holder = deps.gatewayConfig;
    if (holder?.replaceCatalog === undefined) throw new TypeError("Expected catalog owner.");
    const configured = requiredGatewayConfig(deps);
    expect(
      holder.replaceCatalog(
        { ...configured, providers: [], capabilities: [] },
        holder.generation(),
      ),
    ).toBe(true);
    expect(
      (await handleGatewaySetup(ctx({ preserveExisting: true, imageInputModelIds: [] }), deps))
        .status,
    ).toBe(200);
    expect(holder.current()?.providers).toEqual([]);
    expect(holder.configured?.()?.providers.map((provider) => provider.modelId)).toEqual([
      "catalog-chat",
      "hidden-chat",
    ]);
    expect(
      openProviderCredentialVault({ configPath: holder.storagePath, env: VAULT_ENV }).get(
        providerSecretRef("catalog-chat"),
      ),
    ).toBe("synthetic-catalog-secret");
    await deps.dispose?.();
  });
});

it("preserves qualified reasoning policy and wire spelling through an unrelated setup save", () => {
  const config = parseGatewayConfig({
    providers: [
      {
        modelId: "reasoning-fixture",
        baseUrl: "https://provider.example/v1",
        apiKey: "fixture-key",
        reasoningHistory: "current-turn",
        reasoningHistoryField: "reasoning",
      },
    ],
  });
  expect(parseGatewayConfig(rawConfigFromCurrent(config, undefined)).providers[0]).toMatchObject({
    reasoningHistory: "current-turn",
    reasoningHistoryField: "reasoning",
  });
});

async function freshSetupDeps(
  prefix: string,
  overrides: Partial<Parameters<typeof createUiHandlerDeps>[0]> = {},
): Promise<UiHandlerDeps> {
  const uiDir = await tempDir(`${prefix}-ui-`);
  return buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: await tempDir(`${prefix}-ev-`),
    env: { ...MOCK_FETCH_EGRESS_ENV },
    uiDbPath: join(uiDir, "keiko-ui.db"),
    ...overrides,
  });
}

describe("gateway setup says what to do next", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The two names one certificate failure arrives under: the transport's and the gateway adapter's.
  it.each(["TLS_CA_FAILURE", "GATEWAY_TLS_CA_FAILURE"])(
    "names an untrusted certificate for %s instead of a network or verification failure",
    async (code) => {
      // The log knew the cause while the person was told to check their VPN.
      const failure = Object.assign(new Error("TLS certificate verification failed"), { code });
      const records: ServerDiagnosticRecord[] = [];
      const deps = await freshSetupDeps("keiko-gw-untrusted-ca", {
        diagnostics: { record: (record) => records.push(record) },
        gatewaySetupTester: () => Promise.reject(failure),
        gatewayModelDiscovery: () => Promise.resolve(["internal-chat"]),
      });
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://gateway.example.com/v1", apiKey: "test-token" }, "corr-tls"),
        deps,
      );
      expect(result.status).toBe(502);
      expect(JSON.stringify(result.body)).toContain("does not trust the gateway's certificate");
      expect(JSON.stringify(result.body)).not.toContain("VPN");
      expect(records).toContainEqual(expect.objectContaining({ correlationId: "corr-tls", code }));
    },
  );

  it("names a rejected key on an Azure address instead of asking for deployment names", async () => {
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]) =>
      Promise.resolve(
        new Response("{}", { status: fetchInputUrl(url).includes("/openai/v1") ? 401 : 404 }),
      ),
    );
    const deps = await freshSetupDeps("keiko-gw-azure-wrong-key");
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://lab.openai.azure.com", apiKey: "wrong" }),
      deps,
    );
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_SETUP_FAILED" } });
    expect(JSON.stringify(result.body)).toContain("rejected the credential");
  });

  it.each(["https://lab.openai.azure.com", "https://lab.openai.azure.com/openai"])(
    "looks under /openai/v1 for the Azure resource address %s",
    async (baseUrl) => {
      // The address from the portal was only tried under /v1.
      // As Azure behaves: the model list names base models, and no deployment bears those names.
      const asked: string[] = [];
      vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]) => {
        const target = fetchInputUrl(url);
        asked.push(target);
        const listed = target.endsWith("/openai/v1/models");
        const body = listed ? { data: [{ id: "base-model" }] } : { error: { code: "404" } };
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: listed ? 200 : 404,
            headers: { "content-type": "application/json" },
          }),
        );
      });
      const deps = await freshSetupDeps("keiko-gw-azure-openai-v1");
      const result = await handleGatewaySetup(ctx({ baseUrl, apiKey: "azure-token" }), deps);
      expect(asked).toContain("https://lab.openai.azure.com/openai/v1/models");
      expect(result.body).toMatchObject({ error: { code: "GATEWAY_DEPLOYMENTS_REQUIRED" } });
    },
  );

  it.each([400, 500, 503])(
    "names no missing deployments when /openai/v1 answers %s after a bare 404",
    async (status) => {
      vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]) =>
        Promise.resolve(
          new Response("{}", {
            status: fetchInputUrl(url).includes("/openai/v1") ? status : 404,
          }),
        ),
      );
      const deps = await freshSetupDeps("keiko-gw-azure-outage");
      const result = await handleGatewaySetup(
        ctx({ baseUrl: "https://lab.openai.azure.com", apiKey: "azure-token" }),
        deps,
      );
      expect(result.body).toMatchObject({ error: { code: "GATEWAY_SETUP_FAILED" } });
    },
  );

  it("keeps a request failure distinct from an unknown Azure deployment", async () => {
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0]) => {
      const listed = fetchInputUrl(url).endsWith("/openai/v1/models");
      const body = listed ? { data: [{ id: "base-model" }] } : { error: { param: "messages" } };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: listed ? 200 : 400,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const deps = await freshSetupDeps("keiko-gw-azure-request");
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://lab.openai.azure.com/openai/v1", apiKey: "azure-token" }),
      deps,
    );
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_SETUP_FAILED" } });
  });

  // Each step of the walk is its own probe round: an earlier failure must not be lost behind a
  // later rejection.
  it("names no missing deployments when one model failed otherwise before the rejections", async () => {
    vi.stubGlobal("fetch", (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const listed = fetchInputUrl(url).endsWith("/openai/v1/models");
      const first = typeof init?.body === "string" && init.body.includes('"base-a"');
      const body = listed ? { data: [{ id: "base-a" }, { id: "base-b" }] } : { error: {} };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: listed ? 200 : first ? 501 : 404,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const deps = await freshSetupDeps("keiko-gw-azure-walk");
    const result = await handleGatewaySetup(
      ctx({ baseUrl: "https://lab.openai.azure.com/openai/v1", apiKey: "azure-token" }),
      deps,
    );
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_SETUP_FAILED" } });
  });
});
