import { ASK_HUMAN_GUIDANCE } from "./ask-human/model-guidance.js";
import * as askHumanProduct from "./ask-human/product.js";
import { createUiAskHumanStore } from "./ask-human/store.js";
import { openNodeUiDatabase } from "./store/db.js";
import {
  WORKBENCH_ASK_HUMAN_ACTION,
  createWorkbenchAskHumanRun,
} from "./ask-human/workbench-run.js";
import * as askHumanGateway from "./ask-human/workbench-gateway.js";
import { MODEL_MISTAKE_ROUND_BOUND } from "./coding-sidecar-model-mistakes.js";
import {
  boundGatewayToolCatalog,
  GATEWAY_NATIVE_TOOL_ADVERTISEMENT_LIMITS,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import {
  initializeConfiguredConversationReadiness,
  ensureCodingWorkbenchContextWindows,
  resetCodingWorkbenchContextWindowProbesForTests,
} from "./gateway-readiness.js";
import { _resetRoutePromptCalibrationForTests } from "./coding-sidecar-prompt-estimate.js";
import { OPENCODE_PINNED_VERSION } from "./coding-runtime/opencodeRuntimeVersions.js";
import {
  MAX_RUNTIME_MAX_DURATION_MINUTES,
  runtimeMaxDurationMs,
} from "./coding-runtime/productionRuntimeWorkspaceAuthority.js";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough, Writable } from "node:stream";
import * as agents from "./coding-runtime/opencodeAgents.js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  Gateway,
  ProviderError,
  ProviderResponseInvalidError,
  ResponseRedactionError,
  resolveCodingSafeSidecarGatewayProfile,
  toolCallingConfigurationFingerprint,
  type GatewayCallRequest,
  type GatewayConfig,
  type GatewayRequest,
  type GatewayRetryNotice,
  type GatewayStreamChunk,
  type ModelCapability,
  type ModelProviderConfig,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import {
  codingWorkbenchProviderTimeoutMs,
  GATEWAY_CODING_OUTAGE_WINDOW_MS,
  providerRequestBudgetMs,
  streamOutputAllowanceMs,
  streamRequestBudgetMs,
} from "@oscharko-dev/keiko-model-gateway/internal/resilience";
import {
  AuthenticationError,
  CancelledError,
  CircuitOpenError,
  ConfigInvalidError,
  ContextOverflowError,
  CallerAttemptAdmissionError,
  ERROR_CODES,
  GatewayEgressError,
  MalformedToolCallError,
  ProviderEmptyAnswerError,
  ProviderOutputExhaustedError,
  RateLimitError,
  TimeoutError,
  TransportError,
  UnknownModelError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import type { CodingWorkbenchSidecarGatewayRunMetadata } from "@oscharko-dev/keiko-contracts";
import type { CodingWorkbenchTurnFailureCode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { deriveContextProfileFromCapability } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { TOOL_CALLING_VERIFICATION_MAX_AGE_MS } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import { activityLogEventRegistration } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  buildRedactor,
  CONVERSATION_READINESS_CACHED_AFTER_MS,
  currentConversationReadinessObservation,
  type UiHandlerDeps,
} from "./deps.js";
import type { VerifiedModelCapabilityObservation } from "./deps.js";
import {
  ensureOnDemandConversationReadiness,
  runGatewayReadiness,
  stopConfiguredConversationReadiness,
} from "./gateway-readiness.js";
import { handleModels } from "./read-handlers.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import {
  _classifyBadRequestReasonForTests,
  admitCodingRunModel,
  awaitCodingRunModelReadiness,
  codingSidecarGatewayRequestDeadlineMs,
  codingSidecarGatewayTurnDeadlineMs,
  createOpenCodeGatewayReadinessRegistry,
  handleCodingSidecarGatewayChatCompletions,
  handleCodingSidecarGatewayProfile,
  PROFILE_PROBE_WAIT_MS,
  resetProviderUnavailableWindowsForTests,
  MINIMUM_ADMITTED_OUTPUT_TOKENS,
  admissiblePromptTokens,
  admittedOutputTokens,
  outputByteBackstop,
  MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV,
} from "./coding-sidecar-gateway.js";
import {
  CODING_RUN_PAUSE_GATE_MAX_CALLS,
  CodingRunPauseGate,
  type CodingRunPauseEnter,
} from "./coding-runtime/codingRunPauseHold.js";
import {
  deferred,
  mockRequest,
  mockResponse,
  probeVerifiedGatewayConfig,
  type MockResponse,
  type MockResponseOptions,
} from "./_support.js";
import { SSE_STALLED_READER_TIMEOUT_MS } from "./sse-write.js";
import {
  createOpenCodeGatewayToolCatalogAdvertisement,
  OPENCODE_MODEL_VISIBLE_TOOL_NAMES,
  opencodeGatewayOfferLifetimeMs,
} from "./coding-runtime/opencodeToolSchemas.js";
import { proposalIdPattern } from "./gitDelivery/proposalId.js";
import type { CodingRunLiveness } from "./coding-runtime/codingRunLiveness.js";
import {
  createServerLogger,
  setServerLogger,
  type ServerLogEvent,
  type ServerLogThreshold,
} from "./observability/index.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";
import { STREAMING, type RouteContext, type RouteResult } from "./routes.js";
import { resetGatewayInstanceCacheForTests } from "./gateway-instance-cache.js";
import { MAX_TIMER_DELAY_MS } from "./abort-race.js";
import { TEXTUAL_TOOL_CALL_MAX_RETRIES } from "./coding-textual-tool-call.js";
import {
  CODING_SIDECAR_IMAGE_REJECTION_MESSAGES,
  CODING_SIDECAR_MAX_IMAGE_PARTS,
} from "./coding-sidecar-image-parts.js";
import {
  CODING_SIDECAR_DOCUMENT_REJECTION_MESSAGES,
  CODING_SIDECAR_MAX_DOCUMENT_PARTS,
} from "./coding-sidecar-document-parts.js";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { OPENCODE_RUNTIME_READINESS_PROMPT } from "./coding-runtime/opencodeLaunchProfile.js";
import {
  createCodingRuntimeContextUsageRegistry,
  type CodingRuntimeConversation,
} from "./coding-runtime/codingRuntimeContextUsage.js";
import { observeGatewayPromptTokens } from "./coding-runtime/codingRuntimeContextUsageObservation.js";
import { codingJiraCatalogAccounting } from "./coding-runtime/codingJiraCatalogBudget.js";
import { CodingRuntimeEventHub } from "./coding-runtime/codingRuntimeEventHub.js";
import { createCodingSafeActivityProjection } from "./coding-runtime/codingSafeActivityProjection.js";
import type { CodingRunEvents, ResolvedCodingRun } from "./coding-runtime/codingRunHost.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

// Installs a buffered process logger at `level` and returns its sink, mirroring
// `bounded-request-body.test.ts`'s helper of the same name. `resetServerLogger` in each suite's
// own `afterEach` puts the process-wide slot back so no other suite in this file shares it.
function captureServerLog(level: ServerLogThreshold): BufferedServerLogSink {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level }));
  return sink;
}

function provider(overrides: Partial<ModelProviderConfig> = {}): ModelProviderConfig {
  return {
    modelId: "azure-coding-model",
    baseUrl: "https://provider.example/v1",
    apiKey: "provider-secret",
    apiKeyHeaderName: "api-key",
    endpointStyle: "azure-openai-deployment",
    apiVersion: "2024-06-01",
    timeoutMs: 30_000,
    maxRetries: 3,
    retryBaseDelayMs: 500,
    ...overrides,
  };
}

function capability(overrides: Partial<ModelCapability> = {}): ModelCapability {
  return {
    id: "azure-coding-model",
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

// The profile's input-message bound, read from the production projection rather than restated.
function profileMaxInputMessages(): number {
  const result = resolveCodingSafeSidecarGatewayProfile(configValue(provider(), capability()));
  if (result.status !== "available") throw new Error("expected an available coding profile");
  return result.runMetadata.maxInputMessages;
}

function configValue(
  providerValue: ModelProviderConfig,
  capabilityValue: ModelCapability,
): GatewayConfig {
  return {
    providers: [providerValue],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [capabilityValue],
  };
}

function freshServingHolder(config: GatewayConfig): NonNullable<UiHandlerDeps["gatewayConfig"]> {
  const holder = probeVerifiedGatewayConfig(config);
  holder.recordVerification("unverified");
  for (const provider of config.providers) {
    holder.recordVerifiedCapability(
      provider.modelId,
      { conversationReady: true },
      new Date().toISOString(),
      holder.generation(),
    );
  }
  return holder;
}

// The person activated every model in Settings > Models: only an activated model is verified
// automatically for the Workbench (ADR-0171 D2, amended 2026-11-16).
function activatedAtGeneration(
  generation: number,
): NonNullable<UiHandlerDeps["gatewayConfig"]>["verifiedCapability"] {
  return (modelId) => ({
    modelId,
    generation,
    checkedAt: new Date().toISOString(),
    fields: { conversationReady: true },
  });
}

function freshProfileDeps(deps: UiHandlerDeps): UiHandlerDeps {
  return deps.config === undefined
    ? deps
    : { ...deps, gatewayConfig: freshServingHolder(deps.config) };
}

function depsValue(
  config: GatewayConfig,
  chatFactory?: UiHandlerDeps["codingSidecarGatewayChatFactory"],
  env: UiHandlerDeps["env"] = {},
  evidenceStore: UiHandlerDeps["evidenceStore"] = {
    put: () => "",
    list: () => [],
    get: () => undefined,
    delete: () => undefined,
  },
  options: {
    readonly diagnostics?: UiHandlerDeps["diagnostics"];
    readonly modelSource?: UiHandlerDeps["codingSidecarGatewayModelSource"];
    readonly codingWorkbenchEvidenceStore?: UiHandlerDeps["codingWorkbenchEvidenceStore"];
    readonly evidenceAggregator?: UiHandlerDeps["codingSidecarGatewayEvidenceAggregator"];
  } = {},
): UiHandlerDeps {
  return {
    config,
    configPresent: true,
    evidenceStore,
    env,
    redactor: buildRedactor({}),
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    resolveCodingRun(): ResolvedCodingRun | undefined {
      const orchestrator = this.codingRuntimeOrchestrator;
      if (orchestrator === undefined) return undefined;
      const events: CodingRunEvents = this.codingRuntimeEventHub ?? {
        subscribe: (): ReturnType<CodingRunEvents["subscribe"]> => ({
          ok: false as const,
          reason: "subscriber-capacity" as const,
          snapshotNeeded: true,
        }),
      };
      return { host: { operations: orchestrator, events }, orchestrator };
    },
    store: createInMemoryUiStore(),
    ...(chatFactory === undefined ? {} : { codingSidecarGatewayChatFactory: chatFactory }),
    ...(options.modelSource === undefined
      ? {}
      : { codingSidecarGatewayModelSource: options.modelSource }),
    ...(options.codingWorkbenchEvidenceStore === undefined
      ? {}
      : { codingWorkbenchEvidenceStore: options.codingWorkbenchEvidenceStore }),
    ...(options.evidenceAggregator === undefined
      ? {}
      : { codingSidecarGatewayEvidenceAggregator: options.evidenceAggregator }),
    // Every sidecar request is capability-authenticated. The readiness registry
    // remains absent here so generic gateway tests do not claim the OpenCode lane.
    runtimeCapabilityAuthenticator: {
      authenticate: (capability: string, audience: "model-gateway" | "tool-facade") =>
        capability === "gateway-capability-material-0000000001" && audience === "model-gateway"
          ? { ok: true, binding: { runId: "run-gateway-test" } }
          : { ok: false },
      admitModelCall: () => ({ ok: true, runId: "run-gateway-test" }),
    },
  };
}

function routeContext(body: unknown): RouteContext {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const request = mockRequest({
    method: "POST",
    url: "/api/coding-sidecar/gateway/chat/completions",
    body: rawBody,
    headers: { authorization: "Bearer gateway-capability-material-0000000001" },
  });
  const response = mockResponse();
  return {
    correlationId: undefined,
    req: request,
    res: response.res,
    params: {},
    url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/chat/completions"),
  };
}

function runtimeGatewayDeps(
  authenticate: (capability: string, audience: "model-gateway" | "tool-facade") => unknown,
  chatFactory?: UiHandlerDeps["codingSidecarGatewayChatFactory"],
  readiness = createOpenCodeGatewayReadinessRegistry(),
  streamFactory?: unknown,
): UiHandlerDeps {
  let authenticatedRunId = "run-1";
  const authenticateAndRemember = (
    capability: string,
    audience: "model-gateway" | "tool-facade",
  ): unknown => {
    const value = authenticate(capability, audience);
    if (typeof value === "object" && value !== null && "binding" in value) {
      const binding = value.binding;
      if (
        typeof binding === "object" &&
        binding !== null &&
        "runId" in binding &&
        typeof binding.runId === "string"
      ) {
        authenticatedRunId = binding.runId;
      }
    }
    return value;
  };
  return {
    ...depsValue(configValue(provider(), capability()), chatFactory),
    runtimeCapabilityAuthenticator: {
      authenticate: authenticateAndRemember,
      admitModelCall: () => ({ ok: true, runId: authenticatedRunId }),
    },
    openCodeGatewayReadinessRegistry: readiness,
    ...(streamFactory === undefined
      ? {}
      : { codingSidecarGatewayChatStreamFactory: streamFactory }),
  } as unknown as UiHandlerDeps;
}

// A response whose reader takes the first `acceptedWrites` frames and then falls behind: every later
// `write` returns false and `writableNeedDrain` holds (the frames are still queued, as Node queues
// them) until `drain()` — the reader catching up — and the response cannot finish before then.
function stalledReaderResponse(
  options: MockResponseOptions & { readonly acceptedWrites?: number } = {},
): MockResponse & { readonly drain: () => void } {
  const response = mockResponse(options);
  const res = response.res;
  const stream = res as unknown as PassThrough;
  const write = (chunk: string): boolean => PassThrough.prototype.write.call(stream, chunk, "utf8");
  const finished = (): boolean => Reflect.get(Writable.prototype, "writableFinished", stream);
  let accepted = 0;
  let needDrain = false;
  let drained = false;
  res.write = ((chunk: string): boolean => {
    write(chunk);
    if (drained || accepted < (options.acceptedWrites ?? 0)) {
      accepted += 1;
      return true;
    }
    needDrain = true;
    return false;
  }) as ServerResponse["write"];
  Object.defineProperty(res, "writableNeedDrain", { configurable: true, get: () => needDrain });
  Object.defineProperty(res, "writableFinished", {
    configurable: true,
    get: () => !needDrain && finished(),
  });
  return {
    ...response,
    drain: (): void => {
      drained = true;
      needDrain = false;
      res.emit("drain");
    },
  };
}

// A real pause gate over a run whose state the test controls.
function controllablePauseGate(): {
  readonly gate: CodingRunPauseGate;
  readonly enterPause: CodingRunPauseEnter;
  readonly resume: () => void;
  readonly pause: () => void;
} {
  let paused = true;
  const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
  return {
    gate,
    enterPause: (_capability, call) =>
      gate.enter(
        "run-gated-0001",
        {
          holds: () => paused,
          resumed: () => !paused,
          deadlineMs: undefined,
          now: Date.now,
        },
        call,
      ),
    resume: (): void => {
      paused = false;
      gate.wake();
    },
    pause: (): void => {
      paused = true;
    },
  };
}

function authenticatedContext(body: unknown, origin?: string): RouteContext {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const response = mockResponse({ captureBody: true });
  return {
    correlationId: undefined,
    req: mockRequest({
      method: "POST",
      url: "/api/coding-sidecar/gateway/chat/completions",
      body: rawBody,
      headers: {
        authorization: "Bearer gateway-capability-material-0000000001",
        ...(origin === undefined ? {} : { origin }),
      },
    }),
    res: response.res,
    params: {},
    url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/chat/completions"),
  };
}

// Captured from the real OpenCode 2.1.4 model request in the direct profile (schemas only, no
// request content). These bytes are independent of Keiko's tool-catalog implementation.
const PINNED_MODEL_VISIBLE_TOOLS = JSON.parse(
  readFileSync(
    new URL(
      `./coding-runtime/opencodeToolSchemas.opencode-${OPENCODE_PINNED_VERSION}-direct-advertised.fixture.json`,
      import.meta.url,
    ),
    "utf8",
  ),
) as readonly { readonly name: string; readonly parameters: Readonly<Record<string, unknown>> }[];

const PINNED_NATIVE_TOOLS = JSON.parse(
  readFileSync(
    new URL(
      `./coding-runtime/opencodeToolSchemas.opencode-${OPENCODE_PINNED_VERSION}-advertised.fixture.json`,
      import.meta.url,
    ),
    "utf8",
  ),
) as readonly { readonly name: string; readonly parameters: unknown }[];

function pinnedToolSchema(name: string): Readonly<Record<string, unknown>> {
  const tool = PINNED_MODEL_VISIBLE_TOOLS.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new TypeError(`Missing captured OpenCode tool: ${name}`);
  return tool.parameters;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function schemaDigest(value: unknown): string {
  return createHash("sha256").update(stableJson(value), "utf8").digest("hex");
}

interface ModelVisibleRequestTool {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly parameters: unknown;
  };
}

function modelVisibleTools(
  tools: readonly {
    readonly name: string;
    readonly parameters: unknown;
  }[] = PINNED_MODEL_VISIBLE_TOOLS,
): ModelVisibleRequestTool[] {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, parameters: tool.parameters },
  }));
}

function v2ModelVisibleTools(): ModelVisibleRequestTool[] {
  return modelVisibleTools();
}

/**
 * The exact schema-only `tools` array sent by OpenCode 2.0.10 on a real macOS run.
 * This route-level proof complements the isolated contract matcher.
 */
function realOpenCodeAdvertisedTools(): ModelVisibleRequestTool[] {
  return modelVisibleTools(PINNED_MODEL_VISIBLE_TOOLS);
}

/**
 * Replayed child history for the adoption-gap fingerprint: two system messages, the private task
 * prompt, then `rounds` assistant/user pairs. With `toolCallName` the final round carries one
 * settled tool call so adoption (keiko_*) and planning-only loops (todowrite) stay distinguishable.
 */
function adoptionGapMessages(rounds: number, toolCallName?: string): readonly unknown[] {
  const messages: unknown[] = [
    { role: "system", content: "governed prompt" },
    { role: "system", content: "environment" },
    { role: "user", content: "private task content" },
  ];
  for (let round = 0; round < rounds; round += 1) {
    const withToolCall = toolCallName !== undefined && round === rounds - 1;
    messages.push(
      withToolCall
        ? {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: `call-${String(round)}`,
                type: "function",
                function: { name: toolCallName, arguments: "{}" },
              },
            ],
          }
        : { role: "assistant", content: `private analysis ${String(round)}` },
    );
    messages.push(
      withToolCall
        ? { role: "tool", content: "private tool result", tool_call_id: `call-${String(round)}` }
        : { role: "user", content: "continue" },
    );
  }
  return messages;
}

function assertRouteResult(result: RouteResult | typeof STREAMING): asserts result is RouteResult {
  expect(result).not.toBe(STREAMING);
  if (result === STREAMING) throw new Error("Expected a buffered route result.");
}

function assistantResponse(modelId: string): NormalizedResponse {
  return {
    modelId,
    content: "assistant-content",
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "req-1",
      promptTokens: 12,
      completionTokens: 8,
      latencyMs: 1,
      costClass: "medium",
    },
  };
}

async function* streamedResponse(response: NormalizedResponse): AsyncGenerator<GatewayStreamChunk> {
  await Promise.resolve();
  if (response.content.length > 0) yield { type: "delta" as const, token: response.content };
  yield { type: "done" as const, response };
}

// The consecutive-unavailable count is per run id and these tests reuse one: each starts clean.
beforeEach(resetProviderUnavailableWindowsForTests);
// The route's prompt calibration is process-wide state: every case starts without it.
beforeEach(_resetRoutePromptCalibrationForTests);

describe("coding-sidecar gateway", () => {
  afterEach(() => {
    resetServerLogger();
    vi.unstubAllEnvs();
  });

  it("publishes provider counts for the authenticated run even when tool text is held", async () => {
    const write = vi.fn();
    const beginCodingModelStep = vi.fn(() => ({ step: 3, write }));
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "azure-coding-model",
        stream: true,
        messages: [{ role: "user", content: "continue" }],
        tools: [],
      }),
      {
        ...depsValue(configValue(provider(), capability())),
        beginCodingModelStep,
        codingSidecarGatewayChatStreamFactory: () =>
          async function* (request: GatewayCallRequest): AsyncGenerator<GatewayStreamChunk> {
            request.generationObserver?.(384);
            yield* streamedResponse(assistantResponse("azure-coding-model"));
          },
      },
    );
    expect(result).toBe(STREAMING);
    expect(beginCodingModelStep).toHaveBeenCalledWith("run-gateway-test");
    expect(write.mock.calls).toEqual([[{ step: 3, chars: 0 }], [{ step: 3, chars: 384 }]]);
  });

  // #3873 review: the outage window is an explicit request signal that only this route sets, on its
  // buffered AND its streamed model calls; the commit draft borrows the latency profile alone. The
  // coding profile streams upstream wherever the capability streams and `codingStreaming` is not
  // "off" (lab ledger F2), so the streamed case here is answered live through `chatStream()` and the
  // buffered one through `chat()`: whichever gateway call serves the turn carries the policy.
  it.each([
    { label: "buffered", stream: false },
    { label: "streamed", stream: true },
  ])("gives the gateway call of a $label coding turn the outage policy", async ({ stream }) => {
    resetGatewayInstanceCacheForTests();
    const captured: GatewayCallRequest[] = [];
    const chat = vi.spyOn(Gateway.prototype, "chat").mockImplementation((request) => {
      captured.push(request);
      return Promise.resolve(assistantResponse("azure-coding-model"));
    });
    const chatStream = vi.spyOn(Gateway.prototype, "chatStream").mockImplementation((request) => {
      captured.push(request);
      return streamedResponse(assistantResponse("azure-coding-model"));
    });
    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "azure-coding-model",
          stream,
          messages: [{ role: "user", content: "continue" }],
          tools: [],
        }),
        depsValue(configValue(provider(), capability())),
      );

      if (stream) expect(result).toBe(STREAMING);
      else expect(result).toMatchObject({ status: 200 });
      expect(captured).toHaveLength(1);
      // #3873 (F23): the explicit reasoning delivery rides with the timeout floors and the outage
      // policy, so the gateway forwards the model's reasoning on this route and nowhere else.
      expect(captured[0]).toMatchObject({
        latencyProfile: "coding-workbench",
        outagePolicy: "outage-window",
        reasoningDelivery: "forward",
      });
      // #3873 review: the call also carries the observer through which the route surfaces the
      // gateway's retries to the run status; the default factories keep it.
      expect(captured[0]?.retryObserver).toBeTypeOf("function");
    } finally {
      chat.mockRestore();
      chatStream.mockRestore();
      resetGatewayInstanceCacheForTests();
    }
  });

  // #4098 (owner decision): OpenCode receives the model's answer as written, credential floor only,
  // whatever the deployment's Chat content policy, so a quoted diff no longer becomes `[REDACTED]`.
  it.each([
    { label: "buffered, Chat opted out", stream: false, policy: "preserve" as const },
    { label: "streamed, Chat opted out", stream: true, policy: "preserve" as const },
    { label: "buffered, default", stream: false, policy: undefined },
    { label: "streamed, default", stream: true, policy: undefined },
  ])("preserves the answer of a $label coding turn", async ({ stream, policy }) => {
    resetGatewayInstanceCacheForTests();
    const captured: GatewayCallRequest[] = [];
    const chat = vi.spyOn(Gateway.prototype, "chat").mockImplementation((request) => {
      captured.push(request);
      return Promise.resolve(assistantResponse("azure-coding-model"));
    });
    const chatStream = vi.spyOn(Gateway.prototype, "chatStream").mockImplementation((request) => {
      captured.push(request);
      return streamedResponse(assistantResponse("azure-coding-model"));
    });
    try {
      const deps = depsValue(configValue(provider(), capability()));
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "azure-coding-model",
          stream,
          messages: [{ role: "user", content: "continue" }],
          tools: [],
        }),
        policy === undefined ? deps : { ...deps, contentRedaction: policy },
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]?.contentRedaction).toBe("preserve");
      expect(captured[0]).toMatchObject({ latencyProfile: "coding-workbench" });
    } finally {
      chat.mockRestore();
      chatStream.mockRestore();
      resetGatewayInstanceCacheForTests();
    }
  });

  it.each([
    { label: "buffered", stream: false },
    { label: "streaming", stream: true },
  ])(
    "pins the $label sidecar request to the gateway resolved before body intake",
    async ({ stream }) => {
      resetGatewayInstanceCacheForTests();
      let requestedUrl: string | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: string | URL | Request): Promise<Response> => {
          requestedUrl = input instanceof Request ? input.url : String(input);
          return Promise.reject(new Error("provider unavailable"));
        }),
      );
      // #3873: the coding outage window is switched off so the dead provider fails at once; the
      // pinned invariant is the gateway binding, and gateway.coding-outage.test.ts owns the policy.
      const initialConfig = {
        ...configValue(
          provider({ baseUrl: "https://initial-gateway.example/v1", maxRetries: 0 }),
          capability(),
        ),
        codingOutageWindowMs: 0,
      };
      const runtimeConfig = probeVerifiedGatewayConfig(initialConfig);
      const deps = {
        ...runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-pinned" } })),
        gatewayConfig: runtimeConfig,
      };
      const body = new PassThrough();
      const request = body as unknown as IncomingMessage & {
        method: string;
        url: string;
        headers: Record<string, string>;
      };
      request.method = "POST";
      request.url = "/api/coding-sidecar/gateway/chat/completions";
      request.headers = { authorization: "Bearer gateway-capability-material-0000000001" };
      const context = { ...authenticatedContext({}), req: request };

      try {
        const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
        runtimeConfig.set(
          configValue(
            provider({ baseUrl: "https://replacement-gateway.example/v1", maxRetries: 0 }),
            capability(),
          ),
          true,
        );
        body.end(
          JSON.stringify({
            model: "coding",
            stream,
            messages: [{ role: "user", content: "continue" }],
            tools: modelVisibleTools(),
          }),
        );

        const result = await pending;
        if (stream) expect(result).toBe(STREAMING);
        else expect(result).toMatchObject({ status: 503 });
        expect(requestedUrl).toContain("initial-gateway.example");
        expect(requestedUrl).not.toContain("replacement-gateway.example");
      } finally {
        vi.unstubAllGlobals();
        resetGatewayInstanceCacheForTests();
      }
    },
  );

  it("produces a GatewayRequest whose toolCatalog projection canonically equals the forwarded managed tools and reaches fetch", async () => {
    resetGatewayInstanceCacheForTests();
    let requestBody:
      { tools?: readonly { function: { name: string; parameters: unknown } }[] } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "{}";
        requestBody = JSON.parse(body) as typeof requestBody;
        return Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    const deps = runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-real" } }));
    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "continue" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      assertRouteResult(result);
      expect(result.status).toBe(200);
      expect(requestBody?.tools).toBeDefined();
      const sentTools = requestBody?.tools ?? [];
      const advertisement = createOpenCodeGatewayToolCatalogAdvertisement(
        Date.now(),
        undefined,
        opencodeGatewayOfferLifetimeMs(30_000),
      );
      // The forwarded set is the governed catalog plus the native question tool,
      // matching the captured OpenCode 2.0.10 model-visible set.
      const expectedParametersByName = new Map<string, unknown>([
        ...advertisement.projection.tools.map((tool): [string, unknown] => [
          tool.alias,
          tool.inputSchema,
        ]),
        ...PINNED_MODEL_VISIBLE_TOOLS.filter((tool) =>
          advertisement.projection.nativeExtensions.some(
            (extension) => extension.alias === tool.name,
          ),
        ).map((tool): [string, unknown] => [tool.name, tool.parameters]),
      ]);
      expect(new Set(sentTools.map((tool) => tool.function.name))).toEqual(
        new Set(OPENCODE_MODEL_VISIBLE_TOOL_NAMES),
      );
      for (const tool of sentTools) {
        expect(tool.function.parameters).toEqual(expectedParametersByName.get(tool.function.name));
      }
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  // The per-request offer used to expire after a fixed 30 s, shorter than the provider deadline the
  // gateway itself enforces: a 49 s generation bound against a dead offer and the run failed as if
  // the model had emitted a malformed call (2026-09-10). The offer now lives for the model's request
  // deadline plus the settlement grace, and the bridge logs how long it had left when projected.
  it("advertises an offer that outlives the provider request deadline and logs its remaining lifetime", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> =>
        Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      ),
    );
    const deps = runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-real" } }));
    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "continue" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      assertRouteResult(result);
      expect(result.status).toBe(200);
      const projected = sink.events.find((event) => event.op === "gateway.tool-catalog.projected");
      expect(projected).toBeDefined();
      const remaining = projected?.extra?.offerRemainingMs;
      // The offer must still be bindable past the route's own turn deadline for the model by the
      // settlement grace, minus the milliseconds between mint and projection.
      const deadline = codingSidecarGatewayTurnDeadlineMs(
        configValue(provider(), capability()),
        provider().modelId,
      );
      expect(typeof remaining).toBe("number");
      expect(remaining as number).toBeGreaterThan(deadline);
      expect(remaining as number).toBeLessThanOrEqual(opencodeGatewayOfferLifetimeMs(deadline));
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  // #3897 lab (T7): a native run forwards OpenCode's own tool definitions; the mapped handler
  // coverage neither applies nor is advertised, so its availability line (which named `keiko_*`
  // tools the run never offered) must not be written. `gateway.tool-catalog.projected` records the
  // native contract instead.
  it("forwards native tool definitions without a mapped tool-availability line", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    let requestBody:
      { tools?: readonly { function: { name: string; parameters: unknown } }[] } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "{}";
        requestBody = JSON.parse(body) as typeof requestBody;
        return Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    const deps: UiHandlerDeps = {
      ...depsValue(configValue(provider(), capability())),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-native" } }),
        admitModelCall: () => ({ ok: true, runId: "run-native" }),
        unavailableOptionalTools: () => new Set(["keiko_research_fetch"]),
      },
      openCodeGatewayReadinessRegistry: createOpenCodeGatewayReadinessRegistry("native"),
    } as unknown as UiHandlerDeps;
    const nativeTools = ["read", "glob", "grep", "edit", "shell", "todo"].map((name) => ({
      type: "function" as const,
      function: { name, description: "", parameters: { type: "object", properties: {} } },
    }));
    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            messages: [{ role: "user", content: "continue" }],
            tools: nativeTools,
          }),
          correlationId: "correlation-native-tools",
        },
        deps,
      );
      assertRouteResult(result);
      expect(result.status).toBe(200);
      expect((requestBody?.tools ?? []).map((tool) => tool.function.name)).toEqual([
        "read",
        "glob",
        "grep",
        "edit",
        "shell",
        "todo",
      ]);
      expect(
        sink.events.filter((event) => event.op === "coding-sidecar.gateway.tool-availability"),
      ).toEqual([]);
      const projected = sink.events.find((event) => event.op === "gateway.tool-catalog.projected");
      expect(projected?.extra).toMatchObject({ compatibility: "native", toolCount: 6 });
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  // #3384 wave-3 W3-1 redirect (reviewer 3941816393 / B1): a tool whose real handler binding is
  // reported unavailable for this run must be ABSENT from the advertised (and therefore forwarded)
  // tool set, not merely denied if the model ever tries to call it (#3413-AC1/#3414-AC4/AC9).
  it("omits unavailable optional tools and logs each effective offer distinctly", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    let unavailable = new Set<"keiko_research_fetch" | "keiko_child_agent">([
      "keiko_research_fetch",
    ]);
    let requestBody:
      { tools?: readonly { function: { name: string; parameters: unknown } }[] } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "{}";
        requestBody = JSON.parse(body) as typeof requestBody;
        return Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    const deps: UiHandlerDeps = {
      ...depsValue(configValue(provider(), capability())),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-real" } }),
        admitModelCall: () => ({ ok: true, runId: "run-real" }),
        unavailableOptionalTools: (runId: string) =>
          runId === "run-real" ? unavailable : undefined,
      },
      openCodeGatewayReadinessRegistry: createOpenCodeGatewayReadinessRegistry(),
    } as unknown as UiHandlerDeps;
    try {
      const request = (): RouteContext => ({
        ...authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "continue" }],
          tools: modelVisibleTools(),
        }),
        correlationId: "correlation-tool-availability",
      });
      const result = await handleCodingSidecarGatewayChatCompletions(request(), deps);
      assertRouteResult(result);
      expect(result.status).toBe(200);
      const sentToolNames = new Set((requestBody?.tools ?? []).map((tool) => tool.function.name));
      expect(sentToolNames.has("keiko_research_fetch")).toBe(false);
      expect(sentToolNames).toEqual(
        new Set(
          OPENCODE_MODEL_VISIBLE_TOOL_NAMES.filter((name) => name !== "keiko_research_fetch"),
        ),
      );

      unavailable = new Set(["keiko_child_agent"]);
      const second = await handleCodingSidecarGatewayChatCompletions(request(), deps);
      assertRouteResult(second);
      expect(second.status).toBe(200);

      const availabilityEvents = sink.events.filter(
        (event) => event.op === "coding-sidecar.gateway.tool-availability",
      );
      expect(availabilityEvents).toHaveLength(2);
      expect(availabilityEvents[0]).toMatchObject({
        correlationId: "correlation-tool-availability",
        extra: {
          runId: "run-real",
          unavailableOptionalTools: ["keiko_research_fetch"],
          unavailableOptionalToolCount: 1,
          offeredOptionalTools: ["keiko_child_agent", "keiko_skill", "keiko_skill_discover"],
          offeredOptionalToolCount: 3,
          completeness: "complete",
          loss: "none",
        },
      });
      expect(availabilityEvents[1]).toMatchObject({
        correlationId: "correlation-tool-availability",
        extra: {
          runId: "run-real",
          unavailableOptionalTools: ["keiko_child_agent"],
          unavailableOptionalToolCount: 1,
          offeredOptionalTools: ["keiko_research_fetch", "keiko_skill", "keiko_skill_discover"],
          offeredOptionalToolCount: 3,
          completeness: "complete",
          loss: "none",
        },
      });
      expect(
        activityLogEventRegistration(
          availabilityEvents[0] as unknown as Readonly<Record<PropertyKey, unknown>>,
        ),
      ).toBeDefined();
      expect(availabilityEvents[0]?.extra?.handlerSetDigest).not.toBe(
        availabilityEvents[1]?.extra?.handlerSetDigest,
      );
      const persistedAvailability = expectActivityLogProof(
        "coding-sidecar.gateway.tool-availability.line",
        formatActivityLogProofLine(availabilityEvents[0] ?? {}),
      );
      expect(persistedAvailability).toMatchObject({
        runId: "run-real",
        unavailableOptionalTools: ["keiko_research_fetch"],
        offeredOptionalToolCount: 3,
      });
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
      resetServerLogger();
    }
  });

  it("passes a native extension tool call ('question') through unbound instead of rejecting it (#3414 follow-up)", async () => {
    resetGatewayInstanceCacheForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "tool_calls",
                  message: {
                    content: "",
                    tool_calls: [
                      {
                        id: "call-1",
                        type: "function",
                        function: {
                          name: "question",
                          arguments: JSON.stringify({ questions: [] }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      ),
    );
    const deps = runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-question" } }));
    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "continue" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      assertRouteResult(result);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        choices: [{ message: { tool_calls: [{ function: { name: "question" } }] } }],
      });
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  it("keeps circuit-breaker failures across separate production gateway requests", async () => {
    resetGatewayInstanceCacheForTests();
    const fetchMock = vi.fn(() => Promise.reject(new Error("provider unavailable")));
    vi.stubGlobal("fetch", fetchMock);
    // #3873: with the coding outage window switched off, the open breaker refuses the third call
    // at once; the pinned invariant is the breaker state shared across separate requests.
    const config = {
      ...configValue(provider({ maxRetries: 0 }), capability()),
      circuitBreaker: { failureThreshold: 2, cooldownMs: 30_000, halfOpenProbes: 1 },
      codingOutageWindowMs: 0,
    };
    const deps = depsValue(config);
    const request = (): RouteContext =>
      authenticatedContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "continue" }],
        tools: [],
      });

    try {
      await handleCodingSidecarGatewayChatCompletions(request(), deps);
      await handleCodingSidecarGatewayChatCompletions(request(), deps);
      await handleCodingSidecarGatewayChatCompletions(request(), deps);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  it("fails closed when a runtime gateway route has no capability authenticator", async () => {
    const sink = captureServerLog("warn");
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = { ...depsValue(configValue(provider(), capability()), () => chat) } as Record<
      string,
      unknown
    >;
    delete deps.runtimeCapabilityAuthenticator;
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "continue" }],
        tools: [],
      }),
      deps as unknown as UiHandlerDeps,
    );

    expect(result).toMatchObject({ status: 401 });
    expect(chat).not.toHaveBeenCalled();
    expect(sink.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.gateway.rejected",
        status: 401,
        errorKind: "unavailable",
        extra: {
          reason: "capability-authenticator-unavailable",
          completeness: "complete",
          loss: "none",
        },
      }),
    ]);
    const persistedRejection = expectActivityLogProof(
      "coding-sidecar.gateway.rejected.line",
      formatActivityLogProofLine(sink.events[0] ?? {}),
    );
    expect(persistedRejection).toMatchObject({ reason: "capability-authenticator-unavailable" });
  });

  it("logs a body-free rejection line for a request missing a bearer capability", async () => {
    const sink = captureServerLog("warn");
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = depsValue(configValue(provider(), capability()), () => chat);
    const context = authenticatedContext({
      model: "azure-coding-model",
      messages: [{ role: "user", content: "continue" }],
      tools: [],
    });
    delete (context.req.headers as Record<string, unknown>).authorization;

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    expect(result).toMatchObject({ status: 401 });
    expect(chat).not.toHaveBeenCalled();
    expect(sink.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.gateway.rejected",
        status: 401,
        errorKind: "permission-denied",
        extra: { reason: "capability-missing", completeness: "complete", loss: "none" },
      }),
    ]);
  });

  it("authenticates the model-gateway audience before parsing a body and rejects Origin", async () => {
    const sink = captureServerLog("warn");
    const authenticate = vi.fn(() => ({ ok: false, reason: "invalid" }));
    const malformed = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext("{"),
      runtimeGatewayDeps(authenticate),
    );
    expect(authenticate).toHaveBeenCalledWith(
      "gateway-capability-material-0000000001",
      "model-gateway",
    );
    expect(malformed).toMatchObject({ status: 401 });
    expect(sink.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.gateway.rejected",
        status: 401,
        errorKind: "permission-denied",
        extra: { reason: "capability-invalid", completeness: "complete", loss: "none" },
      }),
    ]);

    const browser = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({ messages: [{ role: "user", content: "hello" }] }, "http://evil.test"),
      runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-1" } })),
    );
    expect(browser).toMatchObject({ status: 403 });
  });

  it("fails closed before provider dispatch when the cumulative prompt budget is exhausted", async () => {
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: (): unknown => ({ ok: true, binding: { runId: "run-1" } }),
        admitModelCall: (): unknown => ({
          ok: false,
          reason: "authority-budget-exceeded",
        }),
      },
    };

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "continue" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 403 });
    expect(chat).not.toHaveBeenCalled();
  });

  it("keeps the hand-typed proposalId pin in sync with the derived pattern", () => {
    const schema = pinnedToolSchema("keiko_git_execute");
    const properties = schema.properties as Readonly<Record<string, { readonly pattern?: string }>>;
    expect(properties.proposalId?.pattern).toBe(proposalIdPattern());
  });

  it("accepts exactly the captured OpenCode 2.1.4 direct-profile schemas by canonical digest", async () => {
    expect(
      PINNED_MODEL_VISIBLE_TOOLS.map((tool) => [tool.name, schemaDigest(tool.parameters)]),
    ).toEqual([
      // #3873 follow-up: deletions and renames joined the replacement changeset (regenerated from
      // the producer with projectedGatewaySchema; a schema change here is deliberate, never typed).
      // Discovery now requires explicit mode/directory; its pin comes from the actual captured
      // OpenCode request fixture, with the canonical trust check below still exercised.
      // 2026-10-28: the edit strings' maxLength follows the 8 MiB changeset cap (owner decision).
      ["keiko_changeset_edit", "e22472d477c4bafd0e04282d09baee185286dad3d984394740c681c7f8477a4e"],
      ["keiko_child_agent", "370bb0f282b4b848f08ce4a780ceb45d4959c150839d71025c32b54de4c87773"],
      ["keiko_ci_status", "0c55bc6340d0d7f1622c529153d24ccae35be81da319b5369c49385aa3aba58e"],
      // #3907: the governed task branch, whose only argument is the new branch's name.
      ["keiko_git_branch", "798fbc8729f917eeaa10ce6a7a84ddd73033d3521b66ce6e5209ae929114fd79"],
      ["keiko_git_commit", "21f595f8c387e9f705c4146ee99d3d0acbb5d69b460834ae114b400c0372a6bf"],
      ["keiko_git_diff", "0d3a0f35cca521a4883ce70ad847f2585425483ae0d9c58d8ff6cea14119c079"],
      // #3902 AC2: `unstage` joined the redeemable kinds and the proposal-id prefixes.
      ["keiko_git_execute", "e4f2a410a7b4af87cc0f81faa436eab0e109dbcf33ae050c45cccb64e4dc127a"],
      ["keiko_git_push", "d746974fa9afd5e951f76f9af38954b0ad7f436f2120dc974da65e5ee39f856f"],
      // #3902 AC2: staging carries the explicit `unstage` choice.
      ["keiko_git_stage", "eaa36b867c5ea7c8721ccd17b973124195c6361182dd44ed935963341ee74f69"],
      ["keiko_git_status", "d746974fa9afd5e951f76f9af38954b0ad7f436f2120dc974da65e5ee39f856f"],
      // #3902 AC2: the governed fetch / fast-forward pull, captured from the producer.
      ["keiko_git_sync", "fa0f6ff1b09f36182eceb06bd3b72e028f5d71accf1a597c24ab3549f060b228"],
      ["keiko_pull_request", "3a1a2638bddc571a74a54ff53556219b1ead22034797cd62f683b2abd7ab8ef1"],
      [
        "keiko_repository_search",
        "c793976afbd7705d6dcfc9c82a6568b63162c506f7ba5aeb22a7909bd7fc87dc",
      ],
      ["keiko_research_fetch", "af805d28c78e78e6e103cd7e0964a51f9f8198660b9882dc077b989a6ebfcf2d"],
      ["keiko_skill", "6fe6bd523b0b52035e62c565bb047b24906161d97f549b320b28c2099a1ddd67"],
      ["keiko_skill_discover", "d746974fa9afd5e951f76f9af38954b0ad7f436f2120dc974da65e5ee39f856f"],
      // 2026-11-02: `packageDir` joined the verifier (a nested package.json of a monorepo), a
      // deliberate schema change regenerated from the producer.
      ["keiko_verification", "20aef7c72289db95ad8635cfcb46c37eb7c3256ed2497622630990a916f5cef9"],
      [
        "keiko_workspace_discover",
        "908a32e65f39462dc43df60ccccbf6e0dee4740b9421a84e7e145c485a4e2da4",
      ],
      ["keiko_workspace_read", "29233b25ff1788400500ee0ec33c7ef915a016ea8646c5d9884bac699a618503"],
      ["question", "c5e745bc20ee80f7cbad35122b5e3b58db1c6b863821ec26ef203d1e94c451a3"],
    ]);
    const chat = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "ask and read" }],
        tools: modelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
    );

    expect(result).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0]?.[0]).toMatchObject({ modelId: "azure-coding-model" });
  });

  it("dispatches the model and reasoning effort bound to the authenticated run", async () => {
    const chat = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("qwen-coder")),
    );
    const selectedConfig: GatewayConfig = {
      ...configValue(provider(), capability()),
      providers: [
        provider(),
        provider({ modelId: "qwen-coder", endpointStyle: "openai-compatible" }),
      ],
      capabilities: [capability(), capability({ id: "qwen-coder" })],
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({
          ok: true,
          binding: {
            runId: "run-qwen",
            modelProfileId: "qwen-coder",
            reasoningEffort: "high",
          },
        }),
        () => chat,
      ),
      config: selectedConfig,
    };

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "use the selected model" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 200 });
    expect(chat.mock.calls[0]?.[0]).toMatchObject({
      modelId: "qwen-coder",
      reasoningEffort: "high",
    });
  });

  // #4698 R10 and review: a model call that reaches a paused run waits at the run's ONE pause gate
  // for Resume, holding no gateway slot and booking nothing; Resume sends it back through the whole
  // admission (the run and its live gateway profile).
  it("holds a model call of a paused run outside the gateway's slots until Resume, then admits it afresh", async () => {
    vi.stubEnv(MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV, "1");
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const run = controllablePauseGate();
    const authenticate = vi.fn(() => ({
      ok: true,
      binding: { runId: "run-paused", modelProfileId: "coding" },
    }));
    const base = runtimeGatewayDeps(authenticate, () => chat);
    const admitModelCall = vi.fn(() => ({ ok: true, runId: "run-paused" }));
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        enterPause: run.enterPause,
        admitModelCall,
      },
    } as unknown as UiHandlerDeps;
    const request = (): RouteContext =>
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "wait for resume" }],
        tools: modelVisibleTools(),
      });

    const pending = handleCodingSidecarGatewayChatCompletions(request(), deps);
    await vi.waitFor(() => {
      expect(run.gate.held).toBe(1);
    });
    expect(admitModelCall).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    const authenticatedBeforeResume = authenticate.mock.calls.length;
    run.resume();
    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(authenticate.mock.calls.length).toBeGreaterThan(authenticatedBeforeResume);
    expect(admitModelCall).toHaveBeenCalledOnce();
    expect(chat).toHaveBeenCalledOnce();
    expect(run.gate.places).toBe(0);
  });

  it.each([false, true])(
    "holds a local Ask Human reply at a late Pause (SSE %s)",
    async (stream) => {
      const run = controllablePauseGate();
      run.resume();
      const reached = deferred<"held">();
      const authenticate = vi.fn(() => ({
        ok: true,
        binding: { runId: "run-paused", modelProfileId: "coding" },
      }));
      const provider = vi.fn(() => Promise.reject(new Error("Unexpected productive call.")));
      const base = runtimeGatewayDeps(authenticate, () => provider);
      const enterPause: CodingRunPauseEnter = (...args) => {
        const pass = run.enterPause(...args);
        if (pass === undefined) return undefined;
        return {
          ...pass,
          waitSend: (signal): ReturnType<typeof pass.waitSend> => {
            reached.resolve("held");
            return pass.waitSend(signal);
          },
        };
      };
      const deps = {
        ...base,
        runtimeCapabilityAuthenticator: { ...base.runtimeCapabilityAuthenticator, enterPause },
      } as unknown as UiHandlerDeps;
      vi.spyOn(askHumanGateway, "workbenchAskHumanGateway").mockImplementationOnce(
        async (
          _product,
          _runId,
          _messages,
          current,
          afterRead,
        ): Promise<askHumanGateway.WorkbenchGatewayDisposition> => {
          expect(await afterRead?.()).toBe(true);
          run.pause();
          return { kind: "stop-step", current: current ?? ((): boolean => false) };
        },
      );
      const response = mockResponse({ captureBody: true });
      const request = authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "Check the handbook." }],
        tools: modelVisibleTools(),
        stream,
      });
      const task = handleCodingSidecarGatewayChatCompletions(
        { ...request, res: response.res },
        deps,
      );
      try {
        const boundary = await Promise.race([reached.promise, task.then(() => "replied")]);
        expect(boundary).toBe("held");
        expect(response.body()).toBe("");
      } finally {
        run.resume();
        await task;
      }
      expect(response.statusCode()).toBe(200);
      expect(response.body()).toContain('"finish_reason":"stop"');
      expect(response.body()).toContain('"content":"Ask Human"');
      expect(response.body()).toContain('"completion_tokens":0');
      expect(provider).not.toHaveBeenCalled();
    },
  );

  it("writes a large local status reply before releasing its guarded route", async () => {
    const model = "\u6f22".repeat(200);
    const authenticate = vi.fn(() => ({
      ok: true,
      binding: { runId: "run-ask-human", modelProfileId: "coding" },
    }));
    const providerCall = vi.fn(() => Promise.reject(new Error("Unexpected productive call.")));
    const base = runtimeGatewayDeps(authenticate, () => providerCall);
    const config = configValue(provider({ modelId: model }), capability({ id: model }));
    const deps = { ...base, config, gatewayConfig: freshServingHolder(config) };
    vi.spyOn(askHumanGateway, "workbenchAskHumanGateway").mockResolvedValueOnce({
      kind: "status-step",
      current: () => true,
      call: {
        id: `call_msg_${"1".repeat(26)}`,
        name: "keiko_ask_human_ask_human_status",
        arguments: { requestId: "00000000-0000-0000-0000-000000000000" },
      },
    });
    const response = mockResponse({ captureBody: true });
    const request = authenticatedContext({
      model: "coding",
      messages: [{ role: "user", content: "Check the handbook." }],
      tools: modelVisibleTools(),
    });
    request.req.headers["accept-encoding"] = "gzip";
    await handleCodingSidecarGatewayChatCompletions({ ...request, res: response.res }, deps);
    expect(response.headers.has("content-encoding")).toBe(false);
    expect(response.res.writableEnded).toBe(true);
    expect(Buffer.byteLength(response.body())).toBeGreaterThan(1024);
    expect(JSON.parse(response.body())).toMatchObject({
      model,
      choices: [{ finish_reason: "tool_calls" }],
    });
    expect(providerCall).not.toHaveBeenCalled();
  });

  it.each(["hold", "aborted"] as const)(
    "keeps an unconfirmed Ask Human %s response from ending the native step successfully",
    async (state) => {
      const authenticate = vi.fn(() => ({
        ok: true,
        binding: { runId: "run-ask-human", modelProfileId: "coding" },
      }));
      const providerCall = vi.fn(() => Promise.reject(new Error("Unexpected productive call.")));
      const deps = runtimeGatewayDeps(authenticate, () => providerCall);
      const response = mockResponse({ captureBody: true });
      const context = authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "Check the handbook." }],
        tools: modelVisibleTools(),
      });
      vi.spyOn(askHumanGateway, "workbenchAskHumanGateway").mockImplementationOnce(
        (
          _product,
          _runId,
          _messages,
          current,
        ): Promise<askHumanGateway.WorkbenchGatewayDisposition> => {
          if (state === "hold") return Promise.resolve({ kind: "hold" });
          context.req.emit("aborted");
          return Promise.resolve({ kind: "stop-step", current: current ?? ((): boolean => false) });
        },
      );
      const result = await handleCodingSidecarGatewayChatCompletions(
        { ...context, res: response.res },
        deps,
      );
      expect(result).toMatchObject({ status: state === "hold" ? 409 : 403 });
      expect(response.body()).toBe("");
      expect(providerCall).not.toHaveBeenCalled();
    },
  );

  // #4698 review: a call that waited for its gate place met the pause, so after Resume it is
  // admitted afresh (its run, live profile and route), never on what it read before the pause.
  it("admits afresh a call that waited for its place at a full paused gate", async () => {
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const run = controllablePauseGate();
    const authenticate = vi.fn(() => ({
      ok: true,
      binding: { runId: "run-gated-0001", modelProfileId: "coding" },
    }));
    const base = runtimeGatewayDeps(authenticate, () => chat);
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        enterPause: run.enterPause,
      },
    } as unknown as UiHandlerDeps;
    const places = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      run.enterPause("capability", { kind: "model", correlationId: "corr-filler" }),
    );
    const pending = handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "queued" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );
    await vi.waitFor(() => {
      expect(run.gate.held).toBe(1);
    });
    const authenticatedWhileQueued = authenticate.mock.calls.length;
    run.resume();
    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(authenticate.mock.calls.length).toBeGreaterThan(authenticatedWhileQueued);
    for (const place of places) place?.release();
  });

  // #4698 review: a run paused again while its resumed call waited for a gateway slot holds that
  // call again once it has the slot; nothing is sent while the run is paused.
  it("holds a resumed call again when its run is paused while it waits for a gateway slot", async () => {
    vi.stubEnv(MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV, "1");
    const paused = controllablePauseGate();
    const running = controllablePauseGate();
    running.resume();
    let freeSlot: () => void = () => undefined;
    const slotHeld = new Promise<void>((resolve) => {
      freeSlot = resolve;
    });
    const sent: string[] = [];
    const chat = vi.fn(async (request: GatewayRequest) => {
      const content = request.messages.at(-1)?.content;
      if (content === "holds the slot") await slotHeld;
      sent.push(String(content));
      return assistantResponse(request.modelId);
    });
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-gated-0001", modelProfileId: "coding" } }),
      () => chat,
    );
    const enterPause = vi.fn(paused.enterPause);
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: { ...base.runtimeCapabilityAuthenticator, enterPause },
    } as unknown as UiHandlerDeps;
    const ask = (content: string): RouteContext =>
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content }],
        tools: modelVisibleTools(),
      });
    const held = handleCodingSidecarGatewayChatCompletions(ask("paused call"), deps);
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(1);
    });
    enterPause.mockImplementation(running.enterPause);
    const occupying = handleCodingSidecarGatewayChatCompletions(ask("holds the slot"), deps);
    await vi.waitFor(() => {
      expect(chat).toHaveBeenCalledOnce();
    });
    paused.resume();
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(0);
    });
    paused.pause();
    freeSlot();
    await expect(occupying).resolves.toMatchObject({ status: 200 });
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(1);
    });
    expect(sent).toEqual(["holds the slot"]);
    paused.resume();
    await expect(held).resolves.toMatchObject({ status: 200 });
    expect(sent).toEqual(["holds the slot", "paused call"]);
  });

  // #4698 lab audit: a queued call's receive deadline stays held from its wait for a gate place
  // through its wait for a gateway slot, until its body is read.
  it("holds a queued call's receive deadline through its wait for a gateway slot", async () => {
    vi.stubEnv(MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV, "1");
    const paused = controllablePauseGate();
    const running = controllablePauseGate();
    running.resume();
    let freeSlot: () => void = () => undefined;
    const slotHeld = new Promise<void>((resolve) => {
      freeSlot = resolve;
    });
    const chat = vi.fn(async (request: GatewayRequest) => {
      if (request.messages.at(-1)?.content === "holds the slot") await slotHeld;
      return assistantResponse(request.modelId);
    });
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-gated-0001", modelProfileId: "coding" } }),
      () => chat,
    );
    const enterPause = vi.fn(paused.enterPause);
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: { ...base.runtimeCapabilityAuthenticator, enterPause },
    } as unknown as UiHandlerDeps;
    const ask = (content: string): RouteContext =>
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content }],
        tools: modelVisibleTools(),
      });
    const places = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      paused.enterPause("capability", { kind: "model", correlationId: "corr-filler" }),
    );
    const queued = handleCodingSidecarGatewayChatCompletions(ask("queued call"), deps);
    await vi.waitFor(() => {
      expect(paused.gate.receiveHolds).toBe(1);
    });
    enterPause.mockImplementation(running.enterPause);
    const occupying = handleCodingSidecarGatewayChatCompletions(ask("holds the slot"), deps);
    await vi.waitFor(() => {
      expect(chat).toHaveBeenCalledOnce();
    });
    paused.resume();
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(0);
    });
    // Let the resumed call reach its wait for the gateway slot before reading the hold.
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    // Placed at the gate, now waiting for the gateway slot: the hold still stands.
    expect(paused.gate.receiveHolds).toBe(1);
    freeSlot();
    await expect(occupying).resolves.toMatchObject({ status: 200 });
    await expect(queued).resolves.toMatchObject({ status: 200 });
    expect(paused.gate.receiveHolds).toBe(0);
    for (const place of places) place?.release();
  });

  // #4698 review: the wait for a gateway slot is bound to the run, not only to the connection: a run
  // that ends while its resumed call waits for a slot ends that call at once.
  it("ends a call's wait for a gateway slot when its run ends", async () => {
    vi.stubEnv(MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV, "1");
    const paused = controllablePauseGate();
    const running = controllablePauseGate();
    running.resume();
    let freeSlot: () => void = () => undefined;
    const slotHeld = new Promise<void>((resolve) => {
      freeSlot = resolve;
    });
    const chat = vi.fn(async (request: GatewayRequest) => {
      if (request.messages.at(-1)?.content === "holds the slot") await slotHeld;
      return assistantResponse(request.modelId);
    });
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-gated-0001", modelProfileId: "coding" } }),
      () => chat,
    );
    const runEnded = new AbortController();
    const release = vi.fn();
    const enterPause = vi.fn(paused.enterPause);
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        enterPause,
        watchRun: (): CodingRunLiveness => ({
          admits: () => true,
          signal: runEnded.signal,
          release,
        }),
      },
    } as unknown as UiHandlerDeps;
    const ask = (content: string): RouteContext =>
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content }],
        tools: modelVisibleTools(),
      });
    const pausedCtx = ask("paused call");
    const held = handleCodingSidecarGatewayChatCompletions(pausedCtx, deps);
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(1);
    });
    enterPause.mockImplementation(running.enterPause);
    const occupying = handleCodingSidecarGatewayChatCompletions(ask("holds the slot"), deps);
    await vi.waitFor(() => {
      expect(chat).toHaveBeenCalledOnce();
    });
    paused.resume();
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(0);
    });
    let answered = false;
    void held.then(() => {
      answered = true;
    });
    runEnded.abort();
    // The run ended (Stop): its call ends as an interruption, so it is answered only once its
    // caller left, never before (#4698 lab audit).
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    pausedCtx.res.emit("close");
    await expect(held).resolves.toMatchObject({
      status: 403,
      body: { error: { code: "CODING_RUN_PAUSE_ENDED" } },
    });
    expect(chat).toHaveBeenCalledOnce();
    freeSlot();
    await expect(occupying).resolves.toMatchObject({ status: 200 });
    expect(release).toHaveBeenCalled();
  });

  it("serves another request while a paused run's call is held, even at one gateway slot", async () => {
    vi.stubEnv(MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV, "1");
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const paused = controllablePauseGate();
    const running = controllablePauseGate();
    running.resume();
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-paused", modelProfileId: "coding" } }),
      () => chat,
    );
    const enterPause = vi.fn(paused.enterPause);
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: { ...base.runtimeCapabilityAuthenticator, enterPause },
    } as unknown as UiHandlerDeps;
    const body = {
      model: "coding",
      messages: [{ role: "user", content: "held" }],
      tools: modelVisibleTools(),
    };
    const held = handleCodingSidecarGatewayChatCompletions(authenticatedContext(body), deps);
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(1);
    });
    enterPause.mockImplementation(running.enterPause);
    await expect(
      handleCodingSidecarGatewayChatCompletions(authenticatedContext(body), deps),
    ).resolves.toMatchObject({ status: 200 });
    paused.resume();
    await expect(held).resolves.toMatchObject({ status: 200 });
  });

  it("ends a model call whose caller left during the pause as an interruption, without admitting it", async () => {
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const run = controllablePauseGate();
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-stopped", modelProfileId: "coding" } }),
      () => chat,
    );
    const admitModelCall = vi.fn(() => ({ ok: true, runId: "run-stopped" }));
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        enterPause: run.enterPause,
        admitModelCall,
      },
    } as unknown as UiHandlerDeps;
    const ctx = authenticatedContext({
      model: "coding",
      messages: [{ role: "user", content: "stopped while held" }],
      tools: modelVisibleTools(),
    });
    const pending = handleCodingSidecarGatewayChatCompletions(ctx, deps);
    await vi.waitFor(() => {
      expect(run.gate.held).toBe(1);
    });
    ctx.res.emit("close");
    const answer = await pending;
    expect(answer).toMatchObject({
      status: 403,
      body: { error: { code: "CODING_RUN_PAUSE_ENDED" } },
    });
    expect(admitModelCall).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    expect(run.gate.places).toBe(0);
  });

  it("holds every physical send of a call already in flight while its run is paused (#4698 lab audit)", async () => {
    const run = controllablePauseGate();
    run.resume();
    const sends: string[] = [];
    const chat = vi.fn(async (request: GatewayCallRequest) => {
      // The person pauses the run while the call is in flight (a provider retry is due).
      run.pause();
      expect(request.sendGate?.held()).toBe(true);
      const released = request.sendGate?.released(request.cancellationSignal);
      await vi.waitFor(() => {
        expect(run.gate.held).toBe(1);
      });
      sends.push("held");
      run.resume();
      await released;
      expect(request.sendGate?.held()).toBe(false);
      sends.push("sent");
      return assistantResponse(request.modelId);
    });
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-gated-0001", modelProfileId: "coding" } }),
      () => chat,
    );
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        enterPause: run.enterPause,
      },
    } as unknown as UiHandlerDeps;
    const ctx = authenticatedContext({
      model: "coding",
      messages: [{ role: "user", content: "in flight" }],
      tools: modelVisibleTools(),
    });
    await expect(handleCodingSidecarGatewayChatCompletions(ctx, deps)).resolves.toMatchObject({
      status: 200,
    });
    expect(sends).toEqual(["held", "sent"]);
  });

  it("gives the gateway slot back while a paused run holds its in-flight calls (#4698 lab audit)", async () => {
    vi.stubEnv(MAX_ACTIVE_CODING_GATEWAY_REQUESTS_ENV, "2");
    const paused = controllablePauseGate();
    paused.resume();
    const running = controllablePauseGate();
    running.resume();
    const heldSends: Promise<void>[] = [];
    const chat = vi.fn(async (request: GatewayCallRequest) => {
      if (request.messages.at(-1)?.content === "held in flight") {
        paused.pause();
        const released = request.sendGate?.released(request.cancellationSignal);
        if (released !== undefined) heldSends.push(released);
        await released;
      }
      return assistantResponse(request.modelId);
    });
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-gated-0001", modelProfileId: "coding" } }),
      () => chat,
    );
    const enterPause = vi.fn(paused.enterPause);
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: { ...base.runtimeCapabilityAuthenticator, enterPause },
    } as unknown as UiHandlerDeps;
    const ask = (content: string): RouteContext =>
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content }],
        tools: modelVisibleTools(),
      });
    // Both slots go to the paused run's in-flight calls, which its pause then holds.
    const held = [
      handleCodingSidecarGatewayChatCompletions(ask("held in flight"), deps),
      handleCodingSidecarGatewayChatCompletions(ask("held in flight"), deps),
    ];
    await vi.waitFor(() => {
      expect(paused.gate.held).toBe(2);
    });
    // Another run still gets a slot.
    enterPause.mockImplementation(running.enterPause);
    await expect(
      handleCodingSidecarGatewayChatCompletions(ask("another run"), deps),
    ).resolves.toMatchObject({ status: 200 });
    paused.resume();
    await expect(Promise.all(held)).resolves.toEqual([
      expect.objectContaining({ status: 200 }),
      expect.objectContaining({ status: 200 }),
    ]);
    expect(heldSends).toHaveLength(2);
  });

  it("ends an in-flight call as the run stopping when its pause ends without Resume (#4698 lab audit)", async () => {
    const run = controllablePauseGate();
    run.resume();
    let ended: unknown;
    const chat = vi.fn(async (request: GatewayCallRequest) => {
      run.pause();
      const released = request.sendGate?.released(request.cancellationSignal);
      await vi.waitFor(() => {
        expect(run.gate.held).toBe(1);
      });
      // Stop: the run no longer holds and never resumes.
      run.gate.supersede(run.gate.mark());
      try {
        await released;
      } catch (error) {
        ended = error;
      }
      expect(request.cancellationSignal?.aborted).toBe(true);
      throw ended;
    });
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-gated-0001", modelProfileId: "coding" } }),
      () => chat,
    );
    const sink = captureServerLog("info");
    onTestFinished(resetServerLogger);
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        enterPause: run.enterPause,
      },
    } as unknown as UiHandlerDeps;
    const ctx = authenticatedContext({
      model: "coding",
      messages: [{ role: "user", content: "stopped in flight" }],
      tools: modelVisibleTools(),
    });
    const answer = await handleCodingSidecarGatewayChatCompletions(ctx, deps);
    expect(ended).toBeInstanceOf(CancelledError);
    expect(answer).not.toMatchObject({ status: 200 });
    // The run stopping is no failed turn: the outcome is a cancellation by the run, nothing else.
    expect(
      sink.events.filter((event) => event.op === "coding-sidecar.gateway.turn-failed"),
    ).toEqual([]);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome")?.extra,
    ).toMatchObject({ outcome: "cancelled", cancellationCause: "run-stopped" });
  });

  it.each(["coding", "coding-safe-openai-compatible"])(
    "treats %s as a runtime transport model id",
    async (modelProfileId) => {
      const chat = vi.fn((request: GatewayRequest) =>
        Promise.resolve(assistantResponse(request.modelId)),
      );
      const deps = runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-alias", modelProfileId } }),
        () => chat,
      );

      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "use the configured safe model" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );

      expect(result).toMatchObject({ status: 200 });
      expect(chat).toHaveBeenCalledOnce();
      expect(chat.mock.calls[0]?.[0].modelId).toBe("azure-coding-model");
    },
  );

  it("keeps the safe runtime transport profile usable without a readiness registry", async () => {
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const deps = runtimeGatewayDeps(
      () => ({
        ok: true,
        binding: {
          runId: "run-live",
          adapterKind: "model-gateway-sidecar",
          modelProfileId: "coding-safe-openai-compatible",
        },
      }),
      () => chat,
      undefined,
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "live runtime task" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0]?.[0].modelId).toBe("azure-coding-model");
  });

  it("fails closed when the verification schema allows extra arguments", async () => {
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const tools = modelVisibleTools(
      PINNED_MODEL_VISIBLE_TOOLS.map((tool) =>
        tool.name === "keiko_verification"
          ? { ...tool, parameters: { ...tool.parameters, additionalProperties: true } }
          : tool,
      ),
    );
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "verify" }],
        tools,
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
    );

    expect(result).toMatchObject({ status: 403 });
    expect(chat).not.toHaveBeenCalled();
  });

  it("denies selected-upstream and arbitrary model ids on the authenticated runtime lane", async () => {
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    for (const model of [undefined, "azure-coding-model", "other-profile-model"]) {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model,
          messages: [{ role: "user", content: "continue" }],
          tools: modelVisibleTools(),
        }),
        runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-1" } }),
          () => chat,
        ),
      );
      expect(result).toMatchObject({
        status: 400,
        body: { error: { code: "INVALID_MODEL" } },
      });
    }
    expect(chat).not.toHaveBeenCalled();
  });

  // #3903 AC1 (owner decision 2026-10-25): on the native profile an agent may name another model the
  // gateway serves; the request runs on that model's own profile. The run's upstream id and any
  // model the gateway does not serve stay refused.
  it("routes a native agent's own gateway model to that model and refuses every other id", async () => {
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const readiness = createOpenCodeGatewayReadinessRegistry("native");
    const config: GatewayConfig = {
      providers: [provider(), provider({ modelId: "small-coding-model" })],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      capabilities: [capability(), capability({ id: "small-coding-model" })],
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
        readiness,
      ),
      config,
      gatewayConfig: freshServingHolder(config),
    } as unknown as UiHandlerDeps;
    const ask = (model: string): ReturnType<typeof handleCodingSidecarGatewayChatCompletions> =>
      handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model,
          messages: [{ role: "user", content: "explore" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
    expect(await ask("small-coding-model")).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledOnce();
    expect(chat.mock.calls[0]?.[0].modelId).toBe("small-coding-model");
    for (const model of ["azure-coding-model", "unserved-model"])
      expect(await ask(model), model).toMatchObject({
        status: 400,
        body: { error: { code: "INVALID_MODEL" } },
      });
    expect(chat).toHaveBeenCalledOnce();
  });

  it("observes readiness only after authenticated exact tool-contract validation", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const signal = new AbortController().signal;
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const observed = readiness.waitForObservedRequest("run-1", signal);
    const exact = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
        tools: modelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
        readiness,
      ),
    );
    expect(exact).toMatchObject({
      status: 200,
      body: {
        choices: [{ message: { content: "Ready." }, finish_reason: "stop" }],
      },
    });
    await expect(observed).resolves.toBe(true);
    expect(chat).not.toHaveBeenCalled();

    const duplicate = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "normal turn" }],
        tools: modelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
        readiness,
      ),
    );
    expect(duplicate).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledOnce();

    const driftAbort = new AbortController();
    let driftSettled = false;
    const driftPending = readiness
      .waitForObservedRequest("run-2", driftAbort.signal)
      .finally(() => {
        driftSettled = true;
      });
    const drifted = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
        tools: modelVisibleTools().slice(0, 2),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-2" } }),
        () => chat,
        readiness,
      ),
    );
    expect(drifted).toMatchObject({ status: 403 });
    // A drifted contract never observes readiness. Since #3603 (PR #3617 review) the refused
    // readiness prompt also ends the challenge at once, unobserved, instead of leaving it to wait out
    // the start timeout: a deterministic refusal cannot turn into an observed request later.
    await expect(driftPending).resolves.toBe(false);
    expect(driftSettled).toBe(true);
    expect(readiness.isVerified("run-2")).toBe(false);
    driftAbort.abort();
    const afterAbortedReadiness = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "normal after aborted readiness" }],
        tools: modelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-2" } }),
        () => chat,
        readiness,
      ),
    );
    expect(afterAbortedReadiness).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledTimes(2);

    const crossAbort = new AbortController();
    let crossSettled = false;
    const crossPending = readiness
      .waitForObservedRequest("run-a", crossAbort.signal)
      .finally(() => {
        crossSettled = true;
      });
    const crossRun = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "normal cross-run turn" }],
        tools: modelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-b" } }),
        () => chat,
        readiness,
      ),
    );
    expect(crossRun).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledTimes(3);
    await Promise.resolve();
    expect(crossSettled).toBe(false);
    crossAbort.abort();
    await expect(crossPending).resolves.toBe(false);
  });

  it("emits only a closed reason when the authenticated runtime tool contract is rejected", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = {
      ...runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-1" } })),
      diagnostics,
    };

    for (const [tools, code] of [
      [undefined, "CODING_GATEWAY_TOOL_CONTRACT_MISSING"],
      [[], "CODING_GATEWAY_TOOL_CONTRACT_EMPTY"],
      [modelVisibleTools().slice(0, 2), "CODING_GATEWAY_TOOL_CONTRACT_DRIFT"],
    ] as const) {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "private runtime content" }],
          ...(tools === undefined ? {} : { tools }),
        }),
        deps,
      );
      expect(result).toMatchObject({ status: 403 });
      expect(diagnostics.record).toHaveBeenLastCalledWith(
        expect.objectContaining({
          source: "coding-sidecar-gateway.tool-contract",
          errorClass: "CodingSidecarGatewayToolContractRejection",
          message: "coding-sidecar-gateway-tool-contract-rejected",
          code,
        }),
      );
    }
    expect(diagnostics.record).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private runtime content");
  });

  it("emits the tool-adoption-gap diagnostic once per run for keiko_*-free governed histories", async () => {
    // #2680 live-probe fingerprint: many model requests, zero keiko_* facade calls. The
    // diagnostic is observability only — the request must keep flowing to the model — and a
    // persisting gap must not flood the operator log with one record per request.
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
        readiness,
      ),
      diagnostics,
    };
    const send = async (): Promise<void> => {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: adoptionGapMessages(3),
          tools: modelVisibleTools(),
        }),
        deps,
      );
      expect(result).toMatchObject({ status: 200 });
    };
    const adoptionRecords = (): readonly ServerDiagnosticRecord[] =>
      diagnostics.record.mock.calls
        .map(([record]) => record)
        .filter((record) => record.code === "CODING_GATEWAY_TOOL_ADOPTION_GAP");

    await send();
    await send();
    expect(chat).toHaveBeenCalledTimes(2);
    expect(adoptionRecords()).toHaveLength(1);
    expect(adoptionRecords()[0]).toMatchObject({
      source: "coding-sidecar-gateway.tool-adoption",
      errorClass: "CodingSidecarGatewayToolAdoptionGap",
      message: "coding-sidecar-gateway-tool-adoption-gap",
    });
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private");

    // A disposed run releases the mark; the next run's gap is diagnosable again.
    readiness.clear("run-1");
    await send();
    expect(adoptionRecords()).toHaveLength(2);
  });

  it("keeps planning-only todowrite loops inside the tool-adoption-gap fingerprint", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
      diagnostics,
    };
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: adoptionGapMessages(3, "todowrite"),
        tools: modelVisibleTools(),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 200 });
    expect(
      diagnostics.record.mock.calls.some(
        ([record]) => record.code === "CODING_GATEWAY_TOOL_ADOPTION_GAP",
      ),
    ).toBe(true);
  });

  it("stays silent below the adoption threshold and once one keiko_* call is in the history", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
      diagnostics,
    };
    for (const messages of [
      adoptionGapMessages(1),
      adoptionGapMessages(3, "keiko_workspace_read"),
    ]) {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({ model: "coding", messages, tools: modelVisibleTools() }),
        deps,
      );
      expect(result).toMatchObject({ status: 200 });
    }
    expect(
      diagnostics.record.mock.calls.some(
        ([record]) => record.code === "CODING_GATEWAY_TOOL_ADOPTION_GAP",
      ),
    ).toBe(false);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it("never fingerprints an empty or threshold-minus-one history", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
      diagnostics,
    };
    // The gap fires at TOOL_ADOPTION_GAP_MESSAGE_THRESHOLD (9) messages; the builder only yields
    // odd counts, so the exact 8-message boundary is constructed inline alongside the empty case.
    const thresholdMinusOne: readonly unknown[] = [
      { role: "system", content: "governed prompt" },
      { role: "system", content: "environment" },
      { role: "user", content: "private task content" },
      { role: "assistant", content: "private analysis 0" },
      { role: "user", content: "next" },
      { role: "assistant", content: "private analysis 1" },
      { role: "user", content: "next" },
      { role: "assistant", content: "private analysis 2" },
    ];
    expect(thresholdMinusOne).toHaveLength(8);
    for (const messages of [[] as readonly unknown[], thresholdMinusOne]) {
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({ model: "coding", messages, tools: modelVisibleTools() }),
        deps,
      );
    }
    expect(
      diagnostics.record.mock.calls.some(
        ([record]) => record.code === "CODING_GATEWAY_TOOL_ADOPTION_GAP",
      ),
    ).toBe(false);
  });

  // #3603: the route refused the gateway challenge's request with a deterministic 400, and the
  // handshake waited 120 s for an observed request that could never come before it failed.
  it("ends a pending gateway challenge at once when the route refuses its request", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const observed = readiness.waitForObservedRequest("run-1", new AbortController().signal);
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-1" } }),
      undefined,
      readiness,
    );
    const refused = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "not-the-run-model",
        messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
        tools: modelVisibleTools(),
      }),
      deps,
    );
    expect(refused).toMatchObject({ status: 400 });
    await expect(observed).resolves.toBe(false);
    expect(readiness.isVerified("run-1")).toBe(false);
  });

  // PR #3617 review: the readiness prompt refused for its tool set ends the challenge at once too.
  it("ends a pending gateway challenge at once when the readiness prompt's tool set is refused", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const observed = readiness.waitForObservedRequest("run-1", new AbortController().signal);
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-1" } }),
      undefined,
      readiness,
    );
    const refused = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
        tools: modelVisibleTools().slice(0, 2),
      }),
      deps,
    );
    expect(refused).toMatchObject({ status: 403 });
    await expect(observed).resolves.toBe(false);
  });

  // A side request the runtime sends meanwhile, a title or compaction call, is not the challenge:
  // its refusal leaves the challenge waiting for the readiness prompt.
  it("leaves a pending gateway challenge waiting when the route refuses a side request", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const observed = readiness.waitForObservedRequest("run-1", new AbortController().signal);
    let settled = false;
    void observed.then(() => {
      settled = true;
    });
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-1" } }),
      undefined,
      readiness,
    );
    for (const tools of [modelVisibleTools(), modelVisibleTools().slice(0, 2)]) {
      const refused = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: tools.length === 2 ? "coding" : "not-the-run-model",
          messages: [{ role: "user", content: "generate a title for this session" }],
          tools,
        }),
        deps,
      );
      expect(refused).toMatchObject({ status: tools.length === 2 ? 403 : 400 });
    }
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(readiness.claim("run-1")).toBe(true);
    await expect(observed).resolves.toBe(true);
  });

  it("leaves a run without a pending challenge untouched when a later request is refused", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    readiness.refuseChallenge("run-1");
    const controller = new AbortController();
    const observed = readiness.waitForObservedRequest("run-1", controller.signal);
    let settled = false;
    void observed.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(readiness.claim("run-1")).toBe(true);
    await expect(observed).resolves.toBe(true);
  });

  it("admits tool-free compaction only after the exact runtime handshake and before disposal", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const controller = new AbortController();
    const observed = readiness.waitForObservedRequest("run-1", controller.signal);
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-1" } }),
      () => chat,
      readiness,
    );
    const request = (
      tools?: readonly ModelVisibleRequestTool[],
      content = "bounded private runtime content",
    ): RouteContext =>
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content }],
        ...(tools === undefined ? {} : { tools }),
      });

    expect(await handleCodingSidecarGatewayChatCompletions(request(), deps)).toMatchObject({
      status: 403,
    });
    expect(readiness.isVerified("run-1")).toBe(false);
    expect(
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [
            { role: "system", content: "native injected system instruction" },
            { role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT },
          ],
          tools: modelVisibleTools(),
        }),
        deps,
      ),
    ).toMatchObject({ status: 200 });
    await expect(observed).resolves.toBe(true);
    expect(readiness.isVerified("run-1")).toBe(true);
    readiness.clear("run-1", true);

    expect(await handleCodingSidecarGatewayChatCompletions(request(), deps)).toMatchObject({
      status: 200,
    });
    expect(chat).toHaveBeenCalledOnce();
    expect(await handleCodingSidecarGatewayChatCompletions(request([]), deps)).toMatchObject({
      status: 403,
    });

    readiness.clear("run-1");
    expect(readiness.isVerified("run-1")).toBe(false);
    expect(await handleCodingSidecarGatewayChatCompletions(request(), deps)).toMatchObject({
      status: 403,
    });
    expect(chat).toHaveBeenCalledOnce();
  });

  it("forwards a real exact-tool runtime turn and verifies the run for later compaction", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-1" } }),
      () => chat,
      readiness,
    );

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "real user task" }],
          tools: modelVisibleTools(),
        }),
        deps,
      ),
    ).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledOnce();
    expect(readiness.isVerified("run-1")).toBe(true);

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "compaction follow-up" }],
        }),
        deps,
      ),
    ).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  // A real OpenCode 2.0.10 schema capture must pass the route-level contract gate.
  it("accepts the real OpenCode 2.0.10 live-captured advertisement", async () => {
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "real user task" }],
        tools: realOpenCodeAdvertisedTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
    );
    expect(result).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledOnce();
  });

  it("canonicalizes key order but denies empty, drifted, unknown, and productive built-in tools", async () => {
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const acceptedWithReorderedKeys = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "continue" }],
        tools: modelVisibleTools(
          PINNED_MODEL_VISIBLE_TOOLS.map((tool) => ({
            name: tool.name,
            parameters: Object.fromEntries(Object.entries(tool.parameters).reverse()),
          })),
        ),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
      ),
    );
    expect(acceptedWithReorderedKeys).toMatchObject({ status: 200 });

    for (const tools of [
      modelVisibleTools().map((tool) => ({
        ...tool,
        function: { ...tool.function, parameters: {} },
      })),
      modelVisibleTools([
        ...PINNED_MODEL_VISIBLE_TOOLS.slice(0, 1),
        {
          name: "keiko_workspace_read",
          parameters: {
            ...pinnedToolSchema("keiko_workspace_read"),
            properties: { relativePath: { type: "string", minLength: 1 } },
          },
        },
        ...PINNED_MODEL_VISIBLE_TOOLS.slice(2, 3),
      ]),
      modelVisibleTools([
        ...PINNED_MODEL_VISIBLE_TOOLS,
        { name: "unknown_tool", parameters: pinnedToolSchema("question") },
      ]),
      modelVisibleTools([
        ...PINNED_MODEL_VISIBLE_TOOLS,
        { name: "bash", parameters: pinnedToolSchema("question") },
      ]),
    ]) {
      const denied = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "continue" }],
          tools,
        }),
        runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-1" } }),
          () => chat,
        ),
      );
      expect(denied).toMatchObject({ status: 403 });
    }
    expect(chat).toHaveBeenCalledOnce();
  });

  it("preserves assistant tool_calls and tool_call_id on continuation turns", async () => {
    const seen: GatewayRequest[] = [];
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [
          { role: "user", content: "read it" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: {
                  name: "keiko_workspace_read",
                  arguments: '{"relativePath":"src/a.ts"}',
                },
              },
            ],
          },
          { role: "tool", content: "result", tool_call_id: "call-1" },
        ],
        tools: v2ModelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        (): ((request: GatewayRequest) => Promise<NormalizedResponse>) =>
          (request: GatewayRequest): Promise<NormalizedResponse> => {
            seen.push(request);
            return Promise.resolve(assistantResponse("azure-coding-model"));
          },
      ),
    );

    expect(result).toMatchObject({ status: 200 });
    expect(seen[0]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          toolCalls: [expect.objectContaining({ id: "call-1" })],
        }),
        expect.objectContaining({ role: "tool", toolCallId: "call-1" }),
      ]),
    );
  });

  it("emits the pinned role, text, terminal, and done frame order for final text", async () => {
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [
          { role: "user", content: "finish" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call-edit",
                type: "function",
                function: {
                  name: "keiko_changeset_edit",
                  arguments: '{"changeset":{"patch":"bounded"}}',
                },
              },
            ],
          },
          { role: "tool", content: "completed", tool_call_id: "call-edit" },
        ],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const result = await handleCodingSidecarGatewayChatCompletions(
      context,
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
          Promise.resolve({ ...assistantResponse("azure-coding-model"), content: "Completed." }),
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          streamedResponse({ ...assistantResponse("azure-coding-model"), content: "Completed." }),
      ),
    );

    expect(result).toBe(STREAMING);
    expect(response.res.writableEnded).toBe(true);
    const frames = response
      .body()
      .trim()
      .split("\n\n")
      .map((frame) => frame.slice("data: ".length));
    expect(frames).toHaveLength(5);
    expect(JSON.parse(frames[0] ?? "null")).toMatchObject({
      choices: [{ delta: { role: "assistant" }, finish_reason: null }],
    });
    expect(JSON.parse(frames[1] ?? "null")).toMatchObject({
      choices: [{ delta: { content: "Completed." }, finish_reason: null }],
    });
    expect(JSON.parse(frames[2] ?? "null")).toMatchObject({
      choices: [{ delta: {}, finish_reason: "stop" }],
    });
    expect(JSON.parse(frames[3] ?? "null")).toMatchObject({
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    });
    expect(frames[4]).toBe("[DONE]");
  });

  it.each([
    ["error", false],
    ["error", true],
    ["content_filter", false],
    ["content_filter", true],
  ] as const)(
    "does not record an answer that finished with %s (streamed: %s) as an answered model call",
    async (finishReason, streamed) => {
      const record = vi.fn();
      const normalized: NormalizedResponse = {
        ...assistantResponse("azure-coding-model"),
        content: "Partial.",
        finishReason,
      };
      const runId = `run-non-serving-${finishReason}-${String(streamed)}`;
      const response = mockResponse({ captureBody: true });
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId } }),
          () => vi.fn(() => Promise.resolve(normalized)),
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
            streamedResponse(normalized),
        ),
        codingSidecarGatewayEvidenceAggregator: { record },
      } as UiHandlerDeps;
      await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            ...(streamed ? { stream: true } : {}),
            messages: [{ role: "user", content: "answer" }],
            tools: modelVisibleTools(),
          }),
          res: response.res,
        },
        deps,
      );
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ runId, outcome: "failed" }));
    },
  );

  it("retains positive completion usage when a streamed proxy answer has no usage", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const record = vi.fn();
    const normalized = {
      ...assistantResponse("azure-coding-model"),
      content: "Answered.",
      usage: { ...assistantResponse("azure-coding-model").usage, completionTokens: 0 },
    };
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "answer" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-no-usage" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          streamedResponse(normalized),
      ),
      codingSidecarGatewayEvidenceAggregator: { record },
    } as UiHandlerDeps;
    expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
    expect(response.body()).toContain('"completion_tokens":3');
    expect(record).toHaveBeenCalledWith({
      runId: "run-no-usage",
      outcome: "accepted",
      completionTokens: 3,
      outputBytes: 62,
    });
    const settled = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.usage-settled",
    );
    expect(settled?.extra).toMatchObject({
      source: "streamed-byte-estimate",
      completionTokens: 3,
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.usage-settled.line",
      formatActivityLogProofLine(settled ?? {}),
    );
    const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      runId: "run-no-usage",
      outcome: "accepted",
      completionTokens: 3,
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.outcome.line",
      formatActivityLogProofLine(outcome ?? {}),
    );
  });

  // #3907 AC3: serving answers update the observation time without changing its cached result.
  it("records a serving observation only for an accepted answer without repairing failures", async () => {
    const sink = captureServerLog("info");
    const answer = (deps: UiHandlerDeps): Promise<unknown> =>
      handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            stream: true,
            messages: [{ role: "user", content: "answer" }],
            tools: modelVisibleTools(),
          }),
          res: mockResponse({ captureBody: true }).res,
        },
        { ...deps, codingSidecarGatewayEvidenceAggregator: { record: vi.fn() } },
      );
    const base = (
      runId: string,
      finishReason: NormalizedResponse["finishReason"] = "stop",
    ): UiHandlerDeps =>
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          streamedResponse({
            ...assistantResponse("azure-coding-model"),
            content: "Done.",
            finishReason,
          }),
      );
    const expired = new Date(
      Date.now() - CONVERSATION_READINESS_CACHED_AFTER_MS - 60_000,
    ).toISOString();
    const withObservation = (
      runId: string,
      conversationReady: boolean,
      finishReason: NormalizedResponse["finishReason"] = "stop",
    ): {
      readonly deps: UiHandlerDeps;
      readonly holder: ReturnType<typeof probeVerifiedGatewayConfig>;
    } => {
      const deps = base(runId, finishReason);
      if (deps.config === undefined) throw new TypeError("the fixture has a gateway config");
      const holder = probeVerifiedGatewayConfig(deps.config);
      holder.recordVerifiedCapability(
        "azure-coding-model",
        { conversationReady },
        expired,
        holder.generation(),
      );
      return { deps: { ...deps, gatewayConfig: holder }, holder };
    };
    const renewal = (runId: string): unknown =>
      sink.events.find(
        (event) => event.op === "coding-sidecar.gateway.outcome" && event.extra?.runId === runId,
      )?.extra?.readinessRenewal;

    const expiredSuccess = withObservation("run-renews", true);
    expect(currentConversationReadinessObservation(expiredSuccess.deps, "azure-coding-model")).toBe(
      true,
    );
    expect(await answer(expiredSuccess.deps)).toBe(STREAMING);
    expect(currentConversationReadinessObservation(expiredSuccess.deps, "azure-coding-model")).toBe(
      true,
    );
    expect(
      expiredSuccess.holder.verifiedCapability("azure-coding-model")?.conversationCheckedAt,
    ).not.toBe(expired);
    expect(expiredSuccess.holder.verifiedCapability("azure-coding-model")?.checkedAt).toBe(expired);
    expect(renewal("run-renews")).toBe("renewed");
    expectActivityLogProof(
      "coding-sidecar.gateway.outcome.line",
      formatActivityLogProofLine(
        sink.events.find(
          (event) =>
            event.extra?.runId === "run-renews" && event.op === "coding-sidecar.gateway.outcome",
        ) ?? {},
      ),
    );

    // A failed observation is never repaired by an answer: only a probe can clear it.
    const failed = withObservation("run-failed-proof", false);
    await answer(failed.deps);
    expect(currentConversationReadinessObservation(failed.deps, "azure-coding-model")).toBe(false);
    expect(failed.holder.verifiedCapability("azure-coding-model")?.checkedAt).toBe(expired);
    expect(renewal("run-failed-proof")).toBe("not-renewable");

    // A filtered answer reached the runtime but does not prove the model served the turn.
    const filtered = withObservation("run-filtered", true, "content_filter");
    await answer(filtered.deps);
    expect(currentConversationReadinessObservation(filtered.deps, "azure-coding-model")).toBe(true);
    expect(filtered.holder.verifiedCapability("azure-coding-model")?.checkedAt).toBe(expired);
    expect(renewal("run-filtered")).toBe("not-renewable");

    // Without a success to renew, an answer establishes nothing.
    const holderless = base("run-no-holder");
    await answer(holderless);
    expect(renewal("run-no-holder")).toBe("not-renewable");
  });

  it("preserves a smaller positive provider token count over the stream byte estimate", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const record = vi.fn();
    const normalized = {
      ...assistantResponse("azure-coding-model"),
      content: "hello",
      usage: { ...assistantResponse("azure-coding-model").usage, completionTokens: 1 },
    };
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "answer" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-reported-usage" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          streamedResponse(normalized),
      ),
      codingSidecarGatewayEvidenceAggregator: { record },
    } as UiHandlerDeps;
    expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
    expect(response.body()).toContain('"completion_tokens":1');
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "accepted", completionTokens: 1 }),
    );
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({ source: "provider-reported", completionTokens: 1 });
  });

  it("accounts for a tool-call-only streamed answer without provider usage", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const record = vi.fn<(entry: { outcome: string; completionTokens: number }) => void>();
    const normalized: NormalizedResponse = {
      ...assistantResponse("azure-coding-model"),
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{ id: "call-1", name: "keiko_workspace_read", arguments: { relativePath: "a" } }],
      usage: { ...assistantResponse("azure-coding-model").usage, completionTokens: 0 },
    };
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "read" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-tool-only" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          streamedResponse(normalized),
      ),
      codingSidecarGatewayEvidenceAggregator: { record },
    } as UiHandlerDeps;
    expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
    expect(response.body()).toContain('"tool_calls"');
    const accepted = record.mock.calls.find(([entry]) => entry.outcome === "accepted")?.[0];
    expect(accepted?.completionTokens).toBeGreaterThan(0);
    expect(response.body()).not.toContain('"completion_tokens":0');
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({
      source: "output-byte-estimate",
      completionTokens: accepted?.completionTokens,
    });
  });

  it("accounts for streamed text and tool arguments together when usage is absent", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const record = vi.fn<(entry: { outcome: string; completionTokens: number }) => void>();
    const normalized: NormalizedResponse = {
      ...assistantResponse("azure-coding-model"),
      content: "hello",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call-1",
          name: "keiko_workspace_read",
          arguments: { relativePath: "a".repeat(1_000) },
        },
      ],
      usage: { ...assistantResponse("azure-coding-model").usage, completionTokens: 0 },
    };
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "read" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-mixed-output" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          streamedResponse(normalized),
      ),
      codingSidecarGatewayEvidenceAggregator: { record },
    } as UiHandlerDeps;
    expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
    const accepted = record.mock.calls.find(([entry]) => entry.outcome === "accepted")?.[0];
    expect(accepted?.completionTokens).toBeGreaterThan(250);
    expect(response.body()).toContain(`"completion_tokens":${String(accepted?.completionTokens)}`);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({
      source: "output-byte-estimate",
      completionTokens: accepted?.completionTokens,
    });
  });

  it("synthesizes OpenAI SSE from a buffered tool-call response", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "read" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const normalized: NormalizedResponse = {
      ...assistantResponse("azure-coding-model"),
      content: "",
      finishReason: "tool_calls",
      toolCalls: [
        { id: "call-1", name: "keiko_workspace_read", arguments: { relativePath: "src/a.ts" } },
      ],
      usage: { ...assistantResponse("azure-coding-model").usage, completionTokens: 0 },
    };

    const result = await handleCodingSidecarGatewayChatCompletions(
      context,
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
          Promise.resolve(normalized),
      ),
    );

    expect(result).toBe(STREAMING);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.body()).toContain('"tool_calls"');
    expect(response.body()).toContain('"finish_reason":"tool_calls"');
    expect(response.body()).toMatch(/"completion_tokens":[1-9]/u);
    expect(response.body()).toContain("data: [DONE]");
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({ source: "output-byte-estimate" });
  });

  // #3602 review: a buffered stream whose client is already gone must not start a provider call for
  // an answer nobody can receive — the same early exit `beginGatewayStream` gives the streamed path.
  // A merely slow reader is not "gone": `res.write()` returning false is flow control (see below).
  it("starts no provider call when the client left before the buffered stream's opening frame", async () => {
    const sink = captureServerLog("info");
    const chat = vi.fn((): Promise<NormalizedResponse> =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const response = mockResponse({ captureBody: true });
    response.res.destroy();
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "undeliverable" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const settlePromptTokens = vi.fn(
      (_capability: string, _reserved: number, _actual: number): unknown => ({ ok: true }),
    );

    const result = await handleCodingSidecarGatewayChatCompletions(context, {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-undeliverable" } }),
        () => chat,
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-undeliverable" } }),
        admitModelCall: () => ({ ok: true, runId: "run-undeliverable" }),
        settlePromptTokens,
      },
    });

    expect(result).toBe(STREAMING);
    expect(chat).not.toHaveBeenCalled();
    // No provider call ran, so the reservation goes back to the run's budget in full (actual usage
    // 0, never the conservative estimate a dispatched-but-unobserved call keeps).
    expect(settlePromptTokens).toHaveBeenCalledOnce();
    const [, reserved, actual] = settlePromptTokens.mock.calls[0] ?? [];
    expect(reserved).toBeGreaterThan(0);
    expect(actual).toBe(0);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({
      runId: "run-undeliverable",
      promptTokens: 0,
      promptSource: "released-unspent",
      promptSettlementStatus: "settled",
      completionTokens: 0,
      outputBytes: 0,
    });
  });

  // 2026-10-28 stability blocker: Node answers `false` for every write of 64 KiB or more, even to an
  // idle loopback reader, so a false write is flow control. The buffered turn keeps running; only a
  // reader that drains nothing within the shared stalled-reader bound is torn down, and that teardown
  // still cancels the provider call, names the kill and joins its evidence under one id.
  it("cancels the buffered provider call only when the reader stalls past the shared bound", async () => {
    vi.useFakeTimers();
    try {
      const sink = captureServerLog("info");
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const chat = vi.fn(
        (request: GatewayRequest): Promise<NormalizedResponse> =>
          new Promise((_resolve, reject) => {
            request.cancellationSignal?.addEventListener("abort", () => {
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      );
      const response = stalledReaderResponse();
      const context: RouteContext = {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "slow reader" }],
          tools: modelVisibleTools(),
        }),
        res: response.res,
      };

      const pending = handleCodingSidecarGatewayChatCompletions(context, {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-stalled" } }),
          () => chat,
        ),
        diagnostics,
      });
      await vi.advanceTimersByTimeAsync(SSE_STALLED_READER_TIMEOUT_MS - 1);
      expect(chat).toHaveBeenCalledOnce();
      expect(response.res.destroyed).toBe(false);
      expect(diagnostics.record).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe(STREAMING);
      expect(response.res.destroyed).toBe(true);
      const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
      expect(outcome?.extra).toMatchObject({
        runId: "run-stalled",
        outcome: "cancelled",
        cancellationCause: "backpressure-killed",
      });
      // One id joins the outcome line, the backpressure diagnostic and the stream's terminal line —
      // for a context without a correlation id the sanctioned fallback on all three.
      expect(outcome?.correlationId).toBe(UNKNOWN_CORRELATION_ID);
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({
          errorClass: "SseBackpressureKill",
          correlationId: UNKNOWN_CORRELATION_ID,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      const closed = sink.events
        .filter((event) => event.op === "sse.stream.closed")
        .map((event) => ({ correlationId: event.correlationId, ...event.extra }));
      expect(closed).toContainEqual(
        expect.objectContaining({
          correlationId: UNKNOWN_CORRELATION_ID,
          reason: "backpressure-killed",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers the buffered answer to a reader that drains after a false write", async () => {
    const chat = vi.fn((): Promise<NormalizedResponse> =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const response = stalledReaderResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "late drain" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };

    const pending = handleCodingSidecarGatewayChatCompletions(
      context,
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-late-drain" } }),
        () => chat,
      ),
    );
    response.drain();

    expect(await pending).toBe(STREAMING);
    expect(chat).toHaveBeenCalledOnce();
    expect(response.res.destroyed).toBe(false);
    expect(response.body()).toContain('"finish_reason":"stop"');
    expect(response.body()).toContain("data: [DONE]");
  });

  // The streamed counterpart: the gateway's stream is an async generator that dispatches on its
  // first pull, and a handshake to a client that is already gone comes before that pull, so the
  // reservation is released too.
  it("releases the prompt reservation when the client left before the streamed handshake", async () => {
    const sink = captureServerLog("info");
    let pulls = 0;
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      pulls += 1;
      yield { type: "delta", token: "never" };
    };
    const response = mockResponse({ captureBody: true });
    response.res.destroy();
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "undeliverable stream" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const settlePromptTokens = vi.fn(
      (_capability: string, _reserved: number, _actual: number): unknown => ({ ok: true }),
    );
    const deps: UiHandlerDeps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-undeliverable" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-stream-undeliverable" } }),
        admitModelCall: () => ({ ok: true, runId: "run-stream-undeliverable" }),
        settlePromptTokens,
      },
    };

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    expect(result).toBe(STREAMING);
    expect(pulls).toBe(0);
    expect(settlePromptTokens).toHaveBeenCalledOnce();
    const [, reserved, actual] = settlePromptTokens.mock.calls[0] ?? [];
    expect(reserved).toBeGreaterThan(0);
    expect(actual).toBe(0);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome")?.extra,
    ).toMatchObject({ runId: "run-stream-undeliverable", outcome: "cancelled" });
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({
      runId: "run-stream-undeliverable",
      promptTokens: 0,
      promptSource: "released-unspent",
      promptSettlementStatus: "settled",
    });
  });

  it("commits the buffered SSE handshake before waiting for the provider", async () => {
    vi.useFakeTimers();
    let resolveProvider: ((response: NormalizedResponse) => void) | undefined;
    const provider = new Promise<NormalizedResponse>((resolve) => {
      resolveProvider = resolve;
    });
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "wait for a tool" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };

    const pending = handleCodingSidecarGatewayChatCompletions(
      context,
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-buffered-handshake" } }),
        (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> => provider,
      ),
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(response.body()).toContain('"role":"assistant"');
      expect(response.body()).not.toContain(": keep-alive");

      await vi.advanceTimersByTimeAsync(5_000);
      expect(response.body()).toContain(": keep-alive\n\n");

      resolveProvider?.(assistantResponse("azure-coding-model"));
      await expect(pending).resolves.toBe(STREAMING);
      const settledBody = response.body();
      expect(settledBody).toContain("data: [DONE]");

      await vi.advanceTimersByTimeAsync(10_000);
      expect(response.body()).toBe(settledBody);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a buffered provider call on response close and run stop", async () => {
    const sink = captureServerLog("info");
    for (const cancellation of ["response-close", "run-stop"] as const) {
      const run = new AbortController();
      let seenSignal: AbortSignal | undefined;
      let observeAbort: (() => void) | undefined;
      const providerAborted = new Promise<void>((resolve) => {
        observeAbort = resolve;
      });
      const chat = vi.fn(
        (request: GatewayRequest): Promise<NormalizedResponse> =>
          new Promise((_resolve, reject) => {
            seenSignal = request.cancellationSignal;
            request.cancellationSignal?.addEventListener(
              "abort",
              () => {
                observeAbort?.();
                reject(new Error("provider cancellation details must not escape"));
              },
              { once: true },
            );
          }),
      );
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-cancel" } }),
          () => chat,
        ),
        codingSidecarGatewayCancellationRegistry: { signalFor: () => run.signal },
      } as unknown as UiHandlerDeps;
      const context = authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "cancel" }],
        tools: modelVisibleTools(),
      });

      const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
      await vi.waitFor((): void => {
        expect(chat).toHaveBeenCalledOnce();
      });
      if (cancellation === "response-close") context.res.emit("close");
      else run.abort();
      await expect(providerAborted).resolves.toBeUndefined();
      await expect(pending).resolves.toMatchObject({ status: 503 });
      expect(seenSignal?.aborted).toBe(true);
      // #3602 review: the outcome line names which abort source ended the turn.
      const outcome = sink.events
        .filter((event) => event.op === "coding-sidecar.gateway.outcome")
        .at(-1);
      expect(outcome?.extra).toMatchObject({
        runId: "run-cancel",
        outcome: "cancelled",
        cancellationCause: cancellation === "response-close" ? "client-disconnect" : "run-stopped",
        deadlineMs: expect.any(Number) as number,
      });
    }
  });

  // The route deadline is a backstop behind the gateway's own end-to-end budget. It used to be the
  // provider's per-attempt `timeoutMs` and cancelled the retry of a hung attempt (run 23).
  it("sets the route deadline behind the provider's whole retry budget", () => {
    for (const value of [
      provider(),
      provider({ timeoutMs: 120_000, maxRetries: 2 }),
      provider({ maxRetries: 0 }),
    ]) {
      expect(
        codingSidecarGatewayRequestDeadlineMs(configValue(value, capability()), value.modelId),
      ).toBeGreaterThan(providerRequestBudgetMs(value));
    }
  });

  // #3591: a 30 s configured timeout no longer bounds a Workbench turn. The one attempt is held to
  // the 300 s silence floor, the buffered call to the 600 s budget floor, a streamed read to the
  // 1,800 s stream floor, and the route adds its one-second grace behind the LONGER of the two
  // budgets — with no retries the buffered budget is the shorter one, and a deadline derived from
  // it alone cancelled a healthy stream the gateway was still reading (PR #3602 review).
  // #3873: the arithmetic above is the one without an outage window, so this pin switches the window
  // off; the window's own extension of the budgets is pinned in the next test.
  it("keeps a slow Coding Workbench turn alive past a 30-second provider spike", () => {
    const slow = provider({ timeoutMs: 30_000, maxRetries: 0 });
    expect(
      codingSidecarGatewayRequestDeadlineMs(
        { ...configValue(slow, capability()), codingOutageWindowMs: 0 },
        slow.modelId,
      ),
    ).toBe(1_801_000);
  });

  // A healthy slow stream (8 tok/s, 32k tokens = 68 minutes) was cut at the fixed 30-minute floor
  // and generated again from scratch. The gateway now sizes a stream's budget from the call's output
  // allowance, and the route backstop must sit behind that same budget or it would cut the stream.
  it("keeps the route deadline behind the stream budget a large output allowance earns", () => {
    const slow = provider({ timeoutMs: 30_000, maxRetries: 0 });
    const config = { ...configValue(slow, capability()), codingOutageWindowMs: 0 };
    const withAllowance = codingSidecarGatewayRequestDeadlineMs(config, slow.modelId, 32_768);
    expect(withAllowance).toBeGreaterThan((32_768 / 8) * 1000);
    expect(withAllowance).toBe(streamOutputAllowanceMs(32_768) + 1_000);
  });

  // #3873 review: the sidecar's calls ride out a gateway outage, and their budgets extend to the
  // window plus one attempt (the stream's own 1,800 s read for a streamed call), so the backstop
  // must sit behind that extension or it would cut the configured window short: 1,800 s + 600 s
  // default window + 1 s grace, and 1,800 s + 1,800 s + 1 s for a 30-minute window.
  it("keeps the route deadline behind the outage window the coding turn rides out", () => {
    const slow = provider({ timeoutMs: 30_000, maxRetries: 0 });
    const deadlineFor = (codingOutageWindowMs?: number): number =>
      codingSidecarGatewayRequestDeadlineMs(
        codingOutageWindowMs === undefined
          ? configValue(slow, capability())
          : { ...configValue(slow, capability()), codingOutageWindowMs },
        slow.modelId,
      );
    // Without a window the deadline sits behind the one attempt; each window extends it by itself.
    const withoutWindow = deadlineFor(0);
    expect(deadlineFor()).toBe(withoutWindow + GATEWAY_CODING_OUTAGE_WINDOW_MS);
    expect(deadlineFor(3_600_000)).toBe(withoutWindow + 3_600_000);
  });

  // The sidecar reaches the gateway both ways (`chat()` buffered, `chatStream()` streamed), so the
  // backstop must sit behind whichever budget is longer: the streamed read's when retries are few,
  // the buffered retry budget when they are many.
  it("sets the route deadline behind the streamed read's budget as well as the buffered one", () => {
    for (const value of [
      provider({ maxRetries: 0 }),
      provider({ timeoutMs: 120_000, maxRetries: 1 }),
      provider({ timeoutMs: 30_000, maxRetries: 3 }),
      provider({ timeoutMs: 2_400_000, maxRetries: 0 }),
    ]) {
      const raised = { ...value, timeoutMs: codingWorkbenchProviderTimeoutMs(value.timeoutMs) };
      const deadline = codingSidecarGatewayRequestDeadlineMs(
        configValue(value, capability()),
        value.modelId,
      );
      expect(deadline).toBeGreaterThan(streamRequestBudgetMs(raised));
      expect(deadline).toBeGreaterThan(providerRequestBudgetMs(raised));
    }
    // The fixture that makes the buffered budget the longer one, so the assertion above is not
    // satisfied by the stream floor alone.
    const retried = provider({ timeoutMs: 30_000, maxRetries: 3 });
    const raised = { ...retried, timeoutMs: codingWorkbenchProviderTimeoutMs(retried.timeoutMs) };
    expect(providerRequestBudgetMs(raised)).toBeGreaterThan(streamRequestBudgetMs(raised));
  });

  // A timer armed with more than 2^31 - 1 ms fires at once: a budget that large must not turn the
  // route's backstop into an immediate abort (PR #3452 review).
  it("keeps the route deadline inside what a timer can hold", () => {
    const vast = provider({ maxRetries: 1_000_000 });
    const deadline = codingSidecarGatewayRequestDeadlineMs(
      configValue(vast, capability()),
      vast.modelId,
    );
    expect(deadline).toBe(MAX_TIMER_DELAY_MS);
    // The budget itself stops at the ceiling, so the grace the route adds would pass it: the
    // route's own clamp still has to hold.
    expect(providerRequestBudgetMs(vast)).toBe(MAX_TIMER_DELAY_MS);
  });

  // #4698 review: textual recovery asks again under the same route, so the turn's backstop and its
  // offer cover every allowed attempt at its own full budget, inside what a timer can hold.
  it("gives a turn's backstop and offer a full budget for every allowed recovery attempt", () => {
    for (const value of [provider(), provider({ timeoutMs: 30_000, maxRetries: 0 })]) {
      const config = configValue(value, capability());
      const attemptMs = codingSidecarGatewayRequestDeadlineMs(config, value.modelId, 32_768);
      const turnMs = codingSidecarGatewayTurnDeadlineMs(config, value.modelId, 32_768);
      expect(turnMs).toBe(attemptMs * (1 + TEXTUAL_TOOL_CALL_MAX_RETRIES));
      expect(opencodeGatewayOfferLifetimeMs(turnMs)).toBeGreaterThan(turnMs);
    }
    const vast = provider({ maxRetries: 1_000_000 });
    expect(codingSidecarGatewayTurnDeadlineMs(configValue(vast, capability()), vast.modelId)).toBe(
      MAX_TIMER_DELAY_MS,
    );
  });

  it("bounds an unconfigured model before it can enter the Workbench provider path", () => {
    const unconfigured = configValue(provider(), capability());
    expect(codingSidecarGatewayRequestDeadlineMs(unconfigured, "unconfigured-model")).toBe(31_000);
  });

  // Run 23 (2026-09-11), end to end through the route and the real gateway: the first attempt hangs
  // until its own timeout, and the call must be retried instead of ending GATEWAY_CANCELLED.
  it("lets the gateway retry an attempt that hung to its timeout instead of cancelling the call", async () => {
    resetGatewayInstanceCacheForTests();
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: unknown, init?: RequestInit): Promise<Response> => {
        calls += 1;
        const signal = init?.signal;
        if (calls === 1 && signal != null) {
          // A provider that never answers: only the attempt's own timeout ends this call.
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    const deps = {
      ...runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-hung-attempt" } })),
      config: configValue(provider({ timeoutMs: 50, retryBaseDelayMs: 1 }), capability()),
    } as UiHandlerDeps;
    try {
      const pending = handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "continue" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      // The hung attempt ends at its floored whole-body bound, not at the configured 50 ms.
      const attemptBoundMs = providerRequestBudgetMs({
        timeoutMs: codingWorkbenchProviderTimeoutMs(50),
        maxRetries: 0,
        retryBaseDelayMs: 1,
      });
      await vi.advanceTimersByTimeAsync(attemptBoundMs + 50);
      const result = await pending;
      assertRouteResult(result);
      expect(result.status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      resetGatewayInstanceCacheForTests();
    }
  });

  // Coding run 24 (2026-09-11, F73): admitted while the forced tool-call proof was fresh, the run
  // lost its model 3.5 min later, when the proof aged out; every later call was refused.
  function agedProofCapability(): ModelCapability {
    return capability({
      toolCallingVerification: {
        status: "verified",
        checkedAt: new Date(
          Date.now() - TOOL_CALLING_VERIFICATION_MAX_AGE_MS - 60_000,
        ).toISOString(),
        probe: "gateway-tool-calling-v1",
        configurationFingerprint: "test-fingerprint",
      },
    });
  }

  it("keeps serving a run admitted while the tool-calling proof was fresh after it ages out", async () => {
    const chat = vi.fn((): Promise<NormalizedResponse> =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const deps = {
      ...runtimeGatewayDeps(
        () => ({
          ok: true,
          binding: { runId: "run-admitted", modelProfileId: "azure-coding-model" },
          issuedAtMs: Date.now() - TOOL_CALLING_VERIFICATION_MAX_AGE_MS / 2,
        }),
        () => chat,
      ),
      config: configValue(provider(), agedProofCapability()),
    } as UiHandlerDeps;

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "continue" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(chat).toHaveBeenCalledOnce();
  });

  it("refuses a run admitted after the proof aged out and names the stale proof", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = {
      ...runtimeGatewayDeps(() => ({
        ok: true,
        binding: { runId: "run-stale", modelProfileId: "azure-coding-model" },
        issuedAtMs: Date.now() - 1_000,
      })),
      config: configValue(provider(), agedProofCapability()),
      diagnostics,
    } as UiHandlerDeps;

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "continue" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 503 });
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        errorClass: "CodingSidecarGatewayUnavailable",
        code: expect.stringContaining("reason=tool-calling-unverified") as string,
      }),
    );
  });

  it("passes the sidecar deadline through to an in-flight provider call", async () => {
    // No retries: the route deadline is the floored single attempt plus the route's grace. The
    // value is taken from the route's own derivation so the mock follows the floors, not a literal.
    const sink = captureServerLog("info");
    const deadlineProvider = provider({ timeoutMs: 10, maxRetries: 0 });
    const deadlineConfig = configValue(deadlineProvider, capability());
    // The route arms its deadline behind the streamed read's output allowance for the turn's
    // admitted output tokens (the capability's declared limit here), so the mock derives it alike.
    const routeDeadlineMs = codingSidecarGatewayTurnDeadlineMs(
      deadlineConfig,
      deadlineProvider.modelId,
      capability().maxOutputTokens,
    );
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => nativeTimeout(ms === routeDeadlineMs ? 10 : ms));
    let seenSignal: AbortSignal | undefined;
    let observeAbort: (() => void) | undefined;
    const providerAborted = new Promise<void>((resolve) => {
      observeAbort = resolve;
    });
    const chat = vi.fn(
      (request: GatewayRequest): Promise<NormalizedResponse> =>
        new Promise((_resolve, reject) => {
          seenSignal = request.cancellationSignal;
          request.cancellationSignal?.addEventListener(
            "abort",
            () => {
              observeAbort?.();
              reject(new Error("deadline cancellation details must not escape"));
            },
            { once: true },
          );
        }),
    );
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-deadline" } }),
        () => chat,
      ),
      config: deadlineConfig,
    } as UiHandlerDeps;

    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "deadline" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      await expect(providerAborted).resolves.toBeUndefined();
      expect(result).toMatchObject({ status: 503 });
      expect(seenSignal?.aborted).toBe(true);
      // #3602 review: a backstop expiry is logged as the deadline, with the deadline that was
      // applied, never as an anonymous cancellation a client disconnect would also produce.
      const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
      expect(outcome?.extra).toMatchObject({
        runId: "run-deadline",
        outcome: "cancelled",
        cancellationCause: "route-deadline",
        deadlineMs: routeDeadlineMs,
      });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("treats a route-deadline abort of a buffered turn as a failed model call, not a cancellation", async () => {
    const sink = captureServerLog("info");
    const deadlineProvider = provider({ timeoutMs: 10, maxRetries: 0 });
    const deadlineConfig = configValue(deadlineProvider, capability());
    // Derived with the turn's admitted output tokens, exactly as the route arms its deadline.
    const routeDeadlineMs = codingSidecarGatewayTurnDeadlineMs(
      deadlineConfig,
      deadlineProvider.modelId,
      capability().maxOutputTokens,
    );
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => nativeTimeout(ms === routeDeadlineMs ? 10 : ms));
    const record = vi.fn();
    const chat = vi.fn(
      (request: GatewayRequest): Promise<NormalizedResponse> =>
        new Promise((_resolve, reject) => {
          request.cancellationSignal?.addEventListener(
            "abort",
            () => {
              reject(new Error("deadline"));
            },
            { once: true },
          );
        }),
    );
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-deadline-failure" } }),
        () => chat,
      ),
      config: deadlineConfig,
      codingSidecarGatewayEvidenceAggregator: { record },
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "deadline" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      expect(result).toMatchObject({ status: 503 });
      expect(
        sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
      ).toMatchObject({ runId: "run-deadline-failure", failureCode: "stream-incomplete" });
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-deadline-failure", outcome: "failed" }),
      );
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("rejects buffered responses that exceed completion-token or UTF-8 output bounds", async () => {
    const oversizedArguments = { secretLikePayload: "x".repeat(800) };
    const responses: readonly NormalizedResponse[] = [
      {
        ...assistantResponse("azure-coding-model"),
        content: "too many",
        usage: { ...assistantResponse("azure-coding-model").usage, completionTokens: 3 },
      },
      {
        ...assistantResponse("azure-coding-model"),
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "call-oversized", name: "keiko_workspace_read", arguments: oversizedArguments },
        ],
        usage: { ...assistantResponse("azure-coding-model").usage, completionTokens: 1 },
      },
    ];
    for (const response of responses) {
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-output" } }),
          (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
            Promise.resolve(response),
        ),
        config: configValue(provider(), capability({ maxOutputTokens: 2 })),
      } as UiHandlerDeps;
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "bounded" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      expect(result).toEqual({
        status: 503,
        body: {
          error: {
            code: "CODING_SIDECAR_UNAVAILABLE",
            message: "Coding sidecar gateway is unavailable.",
          },
        },
      });
      expect(JSON.stringify(result)).not.toContain("secretLikePayload");
    }
  });

  // The output guard judges bytes only as a runaway backstop (8 bytes per allowed token): an answer
  // inside its token budget is never cut for being denser than a 4-bytes-per-token estimate.
  describe("output budget guard", () => {
    const MAX_TOKENS = 10;

    async function bufferedStatus(content: string, completionTokens: number): Promise<number> {
      const base = assistantResponse("azure-coding-model");
      const response: NormalizedResponse = {
        ...base,
        content,
        usage: { ...base.usage, completionTokens },
      };
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-budget" } }),
          (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
            Promise.resolve(response),
        ),
        config: configValue(provider(), capability({ maxOutputTokens: MAX_TOKENS })),
      } as UiHandlerDeps;
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "budget" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
      return (result as { readonly status: number }).status;
    }

    it("keeps a buffered answer within its provider-reported token budget at 6 bytes per token", async () => {
      await expect(bufferedStatus("x".repeat(60), MAX_TOKENS)).resolves.toBe(200);
    });

    it("still rejects a buffered answer whose provider-reported tokens exceed the budget", async () => {
      await expect(bufferedStatus("x".repeat(20), MAX_TOKENS + 1)).resolves.toBe(503);
    });

    it("still rejects a buffered answer past the runaway backstop, whatever the provider reports", async () => {
      await expect(bufferedStatus("x".repeat(200), 5)).resolves.toBe(503);
    });

    it("does not cut a streamed answer that stays within its token budget", async () => {
      const base = assistantResponse("azure-coding-model");
      const text = "x".repeat(30);
      const final: NormalizedResponse = {
        ...base,
        content: text + text,
        usage: { ...base.usage, completionTokens: MAX_TOKENS },
      };
      const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield { type: "delta", token: text };
        yield { type: "delta", token: text };
        yield { type: "done", response: final };
      };
      const response = mockResponse({ captureBody: true });
      const context: RouteContext = {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "dense stream" }],
          tools: modelVisibleTools(),
        }),
        res: response.res,
      };
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-budget-stream" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
            stream(),
        ),
        config: configValue(provider(), capability({ maxOutputTokens: MAX_TOKENS })),
      } as UiHandlerDeps;
      await expect(handleCodingSidecarGatewayChatCompletions(context, deps)).resolves.toBe(
        STREAMING,
      );
      expect(response.body().split(text).length - 1).toBe(2);
      expect(response.body()).toContain('"finish_reason":"stop"');
      expect(response.body()).not.toContain('"finish_reason":"length"');
    });
  });

  it("uses the injected gateway stream, bounds cumulative output, and returns it on overflow", async () => {
    let returned = false;
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      try {
        await Promise.resolve();
        yield { type: "delta", token: "x".repeat(20) };
        yield { type: "done", response: assistantResponse("azure-coding-model") };
      } finally {
        returned = true;
      }
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "bounded stream" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };

    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      config: configValue(provider(), capability({ maxOutputTokens: 2 })),
    } as UiHandlerDeps;
    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    expect(result).toBe(STREAMING);
    expect(returned).toBe(true);
    expect(response.body()).not.toContain("x".repeat(20));
    expect(response.body()).toContain('"finish_reason":"length"');
    expect(response.body()).toContain("data: [DONE]");
  });

  // 0.3.0 audit: `pumpGatewayStream` failing mid-response went into a bare `catch {}` — the exact
  // pattern AGENTS.md §7 forbids — on the coding path. The SSE error frame still went out, but the
  // cause was recorded nowhere, so an interrupted coding turn had no diagnosable reason. The frame is
  // unchanged; the redacted cause is added and is distinguishable from a pre-stream failure by `source`.
  it("records the mid-stream failure cause with the run correlation id", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const eventHub = new CodingRuntimeEventHub();
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield { type: "delta", token: "partial" };
      throw Object.assign(new Error("upstream reset key sk-ABCDEFGHIJKLMNOPQRSTUV"), {
        code: "GATEWAY_TRANSPORT",
        partialUsage: { promptTokens: 11, completionTokens: 3 },
      });
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "mid-stream failure" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
      correlationId: "sidecar-corr-0001",
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-failure" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      diagnostics,
      codingRuntimeEventHub: eventHub,
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    expect(result).toBe(STREAMING);
    const streamRecords = diagnostics.record.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.source === "coding-sidecar-gateway.stream");
    expect(streamRecords).toHaveLength(1);
    expect(streamRecords[0]?.correlationId).toBe("sidecar-corr-0001");
    expect(streamRecords[0]?.parentCorrelationId).toBe("run-stream-failure");
    expect(streamRecords[0]?.errorClass).toBe("Error");
    expect(streamRecords[0]?.code).toBe("GATEWAY_TRANSPORT");
    // Interrupted-turn token counts survive the failure instead of vanishing with the error.
    expect(streamRecords[0]?.partialUsage).toEqual({ promptTokens: 11, completionTokens: 3 });
    expect(JSON.stringify(streamRecords)).not.toContain("sk-ABCDEFGHIJKLMNOPQRSTUV");
    expect(JSON.stringify(streamRecords)).not.toContain("upstream reset");
    const replay = eventHub.replay("run-stream-failure");
    expect(replay.ok && replay.events).toMatchObject([
      { kind: "runtime-event", eventKind: "failure-redacted", failureCode: "stream-incomplete" },
    ]);
  });

  // #3610: a streamed read that settles on an empty answer — the provider answered with neither
  // content nor a tool call — is its own turn-failure cause on the stream path too, never a broken
  // stream with a connectivity hint.
  it("reports a streamed empty answer as empty-answer, not as an incomplete stream", async () => {
    const sink = captureServerLog("warn");
    const eventHub = new CodingRuntimeEventHub();
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield* [];
      throw new ProviderEmptyAnswerError("coding");
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "empty answer" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
      correlationId: "sidecar-corr-0002",
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-empty" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      codingRuntimeEventHub: eventHub,
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;

    expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
    const replay = eventHub.replay("run-stream-empty");
    expect(replay.ok && replay.events).toMatchObject([
      { kind: "runtime-event", eventKind: "failure-redacted", failureCode: "empty-answer" },
    ]);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ runId: "run-stream-empty", failureCode: "empty-answer", published: true });
  });

  // O-11: an empty turn must say what the provider's own usage reported, so "it generated output
  // that never arrived" is told apart from "it generated nothing" from the log alone. The outcome
  // line also names a completion count that no provider or estimate produced.
  async function streamedEmptyAnswerLines(
    runId: string,
    failure: ProviderEmptyAnswerError,
  ): Promise<{
    readonly turnFailed: Record<string, unknown> | undefined;
    readonly outcome: Record<string, unknown> | undefined;
  }> {
    const sink = captureServerLog("info");
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield* [];
      throw failure;
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "empty answer" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
      correlationId: "sidecar-corr-0003",
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      codingRuntimeEventHub: new CodingRuntimeEventHub(),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
    return {
      turnFailed: sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")
        ?.extra,
      outcome: sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome")?.extra,
    };
  }

  it("names provider-reported output on an empty turn the provider counted tokens for (O-11)", async () => {
    const failure = new ProviderEmptyAnswerError("coding");
    failure.providerUsage = { completionTokens: 1800, reasoningTokens: 1700 };
    failure.emptyAnswerEvidence = "provider-reported-output";

    const { turnFailed, outcome } = await streamedEmptyAnswerLines("run-empty-counted", failure);

    expect(turnFailed).toMatchObject({
      failureCode: "empty-answer",
      emptyAnswerEvidence: "provider-reported-output",
      providerCompletionTokens: 1800,
    });
    expect(outcome).toMatchObject({
      outcome: "failed",
      completionTokens: 0,
      completionTokensMeasured: false,
      providerCompletionTokens: 1800,
    });
  });

  it("marks the completion count of an unmeasured empty turn instead of reporting a bare 0 (O-11)", async () => {
    const failure = new ProviderEmptyAnswerError("coding");
    failure.emptyAnswerEvidence = "usage-unavailable";

    const { turnFailed, outcome } = await streamedEmptyAnswerLines("run-empty-unmeasured", failure);

    expect(turnFailed).toMatchObject({ emptyAnswerEvidence: "usage-unavailable" });
    expect(turnFailed).not.toHaveProperty("providerCompletionTokens");
    expect(outcome).toMatchObject({ outcome: "failed", completionTokensMeasured: false });
    expect(outcome).not.toHaveProperty("providerCompletionTokens");
  });

  // Regression: a mid-stream failure without a request correlation once produced bare "unknown",
  // which the diagnostic sanitizer rewrote to "invalid-correlation-id". The authenticated run id
  // is always available and now anchors the diagnostic directly in support analyze's run timeline.
  it("uses the authenticated run id when the request correlation is missing", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield { type: "delta", token: "partial" };
      throw Object.assign(new Error("upstream reset"), { code: "GATEWAY_TRANSPORT" });
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "mid-stream failure, no correlation id" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-failure-no-corr" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      diagnostics,
    } as UiHandlerDeps;

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    expect(result).toBe(STREAMING);
    const streamRecords = diagnostics.record.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.source === "coding-sidecar-gateway.stream");
    expect(streamRecords).toHaveLength(1);
    expect(streamRecords[0]?.correlationId).toBe("run-stream-failure-no-corr");
    expect(streamRecords[0]?.correlationId).not.toBe("invalid-correlation-id");
  });

  it("counts only each new UTF-8 stream delta instead of re-encoding accumulated output", async () => {
    const firstToken = "gateway-delta-one-α";
    const secondToken = "gateway-delta-two-β";
    const byteLength = vi.spyOn(Buffer, "byteLength");
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield { type: "delta", token: firstToken };
      yield { type: "delta", token: secondToken };
      yield { type: "done", response: assistantResponse("azure-coding-model") };
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "stream incrementally" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-stream" } }),
      undefined,
      createOpenCodeGatewayReadinessRegistry(),
      (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
        stream(),
    );

    try {
      const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

      expect(result).toBe(STREAMING);
      expect(response.body()).toContain(firstToken);
      expect(response.body()).toContain(secondToken);
      expect(byteLength.mock.calls.some(([value]) => value === firstToken + secondToken)).toBe(
        false,
      );
    } finally {
      byteLength.mockRestore();
    }
  });

  it("counts a UTF-8 surrogate pair split across stream deltas as one scalar", async () => {
    const record = vi.fn();
    const scalar = "😀";
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield { type: "delta", token: scalar.slice(0, 1) };
      yield { type: "delta", token: scalar.slice(1) };
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "stream one emoji" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      config: configValue(provider(), capability({ maxOutputTokens: 1 })),
      codingSidecarGatewayEvidenceAggregator: { record },
    } as UiHandlerDeps;

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    expect(result).toBe(STREAMING);
    expect(response.body()).not.toContain('"finish_reason":"length"');
    expect(response.body()).toContain('"finish_reason":"error"');
    expect(record).toHaveBeenCalledWith({
      runId: "run-stream",
      outcome: "failed",
      completionTokens: 1,
      outputBytes: 4,
    });
  });

  it("returns the injected stream and aborts its provider signal when the client disconnects", async () => {
    const sink = captureServerLog("info");
    let returned = false;
    let seenSignal: AbortSignal | undefined;
    let started: (() => void) | undefined;
    const streamStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stream = async function* (request: GatewayRequest): AsyncGenerator<GatewayStreamChunk> {
      seenSignal = request.cancellationSignal;
      started?.();
      try {
        await new Promise<void>((resolve) => {
          request.cancellationSignal?.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
        yield* [] as GatewayStreamChunk[];
      } finally {
        returned = true;
      }
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "disconnect" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-stream-cancel" } }),
      undefined,
      createOpenCodeGatewayReadinessRegistry(),
      (): ((request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>) =>
        (request: GatewayRequest): AsyncIterable<GatewayStreamChunk> =>
          stream(request),
    );

    const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
    await streamStarted;
    context.res.emit("close");
    await expect(pending).resolves.toBe(STREAMING);
    expect(seenSignal?.aborted).toBe(true);
    expect(returned).toBe(true);
    const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      runId: "run-stream-cancel",
      outcome: "cancelled",
      cancellationCause: "client-disconnect",
      deadlineMs: expect.any(Number) as number,
    });
    // #3873 review: the gateway call never settled, so the line cannot know whether a steered
    // repair was running (a disconnect during a repair looks the same) and says nothing about it.
    expect(outcome?.extra).not.toHaveProperty("repairAttempted");
  });

  // #3602 review: a stream that stalls until the route backstop fires used to leave the same
  // `cancelled` line as a client that left. The outcome line now names the deadline as the cause
  // and records the deadline that was applied, so the log alone says why the turn stopped.
  it("names the route deadline on the outcome line when a stalled stream hits the backstop", async () => {
    const sink = captureServerLog("info");
    const deadlineProvider = provider({ timeoutMs: 10, maxRetries: 0 });
    const deadlineConfig = configValue(deadlineProvider, capability());
    // The route arms its deadline behind the streamed read's output allowance for the turn's
    // admitted output tokens (the capability's declared limit here), so the mock derives it alike.
    const routeDeadlineMs = codingSidecarGatewayTurnDeadlineMs(
      deadlineConfig,
      deadlineProvider.modelId,
      capability().maxOutputTokens,
    );
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => nativeTimeout(ms === routeDeadlineMs ? 10 : ms));
    let returned = false;
    const stalled = async function* (request: GatewayRequest): AsyncGenerator<GatewayStreamChunk> {
      try {
        await new Promise<void>((resolve) => {
          request.cancellationSignal?.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
        yield* [] as GatewayStreamChunk[];
      } finally {
        returned = true;
      }
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "stall" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-deadline" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): ((request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>) =>
          (request: GatewayRequest): AsyncIterable<GatewayStreamChunk> =>
            stalled(request),
      ),
      config: deadlineConfig,
    } as UiHandlerDeps;

    try {
      await expect(handleCodingSidecarGatewayChatCompletions(context, deps)).resolves.toBe(
        STREAMING,
      );
      expect(returned).toBe(true);
      const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
      expect(outcome?.extra).toMatchObject({
        runId: "run-stream-deadline",
        outcome: "cancelled",
        cancellationCause: "route-deadline",
        deadlineMs: routeDeadlineMs,
      });
      // The runtime is still connected after the backstop fires: the response must end with the
      // error finish the buffered path writes, not linger open until the runtime's own timeout.
      expect(response.res.writableEnded).toBe(true);
      expect(response.body()).toContain('"finish_reason":"error"');
      expect(response.body()).toContain("data: [DONE]");
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("treats a route-deadline abort of a stalled stream as a failed model call, not a cancellation", async () => {
    const sink = captureServerLog("info");
    const deadlineProvider = provider({ timeoutMs: 10, maxRetries: 0 });
    const deadlineConfig = configValue(deadlineProvider, capability());
    // Derived with the turn's admitted output tokens, exactly as the route arms its deadline.
    const routeDeadlineMs = codingSidecarGatewayTurnDeadlineMs(
      deadlineConfig,
      deadlineProvider.modelId,
      capability().maxOutputTokens,
    );
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => nativeTimeout(ms === routeDeadlineMs ? 10 : ms));
    const record = vi.fn();
    const stalled = async function* (request: GatewayRequest): AsyncGenerator<GatewayStreamChunk> {
      await new Promise<void>((resolve) => {
        request.cancellationSignal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      yield* [] as GatewayStreamChunk[];
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "stall" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-deadline-failure" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): ((request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>) =>
          (request: GatewayRequest): AsyncIterable<GatewayStreamChunk> =>
            stalled(request),
      ),
      config: deadlineConfig,
      codingSidecarGatewayEvidenceAggregator: { record },
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    try {
      await expect(handleCodingSidecarGatewayChatCompletions(context, deps)).resolves.toBe(
        STREAMING,
      );
      expect(
        sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
      ).toMatchObject({ runId: "run-stream-deadline-failure", failureCode: "stream-incomplete" });
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run-stream-deadline-failure", outcome: "failed" }),
      );
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("ends a streamed response with an error finish when the run is stopped mid-stream", async () => {
    const sink = captureServerLog("info");
    const run = new AbortController();
    const stalled = async function* (request: GatewayRequest): AsyncGenerator<GatewayStreamChunk> {
      await new Promise<void>((resolve) => {
        request.cancellationSignal?.addEventListener(
          "abort",
          () => {
            resolve();
          },
          { once: true },
        );
      });
      yield* [] as GatewayStreamChunk[];
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "stop me" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-stop" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): ((request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>) =>
          (request: GatewayRequest): AsyncIterable<GatewayStreamChunk> =>
            stalled(request),
      ),
      codingSidecarGatewayCancellationRegistry: { signalFor: () => run.signal },
    } as unknown as UiHandlerDeps;

    const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
    await vi.waitFor((): void => {
      expect(response.body()).toContain('"role":"assistant"');
    });
    run.abort();
    await expect(pending).resolves.toBe(STREAMING);
    await vi.waitFor((): void => {
      expect(response.res.writableEnded).toBe(true);
    });
    expect(response.body()).toContain('"finish_reason":"error"');
    expect(response.body()).toContain("data: [DONE]");
    const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "cancelled",
      cancellationCause: "run-stopped",
    });
  });

  it("writes no failure diagnostic for a user stop or a client abort, but keeps real failures", async () => {
    for (const cancellation of ["response-close", "run-stop"] as const) {
      for (const streamed of [false, true]) {
        const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
        const run = new AbortController();
        let awaitingProvider = false;
        const abortable = (request: GatewayRequest): Promise<never> =>
          new Promise((_resolve, reject) => {
            awaitingProvider = true;
            request.cancellationSignal?.addEventListener(
              "abort",
              () => {
                reject(new CancelledError("request cancelled"));
              },
              { once: true },
            );
          });
        const abortableStream = (request: GatewayRequest): AsyncIterable<GatewayStreamChunk> => ({
          [Symbol.asyncIterator]: (): AsyncIterator<GatewayStreamChunk> => ({
            next: (): Promise<IteratorResult<GatewayStreamChunk>> => abortable(request),
            return: (): Promise<IteratorResult<GatewayStreamChunk>> =>
              Promise.resolve({ done: true, value: undefined }),
          }),
        });
        const response = mockResponse({ captureBody: true });
        const context: RouteContext = {
          ...authenticatedContext({
            model: "coding",
            ...(streamed ? { stream: true } : {}),
            messages: [{ role: "user", content: "cancel" }],
            tools: modelVisibleTools(),
          }),
          res: response.res,
        };
        const deps = {
          ...runtimeGatewayDeps(
            () => ({ ok: true, binding: { runId: "run-cancel-diagnostic" } }),
            () => abortable,
            createOpenCodeGatewayReadinessRegistry(),
            (): ((request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>) => abortableStream,
          ),
          diagnostics,
          codingSidecarGatewayCancellationRegistry: { signalFor: () => run.signal },
        } as unknown as UiHandlerDeps;

        const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
        // Cancel only once the handler waits on the provider, not after a guessed pause.
        await vi.waitFor(() => {
          expect(awaitingProvider).toBe(true);
        });
        if (cancellation === "response-close") context.res.emit("close");
        else run.abort();
        await pending;
        // An absence cannot be awaited: give a late diagnostic a bounded window to appear.
        // eslint-disable-next-line keiko-test-determinism/no-fixed-sleep -- asserts that nothing arrives
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        const failures = diagnostics.record.mock.calls
          .map(([record]) => record)
          .filter((record) => record.source.startsWith("coding-sidecar-gateway."));
        expect(failures, `${cancellation} streamed=${String(streamed)}`).toEqual([]);
      }
    }
  });

  it("keeps a genuine mid-stream provider failure as a failure diagnostic", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const failing = (): AsyncIterable<GatewayStreamChunk> => ({
      [Symbol.asyncIterator]: (): AsyncIterator<GatewayStreamChunk> => ({
        next: (): Promise<IteratorResult<GatewayStreamChunk>> =>
          Promise.reject(new TransportError("connection reset")),
      }),
    });
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "fail" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-real-failure" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => failing,
      ),
      diagnostics,
    } as unknown as UiHandlerDeps;
    await handleCodingSidecarGatewayChatCompletions(context, deps);
    await vi.waitFor((): void => {
      expect(
        diagnostics.record.mock.calls.some(
          ([record]) => record.source === "coding-sidecar-gateway.stream",
        ),
      ).toBe(true);
    });
  });

  // #4271 L2.5: the summary must say how far the stream got. A provider that failed on the first
  // pull delivered no chunk, so "mid-response" would claim output that never existed.
  it.each([
    {
      label: "before the first provider chunk",
      chunks: [] as readonly GatewayStreamChunk[],
      summary: "The coding sidecar gateway stream failed before the first response chunk.",
    },
    {
      label: "after a provider chunk was delivered",
      chunks: [{ type: "delta", token: "partial" }] as readonly GatewayStreamChunk[],
      summary: "The coding sidecar gateway stream failed mid-response.",
    },
  ])("names a stream that failed $label accurately", async ({ chunks, summary }) => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const failing = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield* chunks;
      throw new TransportError("connection reset");
    };
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "fail" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-progress" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          failing(),
      ),
      diagnostics,
    } as unknown as UiHandlerDeps;

    await handleCodingSidecarGatewayChatCompletions(context, deps);

    const streamRecords = diagnostics.record.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.source === "coding-sidecar-gateway.stream");
    expect(streamRecords).toHaveLength(1);
    expect(streamRecords[0]?.message).toBe(summary);
  });

  // 2026-10-28 stability blocker: the producer pulls the provider no faster than the runtime reads.
  // A reader that is behind pauses the iterator instead of being killed; only a reader that drains
  // nothing within the shared stalled-reader bound loses the stream, and that teardown cancels the
  // provider iterator and names the kill rather than a disconnect the client never made.
  it("pauses the provider iterator for a reader that is behind and cancels it once the reader stalls", async () => {
    vi.useFakeTimers();
    try {
      const sink = captureServerLog("info");
      let pulls = 0;
      let returned = false;
      const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        try {
          await Promise.resolve();
          pulls += 1;
          // The first line is held until the next line begins, so the token that carries both
          // settles the preface as prose and streams at once.
          yield { type: "delta", token: "first\nnext" };
          pulls += 1;
          yield { type: "delta", token: "must-not-be-pulled" };
        } finally {
          returned = true;
        }
      };
      const response = stalledReaderResponse({ captureBody: true, acceptedWrites: 1 });
      const context: RouteContext = {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "stream slowly" }],
          tools: modelVisibleTools(),
        }),
        res: response.res,
      };

      const pending = handleCodingSidecarGatewayChatCompletions(
        context,
        runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-backpressure" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
            stream(),
        ),
      );
      await vi.advanceTimersByTimeAsync(SSE_STALLED_READER_TIMEOUT_MS - 1);
      expect(pulls).toBe(1);
      expect(returned).toBe(false);
      expect(response.res.destroyed).toBe(false);
      expect(response.body()).toContain('"content":"first\\nnext"');

      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe(STREAMING);
      expect(returned).toBe(true);
      expect(pulls).toBe(1);
      expect(response.res.destroyed).toBe(true);
      const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
      expect(outcome?.extra).toMatchObject({
        runId: "run-backpressure",
        outcome: "cancelled",
        cancellationCause: "backpressure-killed",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes the provider iterator when the reader drains", async () => {
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield { type: "delta", token: "first\nnext" };
      yield { type: "delta", token: "second" };
      yield { type: "done", response: assistantResponse("azure-coding-model") };
    };
    const response = stalledReaderResponse({ captureBody: true, acceptedWrites: 1 });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "drain later" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };

    const pending = handleCodingSidecarGatewayChatCompletions(
      context,
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-drained" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
    );
    await vi.waitFor(() => {
      expect(response.body()).toContain('"content":"first\\nnext"');
    });
    expect(response.body()).not.toContain('"content":"second"');
    response.drain();

    expect(await pending).toBe(STREAMING);
    expect(response.res.destroyed).toBe(false);
    expect(response.body()).toContain('"content":"second"');
    expect(response.body()).toContain("data: [DONE]");
  });

  it.each(["empty", "partial"] as const)(
    "reports a %s stream without a terminal response chunk as one turn error",
    async (streamKind) => {
      const sink = captureServerLog("warn");
      const eventHub = new CodingRuntimeEventHub();
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        if (streamKind === "partial") yield { type: "delta", token: "partial" };
      };
      const response = mockResponse({ captureBody: true });
      const context: RouteContext = {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "truncate" }],
          tools: modelVisibleTools(),
        }),
        res: response.res,
        correlationId: "request-truncated",
      };

      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-truncated" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
            stream(),
        ),
        diagnostics,
        codingRuntimeEventHub: eventHub,
        codingRuntimeOrchestrator: {
          getSnapshot: () => ({ state: "running", revision: 4 }),
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      } as UiHandlerDeps;
      const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

      expect(result).toBe(STREAMING);
      expect(response.body()).toContain('"finish_reason":"error"');
      expect(response.body()).not.toContain('"finish_reason":"stop"');
      const replay = eventHub.replay("run-truncated");
      expect(replay.ok && replay.events).toMatchObject([
        { kind: "runtime-event", eventKind: "failure-redacted", failureCode: "stream-incomplete" },
      ]);
      expect(
        sink.events.filter((event) => event.op === "coding-sidecar.gateway.turn-failed"),
      ).toHaveLength(1);
      const records = diagnostics.record.mock.calls
        .map(([record]) => record)
        .filter((record) => record.source === "coding-sidecar-gateway.stream");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        correlationId: "request-truncated",
        parentCorrelationId: "run-truncated",
        errorClass: "ProviderError",
        code: "GATEWAY_PROVIDER_ERROR",
      });
      expect(records[0]?.frames?.some((frame) => frame.includes("coding-sidecar-gateway"))).toBe(
        true,
      );
    },
  );

  // 2026-10-28 stability blocker: a terminal tool call larger than Node's high-water mark used to be
  // destroyed mid-frame. It is queued whole for a reader that is behind, the response ends, and the
  // finished provider stream is released at once.
  it("queues the whole terminal tool call for a reader that is behind and ends the response", async () => {
    let returned = false;
    const toolResponse: NormalizedResponse = {
      ...assistantResponse("azure-coding-model"),
      content: "",
      toolCalls: [{ id: "call-1", name: "workspace_read", arguments: { path: "README.md" } }],
    };
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      try {
        await Promise.resolve();
        yield { type: "done", response: toolResponse };
      } finally {
        returned = true;
      }
    };
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const response = stalledReaderResponse({ captureBody: true, acceptedWrites: 1 });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "tool call backpressure" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };

    const result = await handleCodingSidecarGatewayChatCompletions(context, {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-tool-backpressure" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      diagnostics,
    });

    expect(result).toBe(STREAMING);
    expect(returned).toBe(true);
    expect(response.res.writableEnded).toBe(true);
    expect(response.body()).toContain('"tool_calls"');
    expect(response.body()).toContain("data: [DONE]");
    expect(diagnostics.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ errorClass: "SseBackpressureKill" }),
    );
  });

  it("returns an opaque 503 when stream construction fails before committing SSE headers", async () => {
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "construct stream" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };

    const result = await handleCodingSidecarGatewayChatCompletions(
      context,
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-setup" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> => {
          throw new Error("private stream setup failure");
        },
      ),
    );

    assertRouteResult(result);
    expect(result).toMatchObject({ status: 503 });
    expect(response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
  });
  it("projects an available coding-capable model without provider endpoint or credential details", () => {
    const result = resolveCodingSafeSidecarGatewayProfile(configValue(provider(), capability()));

    expect(result).toMatchObject({
      status: "available",
      profileId: "coding-safe-openai-compatible",
      modelAlias: "azure-coding-model",
      localEndpointPath: "/api/coding-sidecar/gateway",
      // Lab ledger F2: the fixture capability streams, so the profile streams by default.
      supportsStreaming: true,
      supportsToolCalling: true,
    });
    expect(JSON.stringify(result)).not.toContain("baseUrl");
    expect(JSON.stringify(result)).not.toContain("apiKey");
    expect(JSON.stringify(result)).not.toContain("api-key");
  });

  it("surfaces the same content-free projection through the profile route", async () => {
    const put = vi.fn((_runId: string, _json: string): string => "");
    const context = {
      req: mockRequest({ method: "GET", url: "/api/coding-sidecar/gateway/profile" }),
      res: mockResponse().res,
      params: {},
      url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile"),
      correlationId: undefined,
    } satisfies RouteContext;
    const deps = depsValue(configValue(provider(), capability()), undefined, {}, undefined, {
      codingWorkbenchEvidenceStore: {
        put,
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
    });
    const result = await handleCodingSidecarGatewayProfile(context, freshProfileDeps(deps));

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: "available",
      profileId: "coding-safe-openai-compatible",
      modelAlias: "azure-coding-model",
    });
    expect(JSON.stringify(result.body)).not.toContain("baseUrl");
    expect(JSON.stringify(result.body)).not.toContain("apiKey");
    expect(put).not.toHaveBeenCalled();
  });

  // F-01: `status: "available"` describes the stored configuration, so the profile also publishes
  // the model's live verification. Customer 1.3.4: the field used to be the gateway-wide word of the
  // LAST probe of ANY model, so a busy neighbour's failed probe read as "failed" for a model that had
  // just answered, and the Workbench kept saying it was still checking the model source.
  it("publishes the selected model's own readiness, not another model's last probe", async () => {
    const context = {
      req: mockRequest({ method: "GET", url: "/api/coding-sidecar/gateway/profile" }),
      res: mockResponse().res,
      params: {},
      url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile"),
      correlationId: undefined,
    } satisfies RouteContext;
    const config = configValue(provider(), capability());
    const holder = freshServingHolder(config);
    holder.recordVerification("failed");

    const profile = await handleCodingSidecarGatewayProfile(context, {
      ...depsValue(config),
      gatewayConfig: holder,
    });

    expect(profile.body).toMatchObject({
      status: "available",
      modelAlias: "azure-coding-model",
      verification: "verified",
    });
  });

  // The owner's model picker (customer 1.3.4): the profile describes the model the person chose,
  // not the default the server would elect; an id the gateway does not configure is ignored.
  it("describes the model chosen in the picker through the modelId query", async () => {
    const second = "second-coding-model";
    const config: GatewayConfig = {
      ...configValue(provider(), capability()),
      providers: [provider(), provider({ modelId: second })],
      capabilities: [capability(), capability({ id: second })],
    };
    const holder = freshServingHolder(config);
    const read = async (query: string): Promise<unknown> =>
      (
        await handleCodingSidecarGatewayProfile(
          {
            req: mockRequest({ method: "GET", url: `/api/coding-sidecar/gateway/profile${query}` }),
            res: mockResponse().res,
            params: {},
            url: new URL(`http://127.0.0.1/api/coding-sidecar/gateway/profile${query}`),
            correlationId: undefined,
          } satisfies RouteContext,
          { ...depsValue(config), gatewayConfig: holder },
        )
      ).body;

    expect(await read(`?modelId=${second}`)).toMatchObject({
      status: "available",
      modelAlias: second,
      verification: "verified",
    });
    const elected = await read("");
    expect(await read("?modelId=not-configured")).toEqual(elected);

    holder.recordVerifiedCapability(
      second,
      { conversationReady: false },
      new Date().toISOString(),
      holder.generation(),
    );
    expect(await read(`?modelId=${second}`)).toMatchObject({
      status: "unavailable",
      reason: "conversation-not-ready",
    });
  });

  // An idle model retains its startup readiness on passive reads and picker selections.
  it("reuses cached startup readiness on passive reads and picker selections", async () => {
    const context = (query: string): RouteContext => ({
      req: mockRequest({ method: "GET", url: `/api/coding-sidecar/gateway/profile${query}` }),
      res: mockResponse().res,
      params: {},
      url: new URL(`http://127.0.0.1/api/coding-sidecar/gateway/profile${query}`),
      correlationId: "corr-profile-expired",
    });
    const config = configValue(provider(), capability());
    const holder = probeVerifiedGatewayConfig(config);
    holder.recordVerifiedCapability(
      "azure-coding-model",
      { conversationReady: true },
      new Date(Date.now() - CONVERSATION_READINESS_CACHED_AFTER_MS - 60_000).toISOString(),
      holder.generation(),
    );
    const fetch = vi.fn(() =>
      Promise.resolve(
        Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }),
      ),
    );
    const deps: UiHandlerDeps = {
      ...depsValue(config),
      gatewayConfig: holder,
      gatewayReadinessFetch: fetch,
    };
    try {
      const passive = await handleCodingSidecarGatewayProfile(context(""), deps);
      expect(fetch).not.toHaveBeenCalled();
      expect(passive.body).toMatchObject({
        status: "available",
        modelAlias: "azure-coding-model",
        verification: "verified",
      });

      const chosen = await handleCodingSidecarGatewayProfile(context("?check=1"), deps);
      expect(fetch).not.toHaveBeenCalled();
      expect(chosen.body).toMatchObject({
        status: "available",
        modelAlias: "azure-coding-model",
        verification: "verified",
      });

      // Repeated selections add no provider readiness request.
      await handleCodingSidecarGatewayProfile(context("?check=1"), deps);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await stopConfiguredConversationReadiness(deps);
    }
  });

  // #3591 (1.1.7): the browser reads this profile with a 15 s deadline. While the automatic probe
  // of a slow gateway is still running, the read must answer within the bounded wait and say that
  // the verification is pending, instead of hanging until the browser gives up or refusing.
  it("answers within the bounded wait with a pending verification while the probe still runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    resetCodingWorkbenchContextWindowProbesForTests();
    try {
      const context = {
        req: mockRequest({ method: "GET", url: "/api/coding-sidecar/gateway/profile?check=1" }),
        res: mockResponse().res,
        params: {},
        url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile?check=1"),
        correlationId: undefined,
      } satisfies RouteContext;
      const config = configValue(
        provider(),
        capability({ contextWindow: 4_096, contextWindowAssumed: true }),
      );
      const deps: UiHandlerDeps = {
        ...depsValue(config),
        gatewayConfig: {
          storagePath: "/dev/null",
          current: () => config,
          present: () => true,
          set: () => undefined,
          generation: () => 0,
          verification: () => "verified",
          recordVerification: () => undefined,
          verifiedCapability: activatedAtGeneration(0),
          recordVerifiedCapability: () => undefined,
          clearVerifiedCapability: () => false,
        },
        gatewayReadinessFetch: (): Promise<Response> =>
          new Promise<Response>(() => {
            // The gateway never answers within the test: the probe stays in flight.
          }),
      };
      const read = handleCodingSidecarGatewayProfile(context, deps);
      const passive = await handleCodingSidecarGatewayProfile(
        { ...context, url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile") },
        deps,
      );
      expect(passive.body).toEqual({
        status: "unavailable",
        reason: "model-verification-pending",
      });
      await vi.advanceTimersByTimeAsync(PROFILE_PROBE_WAIT_MS);
      const result = await read;
      expect(result.body).toEqual({
        status: "unavailable",
        reason: "model-verification-pending",
      });
    } finally {
      vi.useRealTimers();
      resetCodingWorkbenchContextWindowProbesForTests();
    }
  });

  // #3603: a model chosen in the picker whose window cannot hold a coding run's prompt was admitted
  // to a run; the sidecar rejected its first call and the run waited out the start timeout. The start
  // now refuses it with the same rule the readiness projection applies to the default model.
  it("admits a run's model only when its window holds a coding run's prompt", () => {
    const roomy = configValue(provider(), capability({ contextWindow: 128_000 }));
    expect(
      admitCodingRunModel(roomy, "azure-coding-model", undefined, freshServingHolder(roomy)),
    ).toEqual({
      profileId: "azure-coding-model",
    });
    const cramped = configValue(provider(), capability({ contextWindow: 4_096 }));
    expect(() =>
      admitCodingRunModel(cramped, "azure-coding-model", undefined, freshServingHolder(cramped)),
    ).toThrow(
      expect.objectContaining({
        name: "CodingRuntimeLaunchRejectedError",
        failureCode: "model-unavailable",
        reason: "model-context-window-insufficient",
      }) as Error,
    );
    expect(() => admitCodingRunModel(undefined, undefined, undefined, undefined)).toThrow(
      expect.objectContaining({ failureCode: "model-unavailable" }) as Error,
    );
    expect(() =>
      admitCodingRunModel(roomy, "azure-coding-model", "high", freshServingHolder(roomy)),
    ).toThrow(expect.objectContaining({ reason: "reasoning-effort-unavailable" }) as Error);
  });

  it("names a pending window verification at the start instead of refusing the model outright", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    resetCodingWorkbenchContextWindowProbesForTests();
    try {
      const config = configValue(
        provider(),
        capability({ contextWindow: 4_096, contextWindowAssumed: true }),
      );
      const deps: UiHandlerDeps = {
        ...depsValue(config),
        gatewayConfig: {
          storagePath: "/dev/null",
          current: () => config,
          present: () => true,
          set: () => undefined,
          generation: () => 0,
          verification: () => "verified",
          recordVerification: () => undefined,
          verifiedCapability: activatedAtGeneration(0),
          recordVerifiedCapability: () => undefined,
          clearVerifiedCapability: () => false,
        },
        gatewayReadinessFetch: (): Promise<Response> =>
          new Promise<Response>(() => {
            // The gateway never answers within the test: the probe stays in flight.
          }),
      };
      const read = handleCodingSidecarGatewayProfile(
        {
          req: mockRequest({ method: "GET", url: "/api/coding-sidecar/gateway/profile?check=1" }),
          res: mockResponse().res,
          params: {},
          url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile?check=1"),
          correlationId: undefined,
        },
        deps,
      );
      expect(() =>
        admitCodingRunModel(config, "azure-coding-model", undefined, freshServingHolder(config)),
      ).toThrow(expect.objectContaining({ reason: "model-verification-pending" }) as Error);
      await vi.advanceTimersByTimeAsync(PROFILE_PROBE_WAIT_MS);
      await read;
    } finally {
      vi.useRealTimers();
      resetCodingWorkbenchContextWindowProbesForTests();
    }
  });

  // Review of #3591: an unverified tool-calling proof answers `unavailable` before the automatic
  // probe has run. While that probe is still open the read must say so too — the Workbench polls
  // only that reason — instead of a refusal that stands until an unrelated refresh.
  it("answers with a pending verification while the tool-calling probe of an unverified model runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    resetCodingWorkbenchContextWindowProbesForTests();
    try {
      const context = {
        req: mockRequest({ method: "GET", url: "/api/coding-sidecar/gateway/profile?check=1" }),
        res: mockResponse().res,
        params: {},
        url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile?check=1"),
        correlationId: undefined,
      } satisfies RouteContext;
      const aged = capability({
        toolCallingVerification: {
          status: "verified",
          checkedAt: new Date(
            Date.now() - TOOL_CALLING_VERIFICATION_MAX_AGE_MS - 60_000,
          ).toISOString(),
          probe: "gateway-tool-calling-v1",
          configurationFingerprint: "test-fingerprint",
        },
      });
      const config = configValue(provider(), aged);
      const deps: UiHandlerDeps = {
        ...depsValue(config),
        gatewayConfig: {
          storagePath: "/dev/null",
          current: () => config,
          present: () => true,
          set: () => undefined,
          generation: () => 0,
          verification: () => "verified",
          recordVerification: () => undefined,
          verifiedCapability: activatedAtGeneration(0),
          recordVerifiedCapability: () => undefined,
          clearVerifiedCapability: () => false,
        },
        gatewayReadinessFetch: (): Promise<Response> =>
          new Promise<Response>(() => {
            // The gateway never answers within the test: the tool-calling probe stays in flight.
          }),
      };
      const read = handleCodingSidecarGatewayProfile(context, deps);
      await vi.advanceTimersByTimeAsync(PROFILE_PROBE_WAIT_MS);
      const result = await read;
      expect(result.body).toEqual({ status: "unavailable", reason: "model-verification-pending" });
    } finally {
      vi.useRealTimers();
      resetCodingWorkbenchContextWindowProbesForTests();
    }
  });

  it("fails closed through the profile route when the injected model source is subscription-backed", async () => {
    const context = {
      req: mockRequest({ method: "GET", url: "/api/coding-sidecar/gateway/profile" }),
      res: mockResponse().res,
      params: {},
      url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile"),
      correlationId: undefined,
    } satisfies RouteContext;
    const result = await handleCodingSidecarGatewayProfile(
      context,
      depsValue(
        configValue(provider(), capability()),
        undefined,
        {},
        {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        { modelSource: "chatgpt-codex-subscription-profile" },
      ),
    );

    expect(result).toEqual({
      status: 200,
      body: {
        status: "unavailable",
        reason: "subscription-source",
      },
    });
  });

  it.each([
    {
      label: "Azure",
      config: configValue(
        provider({ endpointStyle: "azure-openai-deployment", apiKeyHeaderName: "api-key" }),
        capability(),
      ),
    },
    {
      label: "LiteLLM",
      config: configValue(
        provider({
          modelId: "litellm-coding-model",
          baseUrl: "https://litellm.example/v1",
          apiKey: "litellm-secret",
          apiKeyHeaderName: "x-litellm-key",
          endpointStyle: "openai-compatible",
        }),
        capability({ id: "litellm-coding-model" }),
      ),
    },
    {
      label: "CodeCoda",
      config: configValue(
        provider({
          modelId: "codecoda-coding-model",
          baseUrl: "https://codecoda.example/v1",
          apiKey: "codecoda-secret",
          apiKeyHeaderName: "x-api-key",
        }),
        capability({ id: "codecoda-coding-model" }),
      ),
    },
  ])("selects $label-style provider config and keeps the projection content-free", ({ config }) => {
    const result = resolveCodingSafeSidecarGatewayProfile(config);

    expect(result.status).toBe("available");
    expect(JSON.stringify(result)).not.toContain("https://");
    expect(JSON.stringify(result)).not.toContain("api-key");
    expect(JSON.stringify(result)).not.toContain("x-litellm-key");
    expect(JSON.stringify(result)).not.toContain("x-api-key");
  });

  it.each([
    {
      label: "non-chat",
      config: configValue(
        provider({ modelId: "text-model" }),
        capability({ id: "text-model", kind: "embedding" }),
      ),
      reason: "non-chat",
    },
    {
      // No tool calling means the forced probe refuted it: a demoted verified proof is one the
      // Workbench renews (strict-gateway-field.test.ts, "after a restart the day after setup").
      label: "no tool calling",
      config: configValue(
        provider({ modelId: "no-tools" }),
        capability({
          id: "no-tools",
          toolCalling: false,
          toolCallingVerification: {
            status: "unsupported",
            checkedAt: new Date().toISOString(),
            probe: "gateway-tool-calling-v1",
            configurationFingerprint: "test-fingerprint",
          },
        }),
      ),
      reason: "no-tool-calling",
    },
    {
      label: "missing credential",
      config: configValue(
        provider({ modelId: "missing-credential", baseUrl: " ", apiKey: "" }),
        capability({ id: "missing-credential" }),
      ),
      reason: "missing-credentials",
    },
  ])("fails closed for $label", ({ config, reason }) => {
    expect(resolveCodingSafeSidecarGatewayProfile(config)).toEqual({
      status: "unavailable",
      reason,
    });
  });

  // Owner decision for 1.1.1: a gateway-discovered model carries neither a coding use case nor
  // the manual workflow flag, and must still power the Workbench once its tool calling is proven.
  it("admits a verified tool-calling chat model without a coding label or workflow flag", () => {
    const config = configValue(
      provider({ modelId: "chat-only-sidecar" }),
      capability({
        id: "chat-only-sidecar",
        preferredUseCases: ["Chat"],
        workflowEligible: false,
      }),
    );

    expect(resolveCodingSafeSidecarGatewayProfile(config)).toMatchObject({
      status: "available",
      modelAlias: "chat-only-sidecar",
    });
  });

  it("fails closed for deployment policy and subscription source", () => {
    expect(
      resolveCodingSafeSidecarGatewayProfile(configValue(provider(), capability()), {
        deploymentPolicyDisabled: true,
      }),
    ).toEqual({ status: "unavailable", reason: "deployment-policy-disabled" });
    expect(
      resolveCodingSafeSidecarGatewayProfile(configValue(provider(), capability()), {
        modelSource: "chatgpt-codex-subscription-profile",
      }),
    ).toEqual({ status: "unavailable", reason: "subscription-source" });
  });

  it("routes chat completions through the fake seam without provider endpoint or credential data in the request", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );
    const context = routeContext({
      model: "azure-coding-model",
      messages: [{ role: "user", content: "continue" }],
      tools: [],
      temperature: 0.2,
      top_p: 0.9,
    });

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      model: "azure-coding-model",
      choices: [{ message: { role: "assistant", content: "assistant-content" } }],
    });
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.maxOutputTokens).toBe(4_096);
    expect(JSON.stringify(seenRequests[0])).not.toContain("baseUrl");
    expect(JSON.stringify(seenRequests[0])).not.toContain("apiKey");
    expect(JSON.stringify(seenRequests[0])).not.toContain("api-key");
    expect(JSON.stringify(result.body)).not.toContain("provider-secret");
  });

  // ADR-0173 D5: the buffered chat completion request built for the gateway must carry the HTTP
  // request's correlation id in GatewayCallRequest.logContext, so a gateway retry/circuit-breaker
  // line for this call joins the same trail as the sidecar request that triggered it.
  it("threads the request correlation id into the Gateway double's GatewayCallRequest.logContext", async () => {
    const seenRequests: GatewayCallRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayCallRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayCallRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );
    const context: RouteContext = {
      ...routeContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "continue" }],
      }),
      correlationId: "sidecar-corr-logcontext-0001",
    };

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.logContext?.correlationId).toBe("sidecar-corr-logcontext-0001");
    // The run is the parent of the call, so the run's timeline shows its model calls.
    expect(seenRequests[0]?.logContext?.parentCorrelationId).toBe("run-gateway-test");
  });

  it("returns BAD_REQUEST for malformed OpenAI-compatible tools", async () => {
    const deps = depsValue(configValue(provider(), capability()));
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "continue" }],
        tools: [{ type: "function", function: { name: "search", parameters: [] } }],
      }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Request body tools must be OpenAI-compatible function tools.",
        },
      },
    });
  });

  it("rejects a non-catalog handwritten tool before the gateway request", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "continue" }],
        tools: [
          {
            type: "function",
            function: {
              name: "search",
              description: "Look up files",
              parameters: {
                type: "object",
                properties: {
                  query: { type: "string" },
                },
                required: ["query"],
              },
            },
          },
        ],
      }),
      deps,
    );

    assertRouteResult(result);
    expect(result.status).toBe(403);
    expect(seenRequests).toHaveLength(0);
  });

  it("returns BAD_REQUEST for invalid JSON bodies via readJsonObject", async () => {
    const deps = depsValue(configValue(provider(), capability()));
    const result = await handleCodingSidecarGatewayChatCompletions(routeContext("{"), deps);

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Request body is not valid JSON.",
        },
      },
    });
  });

  it("returns BAD_REQUEST for invalid temperature before calling the gateway", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [{ role: "user", content: "continue" }],
        temperature: 2.1,
      }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Request body temperature must be a finite number between 0 and 2.",
        },
      },
    });
    expect(seenRequests).toHaveLength(0);
  });

  it("returns BAD_REQUEST for invalid top_p before calling the gateway", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [{ role: "user", content: "continue" }],
        top_p: 1.1,
      }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Request body top_p must be a finite number between 0 and 1.",
        },
      },
    });
    expect(seenRequests).toHaveLength(0);
  });

  it("returns a provider context overflow when messages exceed maxInputMessages", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const maxInputMessages = profileMaxInputMessages();
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: Array.from({ length: maxInputMessages + 1 }, (_, index) => ({
          role: "user",
          content: `message-${String(index)}`,
        })),
      }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "context_length_exceeded",
          message: `Request body messages exceed profile maxInputMessages (${String(maxInputMessages)}).`,
        },
      },
    });
    expect(seenRequests).toHaveLength(0);
  });

  it.each([false, true])(
    "records the binding input ceiling on actual sidecar request (overlimit=%s)",
    async (overlimit) => {
      const sink = captureServerLog("info");
      const seen: GatewayRequest[] = [];
      const config = configValue(
        provider(),
        capability({ contextWindow: 128_000, maxInputTokens: 16_000 }),
      );
      const deps = depsValue(
        config,
        (_config, modelId) =>
          (request): Promise<NormalizedResponse> => {
            seen.push(request);
            return Promise.resolve(assistantResponse(modelId));
          },
      );
      const result = await handleCodingSidecarGatewayChatCompletions(
        routeContext({
          messages: [
            {
              role: "user",
              content: overlimit ? "x ".repeat(40_000) : "bounded input",
            },
          ],
        }),
        deps,
      );
      assertRouteResult(result);
      expect(result.status).toBe(overlimit ? 400 : 200);
      expect(seen).toHaveLength(overlimit ? 0 : 1);
      if (overlimit) {
        expect(result.body).toMatchObject({ error: { code: "context_length_exceeded" } });
        expect(JSON.stringify(result.body)).toContain("inputTokenLimit (16000)");
      }
      const op = overlimit
        ? "coding-sidecar.gateway.rejected"
        : "coding-sidecar.gateway.request-validated";
      const event = sink.events.find((entry) => entry.op === op);
      expect(event?.extra).toMatchObject({
        inputTokenLimit: 16_000,
        admissiblePromptTokens: 16_000,
      });
      if (overlimit) {
        expectActivityLogProof(
          "coding-sidecar.gateway.rejected.line",
          formatActivityLogProofLine(event ?? {}),
        );
      } else {
        expectActivityLogProof(
          "coding-sidecar.gateway.request-validated.line",
          formatActivityLogProofLine(event ?? {}),
        );
      }
      expect(JSON.stringify(sink.events)).not.toContain("bounded input");
    },
  );

  it("accepts a bounded coding transcript beyond 64 KB within the profile token allowance", async () => {
    const sink = captureServerLog("info");
    const seen: GatewayRequest[] = [];
    const deps = depsValue(configValue(provider(), capability()), (_config, modelId) => {
      return (request: GatewayRequest): Promise<NormalizedResponse> => {
        seen.push(request);
        return Promise.resolve(assistantResponse(modelId));
      };
    });
    const content = "bounded source context\n".repeat(3_500);
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content }] }),
      deps,
    );
    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.messages).toEqual([{ role: "user", content }]);
    const validated = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.request-validated",
    );
    expect(validated?.correlationId).toEqual(expect.any(String));
    expect(validated?.extra).toMatchObject({
      maxRequestBytes: 4_194_304,
      inputMessageCount: 1,
      offeredToolCount: 0,
      completeness: "complete",
      loss: "none",
    });
    expect(validated?.extra?.estimatedPromptTokens).toEqual(expect.any(Number));
    // #3591 (1.1.7): the output allowance actually sent is part of the request's evidence.
    expect(validated?.extra?.maxOutputTokens).toEqual(expect.any(Number));
    expect(
      activityLogEventRegistration(validated as unknown as Readonly<Record<PropertyKey, unknown>>),
    ).toBeDefined();
    expect(JSON.stringify(sink.events)).not.toContain("bounded source context");
    const persistedValidated = expectActivityLogProof(
      "coding-sidecar.gateway.request-validated.line",
      formatActivityLogProofLine(validated ?? {}),
    );
    expect(persistedValidated).toMatchObject({ maxRequestBytes: 4_194_304, inputMessageCount: 1 });
  });

  it("rejects an over-limit assistant tool-call continuation before provider dispatch or spend", async () => {
    const providerCall = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const admitModelCall = vi.fn(() => ({ ok: true, runId: "run-tool-context" }));
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-tool-context" } }),
      () => providerCall,
    );
    const deps = {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        admitModelCall,
      },
    } as UiHandlerDeps;
    const privateArguments = { patch: "x".repeat(600_000) };

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [
          { role: "user", content: "continue" },
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call-large",
                type: "function",
                function: {
                  name: "keiko_changeset_edit",
                  arguments: JSON.stringify(privateArguments),
                },
              },
            ],
          },
          { role: "tool", content: "rejected", tool_call_id: "call-large" },
        ],
        tools: modelVisibleTools(),
      }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "context_length_exceeded",
          message: expect.stringMatching(
            /^Request body estimated prompt tokens exceed profile maxPromptTokens \(128000\) less the reserved output allowance \(\d+ admissible\)\.$/,
          ) as string,
        },
      },
    });
    expect(providerCall).not.toHaveBeenCalled();
    expect(admitModelCall).not.toHaveBeenCalled();
  });

  it("retains a hard transport cap and body-free rejection before model dispatch", async () => {
    const sink = captureServerLog("warn");
    const eventHub = new CodingRuntimeEventHub();
    const calls = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const deps = {
      ...depsValue(configValue(provider(), capability()), () => calls),
      codingRuntimeEventHub: eventHub,
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 4 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "private-overflow".repeat(300_000) }] }),
      deps,
    );
    assertRouteResult(result);
    expect(result.status).toBe(413);
    expect(calls).not.toHaveBeenCalled();
    const rejected = sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected");
    expect(rejected?.extra).toMatchObject({ reason: "request-too-large" });
    const replay = eventHub.replay("run-gateway-test");
    expect(replay.ok && replay.events).toMatchObject([
      { kind: "runtime-event", eventKind: "failure-redacted", failureCode: "turn-rejected" },
    ]);
    expect(
      sink.events.filter((event) => event.op === "coding-sidecar.gateway.turn-failed"),
    ).toHaveLength(1);
    expect(JSON.stringify(sink.events)).not.toContain("private-overflow");
  });

  it("bounds sidecar prompt admission by the independent input ceiling", () => {
    expect(
      admissiblePromptTokens({
        maxPromptTokens: 128_000,
        maxOutputTokens: 8_000,
        inputTokenLimit: 16_000,
      }),
    ).toBe(16_000);
  });

  it("returns a provider context overflow when estimated prompt tokens exceed maxPromptTokens", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability({ contextWindow: 16 })),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [{ role: "user", content: "x".repeat(400) }],
      }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "context_length_exceeded",
          message: expect.stringMatching(
            /^Request body estimated prompt tokens exceed profile maxPromptTokens \(16\) less the reserved output allowance \(-?\d+ admissible\)\.$/,
          ) as string,
        },
      },
    });
    expect(seenRequests).toHaveLength(0);
  });

  it("accepts normal prompts when capability token geometry is not yet enriched", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability({ contextWindow: 0, maxOutputTokens: 0 })),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [{ role: "user", content: "normal prompt ".repeat(50) }],
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 200 });
    expect(seenRequests).toHaveLength(1);
  });

  it("aggregates accepted counts without a durable per-request evidence write", async () => {
    const rootPut = vi.fn((_runId: string, _json: string): string => "");
    const codingPut = vi.fn((_runId: string, _json: string): string => "");
    const record =
      vi.fn<
        (event: {
          readonly runId: string;
          readonly outcome: "accepted" | "cancelled" | "failed" | "output-limit";
          readonly completionTokens: number;
          readonly outputBytes: number;
        }) => void
      >();
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (_request: GatewayRequest): Promise<NormalizedResponse> => {
          return Promise.resolve(assistantResponse(modelId));
        };
      },
      {},
      {
        put: rootPut,
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      {
        codingWorkbenchEvidenceStore: {
          put: codingPut,
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        evidenceAggregator: { record },
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "continue" }],
      }),
      deps,
    );

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(rootPut).not.toHaveBeenCalled();
    expect(codingPut).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith({
      runId: "run-gateway-test",
      outcome: "accepted",
      completionTokens: 8,
      outputBytes: expect.any(Number) as number,
    });
  });

  it.each([
    [
      "synchronous",
      (): void => {
        throw new Error("customer/path/secret-sync");
      },
    ],
    ["asynchronous", (): Promise<void> => Promise.reject(new Error("customer/path/secret-async"))],
  ])(
    "emits a content-free diagnostic for %s evidence aggregation failure",
    async (_kind, record) => {
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const deps = depsValue(
        configValue(provider(), capability()),
        (
          _config: GatewayConfig,
          modelId: string,
        ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
          return (_request: GatewayRequest): Promise<NormalizedResponse> => {
            return Promise.resolve(assistantResponse(modelId));
          };
        },
        {},
        {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        { diagnostics, evidenceAggregator: { record } },
      );

      const result = await handleCodingSidecarGatewayChatCompletions(
        routeContext({
          model: "azure-coding-model",
          messages: [{ role: "user", content: "continue" }],
        }),
        deps,
      );

      assertRouteResult(result);
      expect(result.status).toBe(200);
      await vi.waitFor(() => {
        expect(diagnostics.record).toHaveBeenCalledTimes(1);
      });
      expect(diagnostics.record).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: "run-gateway-test",
          operation: "POST /api/coding-sidecar/gateway/chat/completions",
          source: "coding-sidecar-gateway.evidence-aggregation",
          errorClass: "CodingSidecarGatewayEvidenceAggregationFailure",
          message: "sidecar-gateway-evidence-aggregation-failed",
        }),
      );
      expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("customer/path/secret");
    },
  );

  it("does not substitute diagnostics or root evidence for the optional aggregator", async () => {
    const rootPut = vi.fn((_runId: string, _json: string): string => "");
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (_request: GatewayRequest): Promise<NormalizedResponse> => {
          return Promise.resolve(assistantResponse(modelId));
        };
      },
      {},
      {
        put: rootPut,
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      { diagnostics },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "continue" }],
      }),
      deps,
    );

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(rootPut).not.toHaveBeenCalled();
    expect(diagnostics.record).not.toHaveBeenCalled();
  });

  it("returns a content-free unavailable error when deployment policy disables the gateway", async () => {
    const deps = depsValue(configValue(provider(), capability()), undefined, {
      KEIKO_CODING_SIDECAR_DISABLED: "1",
    });
    const context = routeContext({
      messages: [{ role: "user", content: "continue" }],
    });

    const result = await handleCodingSidecarGatewayChatCompletions(context, deps);

    expect(result).toEqual({
      status: 503,
      body: {
        error: {
          code: "CODING_SIDECAR_UNAVAILABLE",
          message: "Coding sidecar gateway is unavailable.",
        },
      },
    });
  });

  it("diagnoses unavailable gateway profiles without recording request bodies", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = depsValue(
      configValue(provider(), capability()),
      undefined,
      { KEIKO_CODING_SIDECAR_DISABLED: "1" },
      undefined,
      { diagnostics },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [{ role: "user", content: "private runtime task text" }],
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 503 });
    expect(diagnostics.record).toHaveBeenCalledOnce();
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "coding-sidecar-gateway.chat",
        errorClass: "CodingSidecarGatewayUnavailable",
        message: "coding-sidecar-gateway-profile-unavailable",
        code: "status=unavailable:reason=deployment-policy-disabled:config=configured:gateway=configured:source=model-gateway:selector=absent:authority=gateway",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private runtime task");
  });

  it("returns a content-free unavailable error for the injected subscription-backed model source", async () => {
    const rootPut = vi.fn((_runId: string, _json: string): string => "");
    const codingPut = vi.fn((_runId: string, _json: string): string => "");
    const deps = depsValue(
      configValue(provider(), capability()),
      undefined,
      {},
      {
        put: rootPut,
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      {
        modelSource: "chatgpt-codex-subscription-profile",
        codingWorkbenchEvidenceStore: {
          put: codingPut,
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
      },
    );
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [{ role: "user", content: "continue" }],
      }),
      deps,
    );

    expect(result).toEqual({
      status: 503,
      body: {
        error: {
          code: "CODING_SIDECAR_UNAVAILABLE",
          message: "Coding sidecar gateway is unavailable.",
        },
      },
    });
    expect(rootPut).not.toHaveBeenCalled();
    expect(codingPut).not.toHaveBeenCalled();
  });

  it("aggregates a content-free failure without a durable per-request evidence write", async () => {
    const rootPut = vi.fn((_runId: string, _json: string): string => "");
    const codingPut = vi.fn((_runId: string, _json: string): string => "");
    let capturedDiagnostic: ServerDiagnosticRecord | undefined;
    const diagnostics = {
      record: vi.fn((record: ServerDiagnosticRecord): void => {
        capturedDiagnostic = record;
      }),
    };
    const record = vi.fn();
    const hostileMessage =
      "tool call '/Users/customer/private-repo/secret-tool' has non-JSON arguments";
    const gatewayError = new ProviderError(hostileMessage, 400);
    gatewayError.requestId = "gateway-request-1";
    const deps = depsValue(
      configValue(provider(), capability()),
      (): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (_request: GatewayRequest): Promise<NormalizedResponse> => {
          return Promise.reject(gatewayError);
        };
      },
      {},
      {
        put: rootPut,
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      {
        diagnostics,
        codingWorkbenchEvidenceStore: {
          put: codingPut,
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        evidenceAggregator: { record },
      },
    );
    const eventHub = new CodingRuntimeEventHub();
    const runtimeDeps = {
      ...deps,
      codingRuntimeEventHub: eventHub,
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [{ role: "user", content: "continue" }],
      }),
      runtimeDeps,
    );

    // A provider 400 is a rejection no retry can change: the runtime reads Keiko's own fixed 400,
    // never the provider's text (lab 2026-09-26).
    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "The model provider rejected this turn.",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("secret-tool");
    expect(rootPut).not.toHaveBeenCalled();
    expect(codingPut).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith({
      runId: "run-gateway-test",
      outcome: "failed",
      completionTokens: 0,
      outputBytes: 0,
    });
    expect(diagnostics.record).toHaveBeenCalledTimes(1);
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "coding-sidecar-gateway.chat",
        errorClass: "ProviderError",
        code: "GATEWAY_PROVIDER_ERROR",
        gatewayRequestId: "gateway-request-1",
        correlationId: "run-gateway-test",
        message: "server-operation-failed",
      }),
    );
    const replay = eventHub.replay("run-gateway-test");
    expect(replay.ok && replay.events).toMatchObject([
      { kind: "runtime-event", eventKind: "failure-redacted", failureCode: "provider-failed" },
    ]);
    expect(JSON.stringify(capturedDiagnostic)).not.toContain(hostileMessage);
    expect(JSON.stringify(capturedDiagnostic)).not.toContain(
      "/Users/customer/private-repo/secret-tool",
    );
  });
});

describe("coding sidecar gateway turn failure projection", () => {
  afterEach(resetServerLogger);

  it("keeps concurrent failed requests distinct beneath their shared run", async () => {
    const sink = captureServerLog("warn");
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps = {
      ...depsValue(
        configValue(provider(), capability()),
        (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
          Promise.reject(new ProviderError("synthetic unavailable", 503)),
        {},
        undefined,
        { diagnostics },
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    const contexts = ["request-chat-a", "request-chat-b"].map((correlationId): RouteContext => ({
      ...routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      correlationId,
    }));
    await Promise.all(
      contexts.map((context) => handleCodingSidecarGatewayChatCompletions(context, deps)),
    );
    expect(diagnostics.record.mock.calls.map(([record]) => record)).toMatchObject([
      { correlationId: "request-chat-a", parentCorrelationId: "run-gateway-test" },
      { correlationId: "request-chat-b", parentCorrelationId: "run-gateway-test" },
    ]);
    expect(
      sink.events
        .filter((event) => event.op === "coding-sidecar.gateway.turn-failed")
        .map((event) => ({
          correlationId: event.correlationId,
          parentCorrelationId: event.parentCorrelationId,
        })),
    ).toEqual([
      { correlationId: "request-chat-a", parentCorrelationId: "run-gateway-test" },
      { correlationId: "request-chat-b", parentCorrelationId: "run-gateway-test" },
    ]);
  });

  it("publishes the authenticated secondary run's failure at its own revision", async () => {
    const sink = captureServerLog("warn");
    const hub = new CodingRuntimeEventHub();
    const runId = "run-gateway-test";
    const primarySnapshot = vi.fn(() => undefined);
    const secondary = {
      getSnapshot: vi.fn(() => ({ state: "running", revision: 23 })),
    } as unknown as NonNullable<UiHandlerDeps["codingRuntimeOrchestrator"]>;
    const deps: UiHandlerDeps = {
      ...depsValue(
        configValue(provider(), capability()),
        () => () => Promise.reject(new ConfigInvalidError("spend-budget-exceeded")),
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: primarySnapshot,
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      codingRuntimeEventHub: hub,
      resolveCodingRun: (id) =>
        id === runId
          ? { host: { operations: secondary, events: hub }, orchestrator: secondary }
          : undefined,
    };
    await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      deps,
    );
    expect(primarySnapshot).not.toHaveBeenCalled();
    expect(secondary.getSnapshot).toHaveBeenCalledWith(runId);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed"),
    ).toMatchObject({
      correlationId: runId,
      extra: { runId, revision: 23, publicationReason: "published" },
    });
    const replay = hub.replay(runId);
    expect(replay.ok && replay.events).toMatchObject([
      { revision: 23, failureCode: "turn-rejected" },
    ]);
  });

  it("records a failed SSE projection for an active run when the event hub is unavailable", async () => {
    const sink = captureServerLog("warn");
    const deps: UiHandlerDeps = {
      ...depsValue(
        configValue(provider(), capability()),
        () => () => Promise.reject(new ProviderError("synthetic unavailable", 503)),
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 4 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    };
    await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      deps,
    );
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed"),
    ).toMatchObject({
      correlationId: "run-gateway-test",
      extra: {
        runId: "run-gateway-test",
        revision: 4,
        published: false,
        publicationReason: "event-hub-unavailable",
      },
    });
  });

  it("records capacity pressure when a critical turn failure cannot be retained", async () => {
    const sink = captureServerLog("warn");
    const eventHub = new CodingRuntimeEventHub({ maxEvents: 1 });
    eventHub.publishTurnFailure("run-gateway-test", "running", 1, "provider-failed");
    const deps: UiHandlerDeps = {
      ...depsValue(
        configValue(provider(), capability()),
        () => () => Promise.reject(new ProviderError("synthetic unavailable", 503)),
      ),
      codingRuntimeEventHub: eventHub,
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 1 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    };
    await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      deps,
    );
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ published: false, publicationReason: "capacity-pressure" });
  });

  it("classifies a local spend rejection as a rejected turn", async () => {
    const sink = captureServerLog("warn");
    const deps: UiHandlerDeps = {
      ...depsValue(
        configValue(provider(), capability()),
        () => () => Promise.reject(new ConfigInvalidError("spend-budget-exceeded")),
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    };
    await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      deps,
    );
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ failureCode: "turn-rejected" });
  });

  it("classifies a streaming spend rejection before provider dispatch as a rejected turn", async () => {
    const sink = captureServerLog("warn");
    const stream = (): AsyncIterable<GatewayStreamChunk> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new ConfigInvalidError("spend-budget-exceeded")),
      }),
    });
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-spend" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => stream,
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "synthetic" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );
    expect(result).toBe(STREAMING);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ failureCode: "turn-rejected" });
  });

  it.each([
    new AuthenticationError("synthetic authentication failure"),
    new RateLimitError("synthetic rate limit"),
    new CircuitOpenError("synthetic circuit open"),
  ])("classifies streamed %s as a provider failure", async (error) => {
    const sink = captureServerLog("warn");
    const stream = (): AsyncIterable<GatewayStreamChunk> => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
    });
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-provider" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => stream,
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "synthetic" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ failureCode: "provider-failed" });
  });

  it.each([
    [new ProviderError("synthetic unavailable", 503), "provider-failed", 503],
    [new ProviderError("empty assistant stream", 200), "stream-incomplete", 503],
    // One damaged data line is retried like a cut stream; an oversized answer stays a final rejection.
    [new ProviderResponseInvalidError("coding", "json-invalid"), "stream-incomplete", 503],
    [new ProviderResponseInvalidError("coding", "size-exceeded"), "provider-failed", 400],
    // #3591 (1.1.7): the budget ran out before any content — a budget to raise, not a broken stream.
    [new ProviderOutputExhaustedError("coding"), "output-exhausted", 503],
    // #3610: the provider answered with neither content nor a tool call — not a broken stream.
    [new ProviderEmptyAnswerError("coding"), "empty-answer", 503],
    // 1.1.8 lab run: the model's tool call never matched its schema — not a provider rejection.
    [new MalformedToolCallError("tool call has non-JSON arguments"), "invalid-tool-call", 400],
    // PR #3617 review: the gateway's own redaction refused an answer nested too deep, tool call or
    // not. A Workbench guard rejected the turn; it keeps its diagnostic.
    [new ResponseRedactionError("synthetic redaction depth"), "turn-rejected", 400],
    [new TimeoutError("synthetic timeout"), "stream-incomplete", 503],
    // keiko-lab #54: a too long conversation is named, and answered so that the runtime compacts.
    [new ContextOverflowError("synthetic context limit"), "context-overflow", 400],
    [new CallerAttemptAdmissionError("synthetic caller grant"), "turn-rejected", 503],
  ] as const)("projects %s as %s without exposing provider text", async (error, code, status) => {
    const sink = captureServerLog("warn");
    const eventHub = new CodingRuntimeEventHub();
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const deps: UiHandlerDeps = {
      ...depsValue(configValue(provider(), capability()), () => () => Promise.reject(error)),
      diagnostics,
      codingRuntimeEventHub: eventHub,
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 2 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    };
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      deps,
    );
    expect(result).toMatchObject({ status });
    const replay = eventHub.replay("run-gateway-test");
    expect(replay.ok && replay.events).toMatchObject([{ failureCode: code }]);
    expect(JSON.stringify(replay)).not.toContain(error.message);
    const projected = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.turn-failed",
    );
    expect(projected).toMatchObject({
      correlationId: "run-gateway-test",
      extra: { runId: "run-gateway-test", revision: 2, failureCode: code, published: true },
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.turn-failed.emitted-line",
      formatActivityLogProofLine(projected ?? {}),
    );
    // PR #3617 review: the line carries the failure's Keiko-code frames, so a model-answer failure
    // that writes no error-level diagnostic still has them.
    expect(projected?.extra?.frames).toEqual(
      expect.arrayContaining([expect.stringMatching(/^packages\/keiko-server\//u)]),
    );
    // A turn the model ended without a usable answer is its answer, not a server fault: no
    // error-level diagnostic, so no support incident for it. Every other cause keeps the diagnostic.
    const modelAnswer =
      code === "empty-answer" ||
      code === "output-exhausted" ||
      code === "invalid-tool-call" ||
      code === "context-overflow";
    expect(diagnostics.record).toHaveBeenCalledTimes(modelAnswer ? 0 : 1);
  });

  // Lab 2026-09-26: a provider that answered 400 to a turn was retried by the runtime without end —
  // `finish_reason: "error"` and a 503 both read as retryable to OpenCode 2.0.10. A rejection no retry
  // can change is now answered as a 400 the runtime treats as final; a retryable one keeps its answer.
  describe("a provider rejection no retry can change", () => {
    const rejection = new ProviderError("synthetic bad request", 400);
    const runningOrchestrator = {
      getSnapshot: () => ({ state: "running", revision: 5 }),
    } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
    const turnFailedLine = (events: readonly ServerLogEvent[]): ServerLogEvent | undefined =>
      events.find((event) => event.op === "coding-sidecar.gateway.turn-failed");
    const rejectionChunk =
      '"error":{"code":400,"type":"invalid_request_error","message":"The model provider rejected this turn."}';

    it("ends a malformed invocation after delivered text without an identical runtime retry", async () => {
      const sink = captureServerLog("warn");
      const response = mockResponse({ captureBody: true });
      const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield { type: "delta", token: "I will search now.\nThen read." };
        throw new MalformedToolCallError("private-malformed-invocation-canary");
      };
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-stream-malformed" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
            stream(),
        ),
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;
      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            stream: true,
            messages: [{ role: "user", content: "synthetic" }],
            tools: modelVisibleTools(),
          }),
          res: response.res,
        },
        deps,
      );
      expect(result).toBe(STREAMING);
      expect(response.body()).toContain("I will search now.");
      expect(response.body()).toContain(rejectionChunk);
      expect(response.body()).not.toContain('"finish_reason":"error"');
      expect(response.body()).not.toContain("private-malformed-invocation-canary");
      expect(turnFailedLine(sink.events)?.extra).toMatchObject({
        failureCode: "invalid-tool-call",
        runtimeRetry: "refused",
      });
    });
    it("ends a malformed invocation after delivered text without an identical runtime retry when the answer is a single line", async () => {
      const sink = captureServerLog("warn");
      const response = mockResponse({ captureBody: true });
      const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield { type: "delta", token: "I will search now." };
        throw new MalformedToolCallError("private-malformed-invocation-canary");
      };
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-stream-malformed-single" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
            stream(),
        ),
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;
      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            stream: true,
            messages: [{ role: "user", content: "synthetic" }],
            tools: modelVisibleTools(),
          }),
          res: response.res,
        },
        deps,
      );
      expect(result).toBe(STREAMING);
      expect(response.body()).toContain("I will search now.");
      expect(response.body()).toContain(rejectionChunk);
      expect(response.body()).not.toContain('"finish_reason":"error"');
      expect(response.body()).not.toContain("private-malformed-invocation-canary");
      expect(turnFailedLine(sink.events)?.extra).toMatchObject({
        failureCode: "invalid-tool-call",
        runtimeRetry: "refused",
      });
    });

    it.each([
      [rejection, 400, "refused"],
      [new AuthenticationError("synthetic credential refused"), 400, "refused"],
      [new ProviderError("synthetic unavailable", 503), 503, "allowed"],
      // PR #3625 review: statuses the runtime retries on its own stay retryable even where Keiko's
      // gateway does not retry them (409, 408, 504).
      [new ProviderError("synthetic conflict", 409), 503, "allowed"],
      [new ProviderError("synthetic request timeout", 408), 503, "allowed"],
      [new ProviderError("synthetic gateway timeout", 504), 503, "allowed"],
      [new RateLimitError("synthetic rate limit"), 503, "allowed"],
      [new CircuitOpenError("synthetic circuit open"), 503, "allowed"],
    ] as const)(
      "answers a non-streamed %s with %i and runtimeRetry %s",
      async (error, status, runtimeRetry) => {
        const sink = captureServerLog("warn");
        const deps: UiHandlerDeps = {
          ...depsValue(configValue(provider(), capability()), () => () => Promise.reject(error)),
          codingRuntimeOrchestrator: runningOrchestrator,
        };
        const result = await handleCodingSidecarGatewayChatCompletions(
          routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
          deps,
        );
        expect(result).toMatchObject({ status });
        const line = turnFailedLine(sink.events);
        expect(line?.extra).toMatchObject({ failureCode: "provider-failed", runtimeRetry });
        expectActivityLogProof(
          "coding-sidecar.gateway.turn-failed.emitted-line",
          formatActivityLogProofLine(line ?? {}),
        );
        expect(JSON.stringify(result)).not.toContain(error.message);
      },
    );

    // keiko-lab #54: OpenCode compacts and asks again only when it reads `context_length_exceeded`;
    // a 503 made it repeat the identical request until the run failed.
    const overflowChunk = '"error":{"code":"context_length_exceeded",';

    it("answers a provider's context overflow with the code the runtime compacts on", async () => {
      const sink = captureServerLog("warn");
      const error = new ContextOverflowError("synthetic-overflow-canary");
      const deps: UiHandlerDeps = {
        ...depsValue(configValue(provider(), capability()), () => () => Promise.reject(error)),
        codingRuntimeOrchestrator: runningOrchestrator,
      };
      const result = await handleCodingSidecarGatewayChatCompletions(
        routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
        deps,
      );
      expect(result).toMatchObject({
        status: 400,
        body: { error: { code: "context_length_exceeded" } },
      });
      expect(JSON.stringify(result)).not.toContain(error.message);
      expect(turnFailedLine(sink.events)).toMatchObject({ errorKind: "validation-failed" });
      expect(turnFailedLine(sink.events)?.extra).toMatchObject({
        failureCode: "context-overflow",
        runtimeRetry: "refused",
      });
    });

    it("names a conversation over the profile's message count as too long", async () => {
      const sink = captureServerLog("warn");
      const result = await handleCodingSidecarGatewayChatCompletions(
        routeContext({
          messages: Array.from({ length: profileMaxInputMessages() + 1 }, () => ({
            role: "user",
            content: "synthetic",
          })),
        }),
        {
          ...depsValue(configValue(provider(), capability())),
          codingRuntimeOrchestrator: runningOrchestrator,
        },
      );
      expect(result).toMatchObject({ body: { error: { code: "context_length_exceeded" } } });
      expect(turnFailedLine(sink.events)?.extra).toMatchObject({
        failureCode: "context-overflow",
      });
    });

    it.each([
      ["buffered", false],
      ["streamed", true],
    ] as const)(
      "ends a %s stream's context overflow with the code the runtime compacts on",
      async (_name, natural) => {
        const error = new ContextOverflowError("synthetic-overflow-canary");
        const response = mockResponse({ captureBody: true });
        const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
          await Promise.resolve();
          yield* [];
          throw error;
        };
        const deps = (
          natural
            ? {
                ...runtimeGatewayDeps(
                  () => ({ ok: true, binding: { runId: "run-stream-overflow" } }),
                  undefined,
                  createOpenCodeGatewayReadinessRegistry(),
                  (): (() => AsyncIterable<GatewayStreamChunk>) =>
                    (): AsyncIterable<GatewayStreamChunk> =>
                      stream(),
                ),
                codingRuntimeOrchestrator: runningOrchestrator,
              }
            : {
                ...depsValue(
                  configValue(provider(), capability()),
                  (): (() => Promise<never>) => () => Promise.reject(error),
                ),
                codingRuntimeOrchestrator: runningOrchestrator,
              }
        ) as UiHandlerDeps;
        const request = {
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "synthetic" }],
          tools: modelVisibleTools(),
        };
        const context = natural
          ? authenticatedContext(request)
          : routeContext({ stream: true, messages: request.messages });
        const result = await handleCodingSidecarGatewayChatCompletions(
          { ...context, res: response.res },
          deps,
        );
        expect(result).toBe(STREAMING);
        expect(response.body()).toContain(overflowChunk);
        expect(response.body()).not.toContain('"finish_reason":"error"');
        expect(response.body()).not.toContain(error.message);
      },
    );

    it("ends a buffered stream with the rejection chunk instead of finish_reason error", async () => {
      const sink = captureServerLog("warn");
      const response = mockResponse({ captureBody: true });
      const deps: UiHandlerDeps = {
        ...depsValue(configValue(provider(), capability()), () => () => Promise.reject(rejection)),
        codingRuntimeOrchestrator: runningOrchestrator,
      };
      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...routeContext({ stream: true, messages: [{ role: "user", content: "synthetic" }] }),
          res: response.res,
        },
        deps,
      );
      expect(result).toBe(STREAMING);
      expect(response.body()).toContain(rejectionChunk);
      expect(response.body()).not.toContain('"finish_reason":"error"');
      expect(response.body()).not.toContain(rejection.message);
      expect(turnFailedLine(sink.events)?.extra).toMatchObject({ runtimeRetry: "refused" });
    });

    it("ends a streamed turn with the rejection chunk instead of finish_reason error", async () => {
      const sink = captureServerLog("warn");
      const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield* [];
        throw rejection;
      };
      const context = authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "synthetic" }],
        tools: modelVisibleTools(),
      });
      const response = mockResponse({ captureBody: true });
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-stream-rejected" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
            stream(),
        ),
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;
      const result = await handleCodingSidecarGatewayChatCompletions(
        { ...context, res: response.res },
        deps,
      );
      expect(result).toBe(STREAMING);
      expect(response.body()).toContain(rejectionChunk);
      expect(response.body()).not.toContain('"finish_reason":"error"');
      expect(turnFailedLine(sink.events)?.extra).toMatchObject({ runtimeRetry: "refused" });
    });

    // PR #3625 review: a turn the gateway refused itself carries no error, and its line said
    // `allowed` although the runtime received a 403 that ends the turn.
    const promptBudgetDenied = {
      authenticate: (capabilityValue: string, audience: "model-gateway" | "tool-facade") =>
        capabilityValue === "gateway-capability-material-0000000001" && audience === "model-gateway"
          ? { ok: true, binding: { runId: "run-gateway-test" } }
          : { ok: false },
      admitModelCall: () => ({ ok: false }),
    } as unknown as UiHandlerDeps["runtimeCapabilityAuthenticator"];
    it.each([
      [
        "a tool contract the run was not given",
        (): UiHandlerDeps =>
          runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-gateway-test" } })),
        (): RouteContext =>
          authenticatedContext({
            model: "coding",
            messages: [{ role: "user", content: "synthetic" }],
            tools: modelVisibleTools().slice(0, 2),
          }),
        403,
        "refused",
      ],
      [
        "an exhausted runtime prompt budget",
        (): UiHandlerDeps => ({
          ...depsValue(configValue(provider(), capability())),
          runtimeCapabilityAuthenticator: promptBudgetDenied,
        }),
        (): RouteContext => routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
        403,
        "refused",
      ],
      [
        "an exhausted spend budget",
        (): UiHandlerDeps =>
          depsValue(
            configValue(provider(), capability()),
            () => () => Promise.reject(new ConfigInvalidError("spend-budget-exceeded")),
          ),
        (): RouteContext => routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
        403,
        "refused",
      ],
      [
        "an unavailable gateway profile",
        (): UiHandlerDeps =>
          depsValue(configValue(provider(), capability()), undefined, {
            KEIKO_CODING_SIDECAR_DISABLED: "1",
          }),
        (): RouteContext => routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
        503,
        "allowed",
      ],
    ] as const)(
      "logs %s as the retry disposition its answer gives the runtime",
      async (_label, deps, context, status, runtimeRetry) => {
        const sink = captureServerLog("warn");
        const result = await handleCodingSidecarGatewayChatCompletions(context(), {
          ...deps(),
          codingRuntimeOrchestrator: runningOrchestrator,
        });
        expect(result).toMatchObject({ status });
        expect(turnFailedLine(sink.events)?.extra).toMatchObject({
          failureCode: "turn-rejected",
          runtimeRetry,
        });
      },
    );

    // A gateway that never recovers: the runtime retried each outage window without end. The first
    // unavailable window stays retryable; the second, consecutive one is final and answered with
    // the closed unavailable message, recorded with its window count on the turn-failed line.
    describe("consecutive provider-unavailable windows of one run", () => {
      async function failTurn(
        error: Error,
        sink: ReturnType<typeof captureServerLog>,
      ): Promise<{ readonly result: unknown; readonly line: ServerLogEvent | undefined }> {
        sink.events.length = 0;
        const deps: UiHandlerDeps = {
          ...depsValue(configValue(provider(), capability()), () => () => Promise.reject(error)),
          codingRuntimeOrchestrator: runningOrchestrator,
        };
        const result = await handleCodingSidecarGatewayChatCompletions(
          routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
          deps,
        );
        return { result, line: turnFailedLine(sink.events) };
      }

      // Owner decision 2026-11-24: a provider outage never ends a run by a window count; the run
      // keeps waiting for as long as its own duration envelope allows.
      it("keeps the runtime retry allowed through consecutive windows within the run envelope", async () => {
        const sink = captureServerLog("warn");
        const unavailable = new ProviderError("synthetic unavailable", 503);
        for (const count of [1, 2, 3, 4]) {
          const turn = await failTurn(unavailable, sink);
          expect(turn.result).toMatchObject({ status: 503 });
          expect(turn.line?.extra).toMatchObject({
            runtimeRetry: "allowed",
            providerUnavailable: true,
            unavailableWindowCount: count,
          });
        }
      });

      it("refuses the runtime retry once the outage outlasts the longest run duration", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          const sink = captureServerLog("warn");
          const unavailable = new ProviderError("synthetic unavailable", 503);
          const first = await failTurn(unavailable, sink);
          expect(first.line?.extra).toMatchObject({ runtimeRetry: "allowed" });
          vi.setSystemTime(Date.now() + runtimeMaxDurationMs(MAX_RUNTIME_MAX_DURATION_MINUTES) + 1);
          const last = await failTurn(unavailable, sink);
          expect(last.result).toMatchObject({ status: 400 });
          expect(JSON.stringify(last.result)).toContain("stayed unavailable");
          expect(last.line?.extra).toMatchObject({
            runtimeRetry: "refused",
            providerUnavailable: true,
            unavailableWindowCount: 2,
          });
          expectActivityLogProof(
            "coding-sidecar.gateway.turn-failed.emitted-line",
            formatActivityLogProofLine(last.line ?? {}),
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it("restarts the count after a failure that is not an unavailable window", async () => {
        const sink = captureServerLog("warn");
        await failTurn(new ProviderError("synthetic unavailable", 503), sink);
        await failTurn(new ProviderError("synthetic bad request", 400), sink);
        const next = await failTurn(new ProviderError("synthetic unavailable", 503), sink);
        expect(next.line?.extra).toMatchObject({
          runtimeRetry: "allowed",
          unavailableWindowCount: 1,
        });
      });
    });

    // F10 (#3873 review, PR #3876): `provider-failed` names a provider that rejected the turn and one
    // that stayed unavailable alike. The turn's line and the run's last-failure record carry the
    // gateway's own fact that the provider could not serve the call, which the run's settlement reads
    // to name the outage. Only a retryable provider status, a rate limit and an open breaker are one.
    it.each([
      [new ProviderError("synthetic unavailable", 503), true],
      [new ProviderError("synthetic gateway timeout", 504), true],
      [new ProviderError("synthetic request timeout", 408), true],
      [new ProviderError("synthetic throttled", 429), true],
      [new RateLimitError("synthetic rate limit"), true],
      [new CircuitOpenError("synthetic circuit open"), true],
      [new ProviderError("synthetic bad request", 400), false],
      [new ProviderError("synthetic conflict", 409), false],
      [new AuthenticationError("synthetic credential refused"), false],
    ] as const)(
      "marks a provider-failed turn that ended on %s as an unavailable provider: %s",
      async (error, unavailable) => {
        const sink = captureServerLog("warn");
        const eventHub = new CodingRuntimeEventHub();
        const deps: UiHandlerDeps = {
          ...depsValue(configValue(provider(), capability()), () => () => Promise.reject(error)),
          codingRuntimeEventHub: eventHub,
          codingRuntimeOrchestrator: runningOrchestrator,
        };

        await handleCodingSidecarGatewayChatCompletions(
          routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
          deps,
        );

        const line = turnFailedLine(sink.events);
        expect(line?.extra).toMatchObject({ failureCode: "provider-failed" });
        expect(line?.extra?.providerUnavailable).toBe(unavailable ? true : undefined);
        expect(eventHub.lastModelCallProviderUnavailable("run-gateway-test")).toBe(unavailable);
        expectActivityLogProof(
          "coding-sidecar.gateway.turn-failed.emitted-line",
          formatActivityLogProofLine(line ?? {}),
        );
        // The fact never reaches the public frame the browser receives.
        const replay = eventHub.replay("run-gateway-test");
        expect(JSON.stringify(replay)).not.toContain("providerUnavailable");
      },
    );

    it.each([
      [new TimeoutError("synthetic timeout")],
      [new TransportError("synthetic reset")],
      [new ProviderError("synthetic empty stream", 200)],
    ] as const)(
      "marks nothing on a turn that ended on %s: its own code already says the call stopped answering",
      async (error) => {
        const sink = captureServerLog("warn");
        const eventHub = new CodingRuntimeEventHub();
        const deps: UiHandlerDeps = {
          ...depsValue(configValue(provider(), capability()), () => () => Promise.reject(error)),
          codingRuntimeEventHub: eventHub,
          codingRuntimeOrchestrator: runningOrchestrator,
        };

        await handleCodingSidecarGatewayChatCompletions(
          routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
          deps,
        );

        const line = turnFailedLine(sink.events);
        expect(line?.extra).toMatchObject({ failureCode: "stream-incomplete" });
        expect(line?.extra).not.toHaveProperty("providerUnavailable");
        expect(eventHub.lastModelCallProviderUnavailable("run-gateway-test")).toBe(false);
      },
    );

    // The streamed path filed every gateway error it had no rule for as `stream-incomplete`, the
    // cause a failed run settles `provider-unavailable` ("nothing was rejected, check that the
    // gateway is running"). A configuration or egress refusal is no stream that stopped answering: it
    // is `provider-failed`, as on the buffered path, and no retry can change it.
    it.each([
      [new ConfigInvalidError("synthetic invalid configuration")],
      [new UnknownModelError("synthetic unknown model")],
      [new GatewayEgressError(ERROR_CODES.PROXY_BLOCKED_BY_POLICY, "synthetic egress block")],
    ] as const)(
      "reports a streamed %s as a provider failure the runtime must not retry",
      async (error) => {
        const sink = captureServerLog("warn");
        const stream = (): AsyncIterable<GatewayStreamChunk> => ({
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
        });
        const response = mockResponse({ captureBody: true });
        const context = authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "synthetic" }],
          tools: modelVisibleTools(),
        });
        const deps = {
          ...runtimeGatewayDeps(
            () => ({ ok: true, binding: { runId: "run-stream-config" } }),
            undefined,
            createOpenCodeGatewayReadinessRegistry(),
            (): (() => AsyncIterable<GatewayStreamChunk>) => stream,
          ),
          codingRuntimeOrchestrator: runningOrchestrator,
        } as UiHandlerDeps;

        const result = await handleCodingSidecarGatewayChatCompletions(
          { ...context, res: response.res },
          deps,
        );

        expect(result).toBe(STREAMING);
        const line = turnFailedLine(sink.events);
        expect(line?.extra).toMatchObject({
          failureCode: "provider-failed",
          runtimeRetry: "refused",
        });
        expect(line?.extra).not.toHaveProperty("providerUnavailable");
        expect(response.body()).toContain(rejectionChunk);
        expect(response.body()).not.toContain(error.message);
      },
    );

    it("keeps a fault that is no gateway error, inside the stream, a stream that stopped answering", async () => {
      const sink = captureServerLog("warn");
      const stream = (): AsyncIterable<GatewayStreamChunk> => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new Error("synthetic decoder fault")),
        }),
      });
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-stream-fault" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => stream,
        ),
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;

      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "synthetic" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );

      expect(turnFailedLine(sink.events)?.extra).toMatchObject({
        failureCode: "stream-incomplete",
        runtimeRetry: "allowed",
      });
    });

    // A spend rejection no retry can change ended a streamed turn with `finish_reason: "error"`,
    // which the runtime retries without end, like the lab's rejected turn.
    it("ends a streamed turn the spend budget refused with the rejection chunk", async () => {
      const sink = captureServerLog("warn");
      const stream = (): AsyncIterable<GatewayStreamChunk> => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new ConfigInvalidError("spend-budget-exceeded")),
        }),
      });
      const response = mockResponse({ captureBody: true });
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-stream-spend" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => stream,
        ),
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;
      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            stream: true,
            messages: [{ role: "user", content: "synthetic" }],
            tools: modelVisibleTools(),
          }),
          res: response.res,
        },
        deps,
      );
      expect(result).toBe(STREAMING);
      expect(response.body()).toContain(rejectionChunk);
      expect(response.body()).not.toContain('"finish_reason":"error"');
      expect(turnFailedLine(sink.events)?.extra).toMatchObject({
        failureCode: "turn-rejected",
        runtimeRetry: "refused",
      });
    });
  });

  // PR #3617 review: a model-answer failure skips its error-level diagnostic only because the warn
  // line names it. A run that is no longer running or paused gets no such line, so the diagnostic
  // keeps the failure's class and frames, on the buffered and on the streamed path.
  it.each(["buffered", "streamed"] as const)(
    "keeps the diagnostic of a %s empty answer when the run records no turn failure",
    async (path) => {
      const sink = captureServerLog("warn");
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const error = new ProviderEmptyAnswerError("coding");
      const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield* [];
        throw error;
      };
      const base =
        path === "buffered"
          ? depsValue(
              configValue(provider(), capability()),
              () => (): Promise<NormalizedResponse> => Promise.reject(error),
            )
          : runtimeGatewayDeps(
              () => ({ ok: true, binding: { runId: "run-gateway-test" } }),
              undefined,
              createOpenCodeGatewayReadinessRegistry(),
              (): (() => AsyncIterable<GatewayStreamChunk>) =>
                (): AsyncIterable<GatewayStreamChunk> =>
                  stream(),
            );
      const deps = {
        ...base,
        diagnostics,
        codingRuntimeOrchestrator: {
          getSnapshot: () => ({ state: "failed", revision: 4 }),
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      } as UiHandlerDeps;
      await handleCodingSidecarGatewayChatCompletions(
        path === "buffered"
          ? routeContext({ messages: [{ role: "user", content: "synthetic" }] })
          : authenticatedContext({
              model: "coding",
              stream: true,
              messages: [{ role: "user", content: "synthetic" }],
              tools: modelVisibleTools(),
            }),
        deps,
      );
      expect(
        sink.events.filter((event) => event.op === "coding-sidecar.gateway.turn-failed"),
      ).toEqual([]);
      expect(diagnostics.record).toHaveBeenCalledOnce();
      expect(diagnostics.record.mock.calls[0]?.[0]).toMatchObject({
        errorClass: "ProviderEmptyAnswerError",
      });
    },
  );

  // The lab run behind a LiteLLM hosted_vllm route opened a support incident on the first streamed
  // empty answer: the stream path wrote the same error-level diagnostic.
  it.each([
    [new ProviderEmptyAnswerError("coding"), 0],
    [new ProviderOutputExhaustedError("coding"), 0],
    [new MalformedToolCallError("tool call has non-JSON arguments"), 0],
    [new ProviderError("synthetic unavailable", 503), 1],
  ] as const)("records a streamed %s with %i error-level diagnostics", async (error, count) => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield* [];
      throw error;
    };
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-stream-model-answer" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      diagnostics,
      // The lab run's turn: the run is running, so the warn-level turn-failed line names the cause.
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;
    const response = mockResponse({ captureBody: true });
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "model answer" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
      correlationId: "sidecar-corr-model-answer",
    };
    expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
    expect(diagnostics.record).toHaveBeenCalledTimes(count);
  });
});

// #3593: no failure between the user's message and the reply may leave the transcript blank. Each
// class the issue names publishes exactly one closed-code run event and writes exactly one
// run-correlated turn-failed line without provider text, in every autonomy mode and on both
// gateway classes the customer runs: an Azure OpenAI deployment and a LiteLLM OpenAI-compatible
// route.
describe("coding sidecar gateway no-silent-turn matrix (#3593)", () => {
  afterEach(resetServerLogger);

  const RUN_ID = "run-gateway-test";
  type GatewayClass = (contextWindow?: number) => GatewayConfig;
  interface TurnFault {
    readonly deps: (gateway: GatewayClass) => UiHandlerDeps;
    readonly context: () => RouteContext;
  }

  const GATEWAY_CLASSES: readonly (readonly [string, GatewayClass])[] = [
    [
      "an Azure OpenAI deployment",
      (contextWindow = 128_000): GatewayConfig =>
        configValue(
          provider({ endpointStyle: "azure-openai-deployment", apiKeyHeaderName: "api-key" }),
          capability({ contextWindow }),
        ),
    ],
    [
      "a LiteLLM OpenAI-compatible route",
      (contextWindow = 128_000): GatewayConfig =>
        configValue(
          provider({
            modelId: "litellm-coding-model",
            baseUrl: "https://litellm.example/v1",
            apiKey: "litellm-secret",
            apiKeyHeaderName: "x-litellm-key",
            endpointStyle: "openai-compatible",
          }),
          capability({ id: "litellm-coding-model", contextWindow }),
        ),
    ],
  ];
  const MODES = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;

  function bufferedFault(error: Error): TurnFault {
    return {
      deps: (gateway) => depsValue(gateway(), () => () => Promise.reject(error)),
      context: () => routeContext({ messages: [{ role: "user", content: "synthetic turn" }] }),
    };
  }

  function streamedFault(stream: () => AsyncGenerator<GatewayStreamChunk>): TurnFault {
    return {
      deps: (gateway) => ({
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: RUN_ID } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) => stream,
        ),
        config: gateway(),
      }),
      context: () =>
        authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "synthetic turn" }],
          tools: modelVisibleTools(),
        }),
    };
  }

  function refusedRequest(content: string, contextWindow?: number): TurnFault {
    return {
      deps: (gateway) =>
        depsValue(
          gateway(contextWindow),
          () => () => Promise.reject(new Error("synthetic dispatch after a refusal")),
        ),
      context: () => routeContext({ messages: [{ role: "user", content }] }),
    };
  }

  async function* midStreamErrorFrame(): AsyncGenerator<GatewayStreamChunk> {
    await Promise.resolve();
    yield { type: "delta", token: "partial" };
    throw Object.assign(new Error("synthetic upstream reset"), { code: "GATEWAY_TRANSPORT" });
  }

  async function* emptyStream(): AsyncGenerator<GatewayStreamChunk> {
    await Promise.resolve();
    yield* [];
  }

  async function* chunkTimeout(): AsyncGenerator<GatewayStreamChunk> {
    await Promise.resolve();
    yield { type: "delta", token: "partial" };
    throw new TimeoutError("synthetic chunk timeout");
  }

  // The last column is what the answer the runtime receives lets it do. PR #3625 review: a request
  // the gateway refused itself answers 413 or 400, which ends the turn, yet its line said `allowed`.
  const FAILURE_CLASSES: readonly (readonly [
    string,
    CodingWorkbenchTurnFailureCode,
    () => TurnFault,
    "allowed" | "refused",
  ])[] = [
    [
      "a gateway 4xx",
      "provider-failed",
      (): TurnFault => bufferedFault(new ProviderError("synthetic bad request", 400)),
      "refused",
    ],
    [
      "a gateway 5xx",
      "provider-failed",
      (): TurnFault => bufferedFault(new ProviderError("synthetic unavailable", 503)),
      "allowed",
    ],
    [
      "a mid-stream error frame",
      "stream-incomplete",
      (): TurnFault => streamedFault(midStreamErrorFrame),
      "allowed",
    ],
    [
      "an empty stream without a finish",
      "stream-incomplete",
      (): TurnFault => streamedFault(emptyStream),
      "allowed",
    ],
    [
      "a chunk timeout",
      "stream-incomplete",
      (): TurnFault => streamedFault(chunkTimeout),
      "allowed",
    ],
    [
      "a request over the transport cap",
      "context-overflow",
      (): TurnFault => refusedRequest("private-overflow".repeat(100_000)),
      "refused",
    ],
    [
      "a prompt over the model's window",
      "context-overflow",
      (): TurnFault => refusedRequest("private-window".repeat(40), 16),
      "refused",
    ],
  ];

  describe.each(GATEWAY_CLASSES)("on %s", (_gatewayClass, gateway) => {
    describe.each(MODES)("in %s", (mode) => {
      it.each(FAILURE_CLASSES)(
        "reports %s as one %s run event and one log line",
        async (_label, code, fault, runtimeRetry) => {
          const sink = captureServerLog("warn");
          const eventHub = new CodingRuntimeEventHub();
          const turn = fault();
          const deps = {
            ...turn.deps(gateway),
            diagnostics: { record: vi.fn<(record: ServerDiagnosticRecord) => void>() },
            codingRuntimeEventHub: eventHub,
            codingRuntimeOrchestrator: {
              getSnapshot: () => ({
                state: "running",
                revision: 5,
                requestedMode: mode,
                effectiveMode: mode,
              }),
            } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
          } as UiHandlerDeps;

          await handleCodingSidecarGatewayChatCompletions(turn.context(), deps);

          const replay = eventHub.replay(RUN_ID);
          expect(replay.ok && replay.events).toEqual([
            expect.objectContaining({
              kind: "runtime-event",
              eventKind: "failure-redacted",
              failureCode: code,
            }),
          ]);
          const failed = sink.events.filter(
            (event) => event.op === "coding-sidecar.gateway.turn-failed",
          );
          expect(failed).toHaveLength(1);
          expect(failed[0]).toMatchObject({
            extra: { runId: RUN_ID, revision: 5, failureCode: code, published: true, runtimeRetry },
          });
          expect([failed[0]?.correlationId, failed[0]?.parentCorrelationId]).toContain(RUN_ID);
          expect(JSON.stringify({ replay, events: sink.events })).not.toMatch(
            /synthetic|private-overflow|private-window|litellm-secret|provider-secret/u,
          );
        },
      );
    });
  });
});

// #3390 closeout: every 400/403 rejection the gateway route hands back must leave a body-free
// activity-log line carrying the REASON (AGENTS.md §8) — before this the only evidence was the
// generic `http`/`request` line's opaque status. These pin the two rejection classes the task
// names explicitly; `classifyBadRequestReason`/`refuseGatewayToolContract` cover the rest.
describe("coding sidecar gateway rejection activity log", () => {
  afterEach(() => {
    resetServerLogger();
  });

  it("classifies an unknown rejection separately without changing its wire response", () => {
    const result: RouteResult = {
      status: 400,
      body: { error: { code: "FUTURE_REJECTION", message: "Future fixed rejection text." } },
    };
    const wire = structuredClone(result);

    expect(_classifyBadRequestReasonForTests(result)).toBe("unclassified-rejection");
    expect(result).toEqual(wire);
  });

  it("keeps invalid JSON on the explicit body-not-json evidence path without changing its wire response", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(configValue(provider(), capability()));

    const result = await handleCodingSidecarGatewayChatCompletions(routeContext("{"), deps);

    expect(result).toEqual({
      status: 400,
      body: { error: { code: "BAD_REQUEST", message: "Request body is not valid JSON." } },
    });
    expect(sink.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.gateway.rejected",
        status: 400,
        errorKind: "invalid-request",
        extra: {
          reason: "body-not-json",
          runId: "run-gateway-test",
          completeness: "complete",
          loss: "none",
        },
      }),
    ]);
    expect(
      activityLogEventRegistration(
        sink.events[0] as unknown as Readonly<Record<PropertyKey, unknown>>,
      ),
    ).toBeDefined();
  });

  it("logs a body-free rejection line when estimated prompt tokens exceed the profile budget", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(configValue(provider(), capability({ contextWindow: 16 })));

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "x".repeat(400) }] }),
      deps,
    );

    expect(result).toMatchObject({ status: 400 });
    const estimatedPromptTokens = sink.events[0]?.extra?.estimatedPromptTokens;
    expect(typeof estimatedPromptTokens).toBe("number");
    // The bound the prompt was admitted against sits below the raw window (#3591 review).
    const admissible = sink.events[0]?.extra?.admissiblePromptTokens;
    expect(typeof admissible).toBe("number");
    expect(admissible).toBeLessThan(16);
    expect(sink.events).toEqual([
      {
        level: "warn",
        category: "gateway",
        op: "coding-sidecar.gateway.rejected",
        correlationId: "unknown-correlation-id",
        parentCorrelationId: "run-gateway-test",
        durationMs: undefined,
        status: 400,
        errorKind: "invalid-request",
        extra: {
          reason: "prompt-tokens-exceeded",
          runId: "run-gateway-test",
          estimatedPromptTokens,
          promptEstimateSource: "local",
          localPromptTokens: estimatedPromptTokens,
          maxPromptTokens: 16,
          admissiblePromptTokens: admissible,
          inputMessageCount: 1,
          maxInputMessages: profileMaxInputMessages(),
          completeness: "complete",
          loss: "none",
        },
      },
    ]);
    expect(JSON.stringify(sink.events)).not.toContain("x".repeat(100));
  });

  it("logs body-free observed bounds when the input message count exceeds the profile", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(configValue(provider(), capability()));

    const maxInputMessages = profileMaxInputMessages();
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: Array.from({ length: maxInputMessages + 1 }, () => ({
          role: "user",
          content: "private",
        })),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 400 });
    const estimatedPromptTokens = sink.events[0]?.extra?.estimatedPromptTokens;
    expect(typeof estimatedPromptTokens).toBe("number");
    expect(sink.events).toEqual([
      expect.objectContaining({
        op: "coding-sidecar.gateway.rejected",
        status: 400,
        errorKind: "invalid-request",
        extra: {
          reason: "input-messages-exceeded",
          runId: "run-gateway-test",
          estimatedPromptTokens,
          promptEstimateSource: "local",
          localPromptTokens: estimatedPromptTokens,
          maxPromptTokens: 128_000,
          admissiblePromptTokens: admissiblePromptTokens({
            maxPromptTokens: 128_000,
            maxOutputTokens: 4_096,
          }),
          inputMessageCount: maxInputMessages + 1,
          maxInputMessages,
          completeness: "complete",
          loss: "none",
        },
      }),
    ]);
    expect(JSON.stringify(sink.events)).not.toContain("private");
  });

  it("logs a body-free count-and-digest proof for a tool-contract-drift rejection", async () => {
    const sink = captureServerLog("warn");
    const deps = runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-1" } }));

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "private runtime content" }],
        tools: modelVisibleTools().slice(0, 2),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 403 });
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({
      level: "warn",
      category: "gateway",
      op: "coding-sidecar.gateway.rejected",
      correlationId: "unknown-correlation-id",
      status: 403,
      extra: {
        reason: "tool-contract-drift",
        runId: "run-1",
        expectedToolCount: 20,
        receivedToolCount: 2,
        unexpectedToolCount: 0,
        missingToolCount: 18,
        completeness: "complete",
        loss: "none",
      },
    });
    expect(sink.events[0]?.errorKind).toBe("authority-denied");
    expect(sink.events[0]?.extra?.toolMismatchSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      activityLogEventRegistration(
        sink.events[0] as unknown as Readonly<Record<PropertyKey, unknown>>,
      ),
    ).toBeDefined();
    expect(JSON.stringify(sink.events)).not.toContain("private runtime content");
  });

  it("never preserves a caller-selected unexpected tool name in rejection evidence", async () => {
    const sink = captureServerLog("warn");
    const hostileToolName = "private_customer_token_123";
    const deps = runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-hostile" } }));

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "private runtime content" }],
        tools: modelVisibleTools([{ name: hostileToolName, parameters: { type: "object" } }]),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 403 });
    expect(sink.events[0]?.extra).toMatchObject({
      unexpectedToolCount: 1,
      missingToolCount: 20,
      completeness: "complete",
      loss: "none",
    });
    expect(sink.events[0]?.extra?.toolMismatchSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(sink.events)).not.toContain(hostileToolName);
    expect(JSON.stringify(sink.events)).not.toContain("private runtime content");
  });

  // #3390 root cause: the server sends the first turn as TWO text parts (opencodeHttpClient.ts
  // `promptParts`: the task text plus the issue context as a synthetic part), so OpenCode's
  // AI-SDK provider forwards the outgoing user message as an OpenAI content-part ARRAY instead of
  // a bare string. `parseMessageBase` accepted only `typeof content === "string"`, dropping the
  // entry, so `parseMessages` returned `undefined` and the request was refused 400 under the
  // misleading `body-empty-messages` reason -- every real ISSUE-BOUND run died on its first model
  // call while a bare-string run (no issue context) never hit this path. These four tests pin the
  // fix: the two-text-part shape is accepted and joined, a non-text part is rejected under its own
  // reason, an unparsable entry is distinguished from an empty array, and the two previously
  // unlogged 403 refusals now leave the same body-free rejection line as every other one.
  it("keeps a plain string message content unchanged (regression: the multipart fix must not alter the pre-existing single-part path)", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        model: "azure-coding-model",
        messages: [{ role: "user", content: "bounded task" }],
      }),
      deps,
    );

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.messages).toEqual([{ role: "user", content: "bounded task" }]);
  });

  it("accepts a user message whose content is the OpenAI content-part ARRAY OpenCode's AI-SDK provider sends for a multi-part prompt, joining the parts into one string", async () => {
    const seenRequests: GatewayRequest[] = [];
    const deps = depsValue(
      configValue(provider(), capability()),
      (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          seenRequests.push(request);
          return Promise.resolve(assistantResponse(modelId));
        };
      },
    );

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        model: "azure-coding-model",
        messages: [
          {
            role: "user",
            // Real producer shape, pinned in opencodeHttpClient.test.ts's
            // "pins the two-part prompt shape sent for a prompt with initial context".
            content: [
              { type: "text", text: "bounded task" },
              { type: "text", text: "issue context", synthetic: true },
            ],
          },
        ],
      }),
      deps,
    );

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.messages).toEqual([
      { role: "user", content: "bounded task\n\nissue context" },
    ]);
  });

  it("logs a body-free rejection line and returns BAD_REQUEST content-part-unsupported for a non-text content part", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(configValue(provider(), capability()));

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "bounded task" },
              { type: "image_url", image_url: { url: "https://example.invalid/x.png" } },
            ],
          },
        ],
      }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Request body message content included an unsupported content part.",
        },
      },
    });
    expect(sink.events).toEqual([
      {
        level: "warn",
        category: "gateway",
        op: "coding-sidecar.gateway.rejected",
        correlationId: "unknown-correlation-id",
        parentCorrelationId: "run-gateway-test",
        durationMs: undefined,
        status: 400,
        errorKind: "invalid-request",
        extra: {
          reason: "content-part-unsupported",
          runId: "run-gateway-test",
          completeness: "complete",
          loss: "none",
        },
      },
    ]);
  });

  it("logs a body-free rejection line and returns BAD_REQUEST message-shape-invalid for an unparsable message entry, distinct from an empty messages array", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(configValue(provider(), capability()));

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user" }] }),
      deps,
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "Request body messages must be well-formed chat messages (entries: 1).",
        },
      },
    });
    expect(sink.events).toEqual([
      {
        level: "warn",
        category: "gateway",
        op: "coding-sidecar.gateway.rejected",
        correlationId: "unknown-correlation-id",
        parentCorrelationId: "run-gateway-test",
        durationMs: undefined,
        status: 400,
        errorKind: "invalid-request",
        extra: {
          reason: "message-shape-invalid",
          runId: "run-gateway-test",
          completeness: "complete",
          loss: "none",
        },
      },
    ]);
  });

  it("logs a body-free rejection line for a browser-origin request refused before authentication runs", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(configValue(provider(), capability()));

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext(
        { messages: [{ role: "user", content: "continue" }] },
        "https://example.invalid",
      ),
      deps,
    );

    expect(result).toEqual({
      status: 403,
      body: { error: { code: "FORBIDDEN", message: "Coding sidecar gateway request is denied." } },
    });
    expect(sink.events).toEqual([
      {
        level: "warn",
        category: "gateway",
        op: "coding-sidecar.gateway.rejected",
        correlationId: "unknown-correlation-id",
        durationMs: undefined,
        status: 403,
        errorKind: "authority-denied",
        extra: { reason: "origin-not-allowed", completeness: "complete", loss: "none" },
      },
    ]);
  });

  it("logs a body-free rejection line when the runtime prompt-budget reservation is denied", async () => {
    const sink = captureServerLog("warn");
    const deps: UiHandlerDeps = {
      ...depsValue(configValue(provider(), capability())),
      runtimeCapabilityAuthenticator: {
        authenticate: (capability: string, audience: "model-gateway" | "tool-facade") =>
          capability === "gateway-capability-material-0000000001" && audience === "model-gateway"
            ? { ok: true, binding: { runId: "run-gateway-test" } }
            : { ok: false },
        admitModelCall: () => ({ ok: false }),
      },
    };

    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "continue" }] }),
      deps,
    );

    expect(result).toEqual({
      status: 403,
      body: { error: { code: "FORBIDDEN", message: "Coding sidecar gateway request is denied." } },
    });
    expect(sink.events).toEqual([
      {
        level: "warn",
        category: "gateway",
        op: "coding-sidecar.gateway.rejected",
        correlationId: "unknown-correlation-id",
        parentCorrelationId: "run-gateway-test",
        durationMs: undefined,
        status: 403,
        errorKind: "authority-denied",
        extra: {
          reason: "runtime-model-call-denied",
          runId: "run-gateway-test",
          completeness: "complete",
          loss: "none",
        },
      },
    ]);
  });
});

// #3390 closeout: a profile can be "available" per config and probe yet still be unusable because
// its derived `maxPromptTokens` cannot survive one real request. The readiness projection must
// demote it to a closed, named reason instead of reporting "ready".
describe("coding sidecar gateway readiness — insufficient context window", () => {
  afterEach(() => {
    resetServerLogger();
  });

  function profileContext(): RouteContext {
    return {
      req: mockRequest({ method: "GET", url: "/api/coding-sidecar/gateway/profile" }),
      res: mockResponse().res,
      params: {},
      url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile"),
      correlationId: undefined,
    } satisfies RouteContext;
  }

  // A model whose check never concluded is not one that cannot call tools.
  it.each([false, true])(
    "asks for the tool check of a model never concluded, without probing, tool flag: %s",
    async (declared) => {
      const sink = captureServerLog("warn");
      const chat = vi.fn();
      const { toolCallingVerification: _verification, ...unverified } = capability();
      const result = await handleCodingSidecarGatewayProfile(
        { ...profileContext(), correlationId: "passive-profile-0001" },
        depsValue(configValue(provider(), { ...unverified, toolCalling: declared }), chat),
      );
      const reason = "tool-calling-unverified";
      expect(result.body).toMatchObject({ status: "unavailable", reason });
      expect(chat).not.toHaveBeenCalled();
      const line = expectActivityLogProof(
        "coding-sidecar.gateway.readiness-insufficient.line",
        formatActivityLogProofLine(sink.events[0] ?? {}),
      );
      expect(line).toMatchObject({
        correlationId: "passive-profile-0001",
        errorKind: "unavailable",
        reason,
        probeMode: "passive",
      });
      expect(JSON.stringify(line)).not.toContain("apiKey");
      expect(sink.events[0]?.level).toBe("warn");
    },
  );

  it("names the binding input ceiling in actual readiness evidence and refuses coding admission", async () => {
    const sink = captureServerLog("warn");
    const config = configValue(
      provider(),
      capability({ contextWindow: 128_000, maxInputTokens: 16_000 }),
    );
    const result = await handleCodingSidecarGatewayProfile(profileContext(), depsValue(config));
    expect(result).toMatchObject({
      status: 200,
      body: {
        status: "unavailable",
        reason: "model-context-window-insufficient",
      },
    });
    expect(() =>
      admitCodingRunModel(config, "azure-coding-model", undefined, freshServingHolder(config)),
    ).toThrow();
    const event = sink.events.find(
      (entry) => entry.op === "coding-sidecar.gateway.readiness-insufficient",
    );
    expect(event?.extra).toMatchObject({
      maxPromptTokens: 128_000,
      inputTokenLimit: 16_000,
      availablePromptTokens: 16_000,
      minimumRequiredPromptTokens: 32_000,
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.readiness-insufficient.line",
      formatActivityLogProofLine(event ?? {}),
    );
  });

  it("demotes an available profile whose setup-placeholder capability cannot survive one request", async () => {
    const sink = captureServerLog("warn");
    // #3390 live incident: a coding-safe model configured with the setup placeholder capability
    // (contextWindow 4096 / maxOutputTokens 0) reported "available" and died on the first gateway
    // call with "estimated prompt tokens exceed profile maxPromptTokens (4096)".
    const deps = depsValue(
      configValue(provider(), capability({ contextWindow: 4_096, maxOutputTokens: 0 })),
    );

    const result = await handleCodingSidecarGatewayProfile(profileContext(), deps);

    expect(result).toEqual({
      status: 200,
      body: { status: "unavailable", reason: "model-context-window-insufficient" },
    });
    expect(sink.events).toEqual([
      {
        level: "warn",
        category: "gateway",
        op: "coding-sidecar.gateway.readiness-insufficient",
        correlationId: "unknown-correlation-id",
        parentCorrelationId: undefined,
        durationMs: undefined,
        status: undefined,
        errorKind: "unavailable",
        extra: {
          reason: "model-context-window-insufficient",
          probeMode: "passive",
          maxPromptTokens: 4_096,
          minimumRequiredPromptTokens: 32_000,
          completeness: "complete",
          loss: "none",
        },
      },
    ]);
    expect(
      activityLogEventRegistration(
        sink.events[0] as unknown as Readonly<Record<PropertyKey, unknown>>,
      ),
    ).toBeDefined();
    const persistedReadiness = expectActivityLogProof(
      "coding-sidecar.gateway.readiness-insufficient.line",
      formatActivityLogProofLine(sink.events[0] ?? {}),
    );
    expect(persistedReadiness).toMatchObject({
      reason: "model-context-window-insufficient",
      maxPromptTokens: 4_096,
      minimumRequiredPromptTokens: 32_000,
    });
  });

  it("keeps reporting available when the derived prompt budget clears the minimum", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(configValue(provider(), capability()));

    const result = await handleCodingSidecarGatewayProfile(
      profileContext(),
      freshProfileDeps(deps),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "available" });
    expect(sink.events).toHaveLength(0);
  });

  it("keeps the repository's real 32k coding profile available", async () => {
    const sink = captureServerLog("warn");
    const deps = depsValue(
      configValue(provider(), capability({ contextWindow: 32_000, maxOutputTokens: 2_048 })),
    );

    const result = await handleCodingSidecarGatewayProfile(
      profileContext(),
      freshProfileDeps(deps),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      status: "available",
      runMetadata: { maxPromptTokens: 32_000 },
    });
    expect(sink.events).toHaveLength(0);
  });
});

// Monetary admission regression pins now live at the shared owning boundary:
// gateway-spend-budget.test.ts and keiko-model-gateway/src/gateway.spend-budget.test.ts.
// Those tests use real Gateway dispatch, including independent sources, retries and restart;
// a codingSidecarGatewayChatFactory replacement would bypass that production boundary.

// ─── #3384 wave-3 W3-3 "needs": runtime prompt-token settlement wiring ──────────
// `settleRuntimePromptTokens` (agentAuthorityRegistry.ts) had zero production callers before this
// change — the gateway reserved the pre-call ESTIMATE before dispatch but never reconciled it
// against the provider's real reported usage, so a run's retained authority-level prompt budget
// permanently over-counted by (estimate - actual) on every single call.
describe("coding-sidecar gateway runtime prompt-token settlement", () => {
  afterEach(resetServerLogger);
  function promptSettlementRequest(): RouteContext {
    return authenticatedContext({
      model: "azure-coding-model",
      messages: [{ role: "user", content: "continue the coding task, please, thank you" }],
      tools: [],
    });
  }

  it(
    "settles the runtime prompt-token reservation with the provider's real reported usage " +
      "across repeated calls, never the pre-call estimate reused as if it were the actual",
    async () => {
      const sink = captureServerLog("info");
      const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
      const reservedEstimates: number[] = [];
      const settlements: { reservedPromptTokens: number; actualPromptTokens: number }[] = [];
      const deps: UiHandlerDeps = {
        ...depsValue(configValue(provider(), capability()), () => chat),
        runtimeCapabilityAuthenticator: {
          authenticate: (authCapability: string, audience: "model-gateway" | "tool-facade") =>
            authCapability === "gateway-capability-material-0000000001" &&
            audience === "model-gateway"
              ? { ok: true, binding: { runId: "run-gateway-test" } }
              : { ok: false },
          admitModelCall: (_authCapability: string, promptTokens: number): unknown => {
            reservedEstimates.push(promptTokens);
            return { ok: true, runId: "run-gateway-test" };
          },
          settlePromptTokens: (
            _authCapability: string,
            reservedPromptTokens: number,
            actualPromptTokens: number,
          ): unknown => {
            settlements.push({ reservedPromptTokens, actualPromptTokens });
            return { ok: true, runId: "run-gateway-test" };
          },
        },
      };

      const first = await handleCodingSidecarGatewayChatCompletions(
        promptSettlementRequest(),
        deps,
      );
      const second = await handleCodingSidecarGatewayChatCompletions(
        promptSettlementRequest(),
        deps,
      );

      expect(first).toMatchObject({ status: 200 });
      expect(second).toMatchObject({ status: 200 });
      expect(chat).toHaveBeenCalledTimes(2);
      expect(reservedEstimates).toHaveLength(2);
      expect(settlements).toHaveLength(2);
      // Guard the fixture itself: the estimate must differ from the provider's real usage or the
      // assertions below could pass even with the old bug (settling the estimate as the actual).
      expect(reservedEstimates[0]).not.toBe(assistantResponse("x").usage.promptTokens);
      for (const [index, settlement] of settlements.entries()) {
        expect(settlement.reservedPromptTokens).toBe(reservedEstimates[index]);
        // assistantResponse's real usage.promptTokens is 12 on every call.
        expect(settlement.actualPromptTokens).toBe(12);
      }
      const totalSettledActual = settlements.reduce((sum, s) => sum + s.actualPromptTokens, 0);
      const totalEstimate = reservedEstimates.reduce((sum, value) => sum + value, 0);
      expect(totalSettledActual).toBe(24);
      expect(totalSettledActual).not.toBe(totalEstimate);
      const usageLines = sink.events.filter(
        (event) => event.op === "coding-sidecar.gateway.usage-settled",
      );
      expect(usageLines).toHaveLength(2);
      for (const line of usageLines) {
        expect(line.extra).toMatchObject({
          promptTokens: 12,
          promptSource: "provider-reported",
          promptSettlementStatus: "settled",
        });
      }
    },
  );

  // #4359: the run's context usage reads the prompt size the provider reported through this
  // gateway, because the pinned native runtime emits no event Keiko reads it from. Only the
  // provider's own count is observed, never the conservative estimate of a failed call.
  it("hands the run's context usage the provider-reported prompt size, and never an estimate", async () => {
    const observed: { capability: string; promptTokens: number; conversation: unknown }[] = [];
    const reportingAuthenticator = {
      authenticate: (): unknown => ({ ok: true, binding: { runId: "run-gateway-test" } }),
      admitModelCall: (): unknown => ({ ok: true, runId: "run-gateway-test" }),
      settlePromptTokens: (): unknown => ({ ok: true, runId: "run-gateway-test" }),
      observeProviderPromptTokens: (
        capability: string,
        promptTokens: number,
        conversation: unknown,
      ): unknown => {
        observed.push({ capability, promptTokens, conversation });
        return undefined;
      },
    };
    const answering = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    await handleCodingSidecarGatewayChatCompletions(promptSettlementRequest(), {
      ...depsValue(configValue(provider(), capability()), () => answering),
      runtimeCapabilityAuthenticator: reportingAuthenticator,
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      capability: "gateway-capability-material-0000000001",
      promptTokens: 12,
      conversation: { toolBearing: false },
    });
    observed.length = 0;
    const failing = vi.fn(() => Promise.reject(new Error("provider unavailable")));
    await handleCodingSidecarGatewayChatCompletions(promptSettlementRequest(), {
      ...depsValue(configValue(provider(), capability()), () => failing),
      runtimeCapabilityAuthenticator: reportingAuthenticator,
    });
    expect(observed).toEqual([]);
  });

  // #4359 end to end on the production path: a provider-reported prompt size settles at this
  // gateway, reaches the registry through the production observer, and the run's Jira catalog
  // budget reads it: a title request is never the run's context, a subagent is a separate
  // conversation, and a compaction that gives the primary a new head frees a blocked describe.
  it("feeds the Jira catalog budget from the gateway settle point, per conversation", async () => {
    const registry = createCodingRuntimeContextUsageRegistry();
    registry.bindGeometry("run-gateway-test", {
      capacityTokens: 200_000,
      reservedOutputTokens: 32_000,
    });
    const accounting = codingJiraCatalogAccounting({
      geometry: { contextWindowTokens: 200_000, maxInputTokens: 160_000, maxOutputTokens: 32_000 },
      usage: () => registry.readLargest("run-gateway-test"),
    });
    const sink = { write: (): void => undefined };
    const authenticator = {
      authenticate: (): unknown => ({ ok: true, binding: { runId: "run-gateway-test" } }),
      admitModelCall: (): unknown => ({ ok: true, runId: "run-gateway-test" }),
      settlePromptTokens: (): unknown => ({ ok: true, runId: "run-gateway-test" }),
      observeProviderPromptTokens: (
        _capability: string,
        tokens: number,
        conversation: CodingRuntimeConversation,
        modelCallId?: number,
      ): unknown => {
        observeGatewayPromptTokens(
          registry,
          "run-gateway-test",
          conversation,
          tokens,
          modelCallId,
          sink,
        );
        return undefined;
      },
    };
    const offered = modelVisibleTools();
    const turn = async (
      tokens: number,
      system: string,
      user: string,
      withTools: boolean,
    ): Promise<void> => {
      const response = assistantResponse("azure-coding-model");
      const answered = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "azure-coding-model",
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          tools: withTools ? offered : [],
        }),
        {
          ...depsValue(configValue(provider(), capability()), () =>
            vi.fn(() =>
              Promise.resolve({ ...response, usage: { ...response.usage, promptTokens: tokens } }),
            ),
          ),
          runtimeCapabilityAuthenticator: authenticator,
        },
      );
      expect(answered).toMatchObject({ status: 200 });
    };
    const fits = (): boolean | undefined => accounting.catalogFits([], {});
    expect(fits()).toBeUndefined();
    expect(accounting.catalogFitBasis()).toBe("no-sample");

    await turn(90_001, "build agent", "fix the build", true);
    expect(fits()).toBe(true);
    expect(accounting.catalogFitBasis()).toBe("provider-sample");
    await turn(150_002, "title agent", "name this chat", false);
    expect(fits()).toBe(true);
    await turn(3_003, "explore agent", "find the config", true);
    expect(fits()).toBe(true);
    await turn(140_004, "build agent", "fix the build", true);
    expect(fits()).toBe(false);
    // The runtime's history reports the compaction; the primary then continues under a new head.
    registry.recordCompaction("run-gateway-test", "compaction-1", "2026-11-14T14:40:00.000Z");
    await turn(12_005, "build agent", "summary of the earlier work", true);
    expect(fits()).toBe(true);
    expect(registry.read("run-gateway-test")).toMatchObject({ usedInputTokens: 12_005 });
  });

  it("settles conservatively (the full reserved estimate) when the provider call fails before usage is observed", async () => {
    const chat = vi.fn(() => Promise.reject(new Error("provider unavailable")));
    const settlements: { reservedPromptTokens: number; actualPromptTokens: number }[] = [];
    const deps: UiHandlerDeps = {
      ...depsValue(configValue(provider(), capability()), () => chat),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-gateway-test" } }),
        admitModelCall: () => ({ ok: true, runId: "run-gateway-test" }),
        settlePromptTokens: (
          _authCapability: string,
          reservedPromptTokens: number,
          actualPromptTokens: number,
        ): unknown => {
          settlements.push({ reservedPromptTokens, actualPromptTokens });
          return { ok: true, runId: "run-gateway-test" };
        },
      },
    };

    await handleCodingSidecarGatewayChatCompletions(promptSettlementRequest(), deps);

    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.actualPromptTokens).toBe(settlements[0]?.reservedPromptTokens);
  });

  it("keeps the full reservation when a successful compatible stream reports no usage", async () => {
    const sink = captureServerLog("info");
    const answer = assistantResponse("azure-coding-model");
    const chat = vi.fn(() =>
      Promise.resolve({
        ...answer,
        usage: { ...answer.usage, promptTokens: 0 },
      }),
    );
    const settlePromptTokens =
      vi.fn<(capability: string, reserved: number, actual: number) => void>();
    const deps: UiHandlerDeps = {
      ...depsValue(configValue(provider(), capability()), () => chat),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-gateway-test" } }),
        admitModelCall: () => ({ ok: true, runId: "run-gateway-test" }),
        settlePromptTokens,
      },
    };

    const result = await handleCodingSidecarGatewayChatCompletions(promptSettlementRequest(), deps);

    expect(result).toMatchObject({ status: 200 });
    expect(settlePromptTokens).toHaveBeenCalledOnce();
    const [, reserved, actual] = settlePromptTokens.mock.calls[0] ?? [];
    expect(actual).toBeGreaterThan(0);
    expect(actual).toBe(reserved);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({
      promptTokens: actual,
      promptSource: "reserved-estimate",
    });
  });

  // #3873 review (PR #3876): the run's effort roll-up paired a settlement with its reservation by
  // size alone, so a released call took the start of an answered call of the same size. The
  // admitted reservation answers an opaque identity and the settlement hands it back verbatim.
  it("hands the identity its admitted reservation answered back with the settlement", async () => {
    const settlePromptTokens =
      vi.fn<(capability: string, reserved: number, actual: number, modelCallId?: number) => void>();
    const deps: UiHandlerDeps = {
      ...depsValue(
        configValue(provider(), capability()),
        () => () => Promise.resolve(assistantResponse("azure-coding-model")),
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-gateway-test" } }),
        admitModelCall: () => ({ ok: true, runId: "run-gateway-test", modelCallId: 41 }),
        settlePromptTokens,
      },
    };

    const result = await handleCodingSidecarGatewayChatCompletions(promptSettlementRequest(), deps);

    expect(result).toMatchObject({ status: 200 });
    expect(settlePromptTokens).toHaveBeenCalledOnce();
    expect(settlePromptTokens.mock.calls[0]?.[3]).toBe(41);
  });

  it("settles a release with the identity of the call it releases", async () => {
    const settlePromptTokens =
      vi.fn<(capability: string, reserved: number, actual: number, modelCallId?: number) => void>();
    const response = mockResponse({ captureBody: true });
    response.res.destroy();
    const context: RouteContext = {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content: "undeliverable" }],
        tools: modelVisibleTools(),
      }),
      res: response.res,
    };

    const chat = vi.fn((): Promise<NormalizedResponse> =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    await handleCodingSidecarGatewayChatCompletions(context, {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-released-identity" } }),
        () => chat,
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-released-identity" } }),
        admitModelCall: () => ({
          ok: true,
          runId: "run-released-identity",
          modelCallId: 7,
        }),
        settlePromptTokens,
      },
    });

    expect(settlePromptTokens).toHaveBeenCalledOnce();
    const [, , actual, modelCallId] = settlePromptTokens.mock.calls[0] ?? [];
    expect(actual).toBe(0);
    expect(modelCallId).toBe(7);
  });

  it.each([
    ["no identity", { ok: true, runId: "run-gateway-test" }],
    ["a non-integer identity", { ok: true, runId: "run-gateway-test", modelCallId: 1.5 }],
    ["a textual identity", { ok: true, runId: "run-gateway-test", modelCallId: "41" }],
  ])("settles without an identity when the reservation answered %s", async (_label, reserved) => {
    const settlePromptTokens =
      vi.fn<(capability: string, reserved: number, actual: number, modelCallId?: number) => void>();
    const deps: UiHandlerDeps = {
      ...depsValue(
        configValue(provider(), capability()),
        () => () => Promise.resolve(assistantResponse("azure-coding-model")),
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-gateway-test" } }),
        admitModelCall: () => reserved,
        settlePromptTokens,
      },
    };

    await handleCodingSidecarGatewayChatCompletions(promptSettlementRequest(), deps);

    expect(settlePromptTokens).toHaveBeenCalledOnce();
    // Exactly the three arguments it always had: a call the registry cannot name is not tracked.
    expect(settlePromptTokens.mock.calls[0]).toHaveLength(3);
  });

  it("records a retained reservation when authority refuses settlement after a pause", async () => {
    const sink = captureServerLog("info");
    const reservedEstimates: number[] = [];
    const deps: UiHandlerDeps = {
      ...depsValue(
        configValue(provider(), capability()),
        () => () => Promise.resolve(assistantResponse("azure-coding-model")),
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-gateway-test" } }),
        admitModelCall: (_capability: string, count: number) => {
          reservedEstimates.push(count);
          return { ok: true, runId: "run-gateway-test" };
        },
        settlePromptTokens: () => ({ ok: false, reason: "authority-resolution-failed" }),
      },
    };
    const result = await handleCodingSidecarGatewayChatCompletions(promptSettlementRequest(), deps);
    expect(result).toMatchObject({ status: 200 });
    expect(reservedEstimates[0]).toBeGreaterThan(12);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({
      promptTokens: reservedEstimates[0],
      promptSource: "reserved-estimate",
      promptSettlementStatus: "retained-after-refusal",
    });
  });
});

// #3591 (1.1.7): the run's output reserve is a reserve against the whole window; the allowance
// actually sent must fit into what the prompt leaves, or a 30k prompt in a 32k window would send
// an 8k allowance and a request larger than the model window.
describe("admittedOutputTokens", () => {
  const bounds = { maxPromptTokens: 32_000, maxOutputTokens: 8_000 };

  it("keeps the full reserve while the prompt leaves room for it", () => {
    expect(admittedOutputTokens(bounds, 7_000)).toBe(8_000);
  });

  it("shrinks the allowance to what remains after the prompt and the safety margin", () => {
    // 32,000 window, 1,000 safety margin at that size: 30,000 prompt leaves 1,000.
    expect(admittedOutputTokens(bounds, 30_000)).toBe(1_000);
  });

  // Review of #3591 (P1): the allowance used to floor at 512 for a prompt just under the window,
  // which sent 512 output tokens PAST the proven window. Admission now stops such a prompt, and
  // the largest admissible prompt still gets exactly the minimum allowance.
  it("grants the largest admissible prompt exactly the minimum allowance", () => {
    // 32,000 window, 1,000 safety margin, 512 minimum: 30,488 is the last admissible prompt.
    expect(admissiblePromptTokens(bounds)).toBe(30_488);
    expect(admittedOutputTokens(bounds, admissiblePromptTokens(bounds))).toBe(
      MINIMUM_ADMITTED_OUTPUT_TOKENS,
    );
    expect(
      admissiblePromptTokens(bounds) +
        admittedOutputTokens(bounds, admissiblePromptTokens(bounds)) +
        1_000,
    ).toBe(bounds.maxPromptTokens);
  });

  it("reserves the whole output budget when it is smaller than the minimum allowance", () => {
    const tiny = { maxPromptTokens: 128_000, maxOutputTokens: 4 };
    // 4,000 safety margin at that size, then the 4-token reserve.
    expect(admissiblePromptTokens(tiny)).toBe(128_000 - 4_000 - 4);
    expect(admittedOutputTokens(tiny, admissiblePromptTokens(tiny))).toBe(4);
  });

  it("never exceeds the run's reserve, even a reserve below the floor", () => {
    expect(admittedOutputTokens({ maxPromptTokens: 128_000, maxOutputTokens: 8_000 }, 10)).toBe(
      8_000,
    );
    expect(admittedOutputTokens({ maxPromptTokens: 128_000, maxOutputTokens: 4 }, 10)).toBe(4);
  });
});

const sseData = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
const sseDelta = (delta: Readonly<Record<string, unknown>>): string =>
  sseData({ choices: [{ index: 0, delta }] });
const sseFinish = (reason: string): string =>
  sseData({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });

interface DrivenProviderStream {
  readonly response: Response;
  readonly push: (line: string) => void;
  readonly end: () => void;
}

// A provider SSE answer the test writes line by line; it stays open until the test ends it.
function drivenProviderStream(): DrivenProviderStream {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(started): void {
      controller = started;
    },
  });
  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    push: (line): void => {
      controller?.enqueue(encoder.encode(line));
    },
    end: (): void => {
      controller?.close();
    },
  };
}

function providerSse(lines: readonly string[]): Response {
  const stream = drivenProviderStream();
  for (const line of lines) stream.push(line);
  stream.end();
  return stream.response;
}

function sseFrames(body: string): readonly unknown[] {
  return body
    .trim()
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && frame !== "data: [DONE]")
    .map((frame) => JSON.parse(frame.slice("data: ".length)) as unknown);
}

function isDeltaRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

function frameDeltas(body: string): readonly Readonly<Record<string, unknown>>[] {
  return sseFrames(body).flatMap((frame) => {
    const choices = (frame as { readonly choices?: readonly { readonly delta?: unknown }[] })
      .choices;
    const delta = choices?.[0]?.delta;
    return isDeltaRecord(delta) ? [delta] : [];
  });
}

function liveTurnContext(response: ReturnType<typeof mockResponse>): RouteContext {
  return {
    ...authenticatedContext({
      model: "coding",
      stream: true,
      messages: [{ role: "user", content: "fix the parser" }],
      tools: modelVisibleTools(),
    }),
    res: response.res,
  };
}

function liveDeps(runId: string, config: Partial<GatewayConfig> = {}): UiHandlerDeps {
  return {
    ...runtimeGatewayDeps(() => ({ ok: true, binding: { runId } })),
    config: { ...configValue(provider(), capability()), ...config },
  };
}

// Lab ledger F2 (#3873): the sidecar profile was hard-coded as non-streaming, so even a provider that
// streams (`chat.response.streamed dataEvents=2571` in the live run) reached OpenCode as one buffered
// frame (`sse.stream.closed frameCount=5`) and a slow model showed only "Working". Owner decision
// 2026-10-06: live by default wherever the model streams; `codingStreaming: "off"` opts out.
describe("coding sidecar gateway live streaming (lab ledger F2)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  it("publishes a complete safe public line before the provider has finished", async () => {
    resetGatewayInstanceCacheForTests();
    const upstream = drivenProviderStream();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(upstream.response)),
    );
    const response = mockResponse({ captureBody: true });

    const pending = handleCodingSidecarGatewayChatCompletions(
      liveTurnContext(response),
      liveDeps("run-live"),
    );
    upstream.push(sseDelta({ role: "assistant", content: "First " }));
    await vi.waitFor(() => {
      expect(response.body()).toContain('"role":"assistant"');
    });
    // The privacy owner must retain an unresolved fragment; F2 still requires live publication
    // of its completed safe unit before finish, rather than terminal-only concatenation.
    expect(response.body()).not.toContain('"content":"First "');
    upstream.push(sseDelta({ content: "public line.\n" }));
    // The first line may be a preface to a tool call written as text, so it is held until the
    // next line begins; it is never held beyond that.
    expect(response.body()).not.toContain("First public line.");
    // The privacy owner hands the next line over once it is complete; the first line is in the
    // body from then on, before the provider has finished.
    upstream.push(sseDelta({ content: "second line.\n" }));
    await vi.waitFor(() => {
      expect(response.body()).toContain('"content":"First public line.\\n');
    });
    // Every later complete line streams before the provider has finished.
    upstream.push(sseDelta({ content: "third line.\n" }));
    await vi.waitFor(() => {
      expect(response.body()).toContain("third line.");
    });
    expect(response.body()).not.toContain('"finish_reason":"stop"');
    upstream.push(sseDelta({ content: "second." }));
    upstream.push(sseFinish("stop"));
    upstream.push("data: [DONE]\n\n");
    upstream.end();

    expect(await pending).toBe(STREAMING);
    expect(frameDeltas(response.body())).toEqual([
      { role: "assistant" },
      { content: "First public line.\nsecond line.\n" },
      { content: "third line.\n" },
      { content: "second." },
    ]);
    expect(response.body().trim().endsWith("data: [DONE]")).toBe(true);
  });

  it("keeps a silent live turn's connection alive with SSE comments, as the buffered answer did", async () => {
    vi.useFakeTimers();
    try {
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const response = mockResponse({ captureBody: true });
      const deps = runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-silent" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) =>
          async function* (): AsyncGenerator<GatewayStreamChunk> {
            await gate;
            yield { type: "delta", token: "late" };
            yield {
              type: "done",
              response: { ...assistantResponse("azure-coding-model"), content: "late" },
            };
          },
      );

      const pending = handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(response.body()).toContain(": keep-alive");
      release();

      expect(await pending).toBe(STREAMING);
      expect(frameDeltas(response.body())).toEqual([{ role: "assistant" }, { content: "late" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the buffered answer when the operator switched coding streaming off", async () => {
    resetGatewayInstanceCacheForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          providerSse([
            sseDelta({ content: "First " }),
            sseDelta({ content: "second." }),
            sseFinish("stop"),
            "data: [DONE]\n\n",
          ]),
        ),
      ),
    );
    const response = mockResponse({ captureBody: true });

    const result = await handleCodingSidecarGatewayChatCompletions(
      liveTurnContext(response),
      liveDeps("run-buffered", { codingStreaming: "off" }),
    );

    expect(result).toBe(STREAMING);
    expect(frameDeltas(response.body())).toEqual([
      { role: "assistant" },
      { content: "First second." },
    ]);
  });
});

describe("coding sidecar gateway forwards tool-call arguments byte for byte (#4009)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  // The README of the failing Requesty benchmark run: its prose "supports basic stock holds" was
  // rewritten to "supports Basic [REDACTED] holds" on its way to the changeset tool.
  const README =
    "# Inventory reservation engine\n\nSynthetic warehouse checkout service. The starter " +
    "implementation supports basic stock holds,\nbut can partially mutate inventory on failure " +
    "and has no lifecycle or idempotency handling.\nRun `npm test` for its two starter tests. " +
    "The accepted enhancement is in SPEC.md.\n";
  const NEW_README = "# Inventory reservation engine\n\nUse bearer tokens, not basic auth.\n";

  function changesetEditAnswer(): Response {
    const args = JSON.stringify({
      changeset: {
        selectedFiles: ["README.md"],
        files: [
          {
            file: "README.md",
            expectedContentHash: createHash("sha256").update(README).digest("hex"),
          },
        ],
        edits: [{ file: "README.md", oldString: README, newString: NEW_README, replaceAll: false }],
        deletions: [],
        renames: [],
      },
    });
    const fragments = args.match(/[\s\S]{1,11}/gu) ?? [];
    return providerSse([
      sseDelta({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call-readme",
            type: "function",
            function: { name: "keiko_changeset_edit", arguments: "" },
          },
        ],
      }),
      ...fragments.map((fragment) =>
        sseDelta({ tool_calls: [{ index: 0, function: { arguments: fragment } }] }),
      ),
      sseFinish("tool_calls"),
      sseData({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 120 } }),
      "data: [DONE]\n\n",
    ]);
  }

  it("hands the runtime the exact oldString and newString the provider sent", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(changesetEditAnswer())),
    );
    const response = mockResponse({ captureBody: true });

    const result = await handleCodingSidecarGatewayChatCompletions(
      liveTurnContext(response),
      liveDeps("run-4009-exact-arguments"),
    );

    expect(result).toBe(STREAMING);
    const call = frameDeltas(response.body()).flatMap(
      (delta) =>
        (delta.tool_calls as
          readonly { readonly function?: { readonly arguments?: string } }[] | undefined) ?? [],
    )[0];
    const forwarded = JSON.parse(call?.function?.arguments ?? "{}") as {
      readonly changeset?: { readonly edits?: readonly Record<string, unknown>[] };
    };
    const edit = forwarded.changeset?.edits?.[0];
    expect(edit?.oldString).toBe(README);
    expect(edit?.newString).toBe(NEW_README);
    expect(response.body()).not.toContain("[REDACTED]");
    expect(sink.events.some((event) => event.op === "gateway.tool-arguments.redacted")).toBe(false);
    expect(JSON.stringify(sink.events)).not.toContain("basic stock holds");
  });
});

// #3878: the model's reasoning (`reasoning_content`) reaches OpenCode as `delta.reasoning_content`,
// the field its OpenAI-compatible provider turns into a reasoning part, and the log records only
// its share of the turn, never its text.
describe("coding sidecar gateway model reasoning (#3878)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  const REASONING_DELTAS = ["Prüfe ", "den Randfall."] as const;
  const CONTENT_DELTAS = ["Asking ", "first."] as const;

  function reasonedProviderAnswer(): Response {
    return providerSse([
      sseDelta({ role: "assistant", content: null, reasoning_content: REASONING_DELTAS[0] }),
      sseDelta({ reasoning_content: REASONING_DELTAS[1] }),
      sseDelta({ content: CONTENT_DELTAS[0] }),
      sseDelta({ content: CONTENT_DELTAS[1] }),
      sseDelta({
        tool_calls: [
          {
            index: 0,
            id: "call-q",
            type: "function",
            function: { name: "question", arguments: "" },
          },
        ],
      }),
      sseDelta({ tool_calls: [{ index: 0, function: { arguments: '{"questions":[]}' } }] }),
      sseFinish("tool_calls"),
      sseData({
        choices: [],
        usage: {
          prompt_tokens: 40,
          completion_tokens: 120,
          completion_tokens_details: { reasoning_tokens: 96 },
        },
      }),
      "data: [DONE]\n\n",
    ]);
  }

  const utf8 = (value: string): number => Buffer.byteLength(value, "utf8");

  it("records the turn's content, reasoning and tool-call share on usage-settled", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(reasonedProviderAnswer())),
    );
    const response = mockResponse({ captureBody: true });

    const result = await handleCodingSidecarGatewayChatCompletions(
      liveTurnContext(response),
      liveDeps("run-reasoning-share"),
    );

    expect(result).toBe(STREAMING);
    const settled = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.usage-settled",
    );
    expect(settled?.extra).toMatchObject({
      completionTokens: 120,
      contentBytes: utf8(CONTENT_DELTAS.join("")),
      reasoningBytes: utf8(REASONING_DELTAS.join("")),
      reasoningTokens: 96,
    });
    expect(utf8(REASONING_DELTAS.join(""))).toBe(20);
    expect(utf8(CONTENT_DELTAS.join(""))).toBe(13);
    // Answer text, tool call and structured output together; the tool call is the difference.
    expect(Number(settled?.extra?.outputBytes)).toBeGreaterThan(13 + "question".length);
    expectActivityLogProof(
      "coding-sidecar.gateway.usage-settled.line",
      formatActivityLogProofLine(settled ?? {}),
    );
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome")?.extra,
    ).toMatchObject({ outcome: "accepted", reasoningFrames: 1 });
    expect(JSON.stringify(sink.events)).not.toContain("Randfall");
  });

  it("forwards reasoning as reasoning_content frames ahead of the answer and its tool call", async () => {
    resetGatewayInstanceCacheForTests();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(reasonedProviderAnswer())),
    );
    const response = mockResponse({ captureBody: true });

    await handleCodingSidecarGatewayChatCompletions(
      liveTurnContext(response),
      liveDeps("run-reasoning-frames"),
    );

    const deltas = frameDeltas(response.body());
    // Safe-boundary coalescing changes frame count, never channel, bytes or ordering.
    expect(deltas.slice(0, 3)).toEqual([
      { role: "assistant" },
      { reasoning_content: REASONING_DELTAS.join("") },
      { content: CONTENT_DELTAS.join("") },
    ]);
    expect(deltas[3]).toMatchObject({
      tool_calls: [{ index: 0, id: "call-q", type: "function", function: { name: "question" } }],
    });
    expect(
      deltas.some((delta) => "content" in delta && String(delta.content).includes("Prüfe")),
    ).toBe(false);
  });

  it("discards the reasoning but keeps its counts when the operator switched the display off", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(reasonedProviderAnswer())),
    );
    const response = mockResponse({ captureBody: true });

    await handleCodingSidecarGatewayChatCompletions(
      liveTurnContext(response),
      liveDeps("run-reasoning-off", { codingReasoningDisplay: "off" }),
    );

    expect(response.body()).not.toContain("reasoning_content");
    expect(response.body()).not.toContain("Randfall");
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled")?.extra,
    ).toMatchObject({ reasoningBytes: 20, reasoningTokens: 96, contentBytes: 13 });
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome")?.extra,
    ).toMatchObject({ outcome: "accepted", reasoningFrames: 0 });
    expect(
      sink.events.find((event) => event.op === "gateway.stream.completed")?.extra,
    ).toMatchObject({ reasoningDisposition: "discarded", reasoningBytes: 20 });
  });

  it("forwards the reasoning of a buffered answer in its one frame and in a JSON answer", async () => {
    const reasoned: NormalizedResponse = {
      ...assistantResponse("azure-coding-model"),
      content: "Fixed.",
      reasoning: "Weigh the edge case.",
    };
    const chatFactory =
      (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
        Promise.resolve(reasoned);
    const streamed = mockResponse({ captureBody: true });
    const sink = captureServerLog("info");

    await handleCodingSidecarGatewayChatCompletions(
      liveTurnContext(streamed),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-buffered-reasoning" } }),
        chatFactory,
      ),
    );
    const json = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "fix it" }],
        tools: modelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-json-reasoning" } }),
        chatFactory,
      ),
    );

    expect(frameDeltas(streamed.body())).toEqual([
      { role: "assistant" },
      { reasoning_content: "Weigh the edge case.", content: "Fixed." },
    ]);
    assertRouteResult(json);
    expect(json.body).toMatchObject({
      choices: [{ message: { content: "Fixed.", reasoning_content: "Weigh the edge case." } }],
    });
    const outcomes = sink.events.filter((event) => event.op === "coding-sidecar.gateway.outcome");
    expect(outcomes.map((event) => event.extra?.reasoningFrames)).toEqual([1, 1]);
    expect(JSON.stringify(sink.events)).not.toContain("edge case");
  });

  it("ends a turn whose forwarded reasoning outgrows the output allowance as output-limit", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const endless = "r".repeat(1_000_000);
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-reasoning-limit" } }),
      undefined,
      createOpenCodeGatewayReadinessRegistry(),
      (): (() => AsyncIterable<GatewayStreamChunk>) =>
        async function* (): AsyncGenerator<GatewayStreamChunk> {
          await Promise.resolve();
          yield { type: "reasoning", token: endless };
          yield { type: "delta", token: "never sent" };
          yield { type: "done", response: assistantResponse("azure-coding-model") };
        },
    );

    expect(await handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps)).toBe(
      STREAMING,
    );

    expect(response.body()).not.toContain("never sent");
    expect(response.body()).not.toContain(endless.slice(0, 64));
    expect(response.body()).toContain('"finish_reason":"length"');
    const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
    // #3873 review: the line names the reasoning bound and the bytes the runtime received, and —
    // written before the gateway call settled — says nothing about a steered repair it cannot know.
    expect(outcome?.extra).toMatchObject({
      outcome: "output-limit",
      limit: "reasoning",
      reasoningFrames: 0,
      forwardedReasoningBytes: 0,
    });
    expect(outcome?.extra).not.toHaveProperty("repairAttempted");
    expect(outcome?.extra).not.toHaveProperty("repairOutcome");
    expect(
      expectActivityLogProof(
        "coding-sidecar.gateway.outcome.line",
        formatActivityLogProofLine(outcome ?? {}),
      ),
    ).toMatchObject({ outcome: "output-limit", limit: "reasoning" });
  });

  it("names the answer bound of an output-limit turn and the reasoning the runtime received", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-answer-limit" } }),
      undefined,
      createOpenCodeGatewayReadinessRegistry(),
      (): (() => AsyncIterable<GatewayStreamChunk>) =>
        async function* (): AsyncGenerator<GatewayStreamChunk> {
          await Promise.resolve();
          yield { type: "reasoning", token: "Prüfe" };
          yield { type: "delta", token: "a".repeat(1_000_000) };
          yield { type: "done", response: assistantResponse("azure-coding-model") };
        },
    );

    await handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps);

    expect(response.body()).toContain('"finish_reason":"length"');
    const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "output-limit",
      limit: "answer",
      reasoningFrames: 1,
      forwardedReasoningBytes: Buffer.byteLength("Prüfe", "utf8"),
    });
    expect(outcome?.extra).not.toHaveProperty("repairAttempted");
  });

  // #3873 review: a buffered answer is complete when it arrives, so the size of the reasoning beside
  // it never refuses it (before, a reasoning averaging more than four bytes per token turned a valid
  // answer into a 503). The reasoning is display-only: it is withheld, and the line says so.
  it("delivers a complete buffered answer and withholds a reasoning that outgrew its bound", async () => {
    const sink = captureServerLog("info");
    const reasoned: NormalizedResponse = {
      ...assistantResponse("azure-coding-model"),
      content: "Fixed.",
      reasoning: "r".repeat(1_000_000),
    };
    const answer = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "fix it" }],
        tools: modelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-withheld-reasoning" } }),
        (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
          Promise.resolve(reasoned),
      ),
    );

    assertRouteResult(answer);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ choices: [{ message: { content: "Fixed." } }] });
    expect(JSON.stringify(answer.body)).not.toContain("reasoning_content");
    const outcome = sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "accepted",
      reasoningWithheld: true,
      reasoningFrames: 0,
      forwardedReasoningBytes: 0,
      repairAttempted: false,
    });
    expect(
      expectActivityLogProof(
        "coding-sidecar.gateway.outcome.line",
        formatActivityLogProofLine(outcome ?? {}),
      ),
    ).toMatchObject({ outcome: "accepted", reasoningWithheld: true });
  });

  // #3873 review: the attempts the gateway discarded on its way to the answer — a steered repair's
  // first answer, a rejected tool call — were processed by the provider, so the run's prompt
  // allowance counts them beside the answer's own prompt, and the usage line names them.
  it("counts the prompt tokens of the attempts the gateway discarded against the run allowance", async () => {
    const sink = captureServerLog("info");
    const settlePromptTokens = vi.fn(
      (_capability: string, _reserved: number, _actual: number): unknown => ({ ok: true }),
    );
    const repaired: NormalizedResponse = {
      ...assistantResponse("azure-coding-model"),
      outputRepair: "recovered",
      discardedAttemptUsage: { attemptCount: 1, promptTokens: 1_200, completionTokens: 8_192 },
    };
    const answer = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "fix it" }],
        tools: modelVisibleTools(),
      }),
      {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-discarded" } }),
          (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
            Promise.resolve(repaired),
        ),
        runtimeCapabilityAuthenticator: {
          authenticate: () => ({ ok: true, binding: { runId: "run-discarded" } }),
          admitModelCall: () => ({ ok: true, runId: "run-discarded" }),
          settlePromptTokens,
        },
      },
    );

    assertRouteResult(answer);
    expect(answer.status).toBe(200);
    expect(settlePromptTokens).toHaveBeenCalledOnce();
    const [, , actual] = settlePromptTokens.mock.calls[0] ?? [];
    expect(actual).toBe(12 + 1_200);
    const usage = sink.events.find((event) => event.op === "coding-sidecar.gateway.usage-settled");
    expect(usage?.extra).toMatchObject({
      promptTokens: 12 + 1_200,
      promptSource: "provider-reported",
      discardedAttemptCount: 1,
      discardedPromptTokens: 1_200,
      discardedCompletionTokens: 8_192,
    });
    expect(
      expectActivityLogProof(
        "coding-sidecar.gateway.usage-settled.line",
        formatActivityLogProofLine(usage ?? {}),
      ),
    ).toMatchObject({ discardedAttemptCount: 1 });
  });

  // #3873 review: a stream that already delivered answer text cannot be replayed without
  // duplicating it, so a provider failure after it ends the turn with `finish_reason: "error"` and
  // leaves the retry to the runtime (`runtimeRetry=allowed`). A failure while only reasoning was
  // delivered is retried inside the gateway under the turn's outage policy (gateway tests).
  it("ends a live turn whose provider failed after answer text with an error the runtime may retry", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-after-text" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) =>
          async function* (): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            yield { type: "delta", token: "partial\nanswer" };
            throw new TransportError("connection reset after answer text");
          },
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;

    expect(await handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps)).toBe(
      STREAMING,
    );

    expect(response.body()).toContain("partial");
    expect(response.body()).toContain('"finish_reason":"error"');
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome")?.extra,
    ).toMatchObject({ outcome: "failed", repairAttempted: false });
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ runId: "run-after-text", runtimeRetry: "allowed" });
  });
  it("ends a live turn whose provider failed after answer text with an error the runtime may retry when the answer is a single line", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-after-text-single" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) =>
          async function* (): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            yield { type: "delta", token: "partial" };
            throw new TransportError("connection reset after answer text");
          },
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;

    expect(await handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps)).toBe(
      STREAMING,
    );

    expect(response.body()).toContain("partial");
    expect(response.body()).toContain('"finish_reason":"error"');
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.outcome")?.extra,
    ).toMatchObject({ outcome: "failed", repairAttempted: false });
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ runId: "run-after-text-single", runtimeRetry: "allowed" });
  });

  // A held first line whose flush finds the response already ended settles the turn once, as
  // cancelled: the provider failure behind it must not record a second outcome.
  it("records one outcome when the held first line cannot be delivered before a failure", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-after-text-gone" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) =>
          async function* (): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            yield { type: "delta", token: "partial" };
            Object.defineProperty(response.res, "writableEnded", { get: () => true });
            throw new TransportError("connection reset after answer text");
          },
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 3 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    } as UiHandlerDeps;

    expect(await handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps)).toBe(
      STREAMING,
    );

    const outcomes = sink.events.filter((event) => event.op === "coding-sidecar.gateway.outcome");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.extra).toMatchObject({ outcome: "cancelled" });
    expect(response.body()).not.toContain("partial");
  });

  // An oversized answer is the same answer on every attempt, so the runtime must not retry it. One
  // damaged data line is a fault of that one answer: the runtime retries it like a cut stream.
  it.each([
    ["size-exceeded", "provider-failed", "refused"],
    ["json-invalid", "stream-incomplete", "allowed"],
  ] as const)(
    "settles a live turn whose provider answer was %s as %s, retry %s",
    async (reason, failureCode, runtimeRetry) => {
      const sink = captureServerLog("info");
      const response = mockResponse({ captureBody: true });
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-invalid-answer" } }),
          undefined,
          createOpenCodeGatewayReadinessRegistry(),
          (): (() => AsyncIterable<GatewayStreamChunk>) =>
            async function* (): AsyncGenerator<GatewayStreamChunk> {
              await Promise.resolve();
              yield { type: "delta", token: "partial" };
              throw new ProviderResponseInvalidError("azure-coding-model", reason);
            },
        ),
        codingRuntimeOrchestrator: {
          getSnapshot: () => ({ state: "running", revision: 3 }),
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      } as UiHandlerDeps;

      await handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps);

      expect(
        sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
      ).toMatchObject({
        runId: "run-invalid-answer",
        failureCode,
        runtimeRetry,
      });
    },
  );
});

// #3873 (F17): the allowance a coding turn actually sends, derived from the production entry points
// — the coding profile's run metadata and the shared chat profile — never from a restated formula.
// Gemma 4 31B behind LiteLLM (131,072-token window, no declared output limit) was sent the chat
// surface's 8,192 and spent all of it on reasoning; a coding turn now reserves at least 16,384 unless
// the declared `max_output_tokens` or the prompt-admission arithmetic is smaller.
describe("admittedOutputTokens — coding turns reserve room for reasoning (#3873 F17)", () => {
  const WINDOW = 131_072;
  const PROMPT = 20_000;

  function codingBounds(
    maxOutputTokens: number,
    route: { readonly streaming?: boolean; readonly codingStreaming?: "on" | "off" } = {},
  ): CodingWorkbenchSidecarGatewayRunMetadata {
    const config = configValue(
      provider(),
      capability({
        contextWindow: WINDOW,
        maxOutputTokens,
        ...(route.streaming === undefined ? {} : { streaming: route.streaming }),
      }),
    );
    const result = resolveCodingSafeSidecarGatewayProfile(
      route.codingStreaming === undefined
        ? config
        : { ...config, codingStreaming: route.codingStreaming },
      { modelId: "azure-coding-model" },
    );
    if (result.status !== "available") throw new Error("expected an available coding profile");
    return result.runMetadata;
  }

  // Owner decision 2026-11-24: the coding reserve is 32,768 tokens (it was 16,384).
  it("sends a coding turn 32,768 output tokens where the model declares no limit", () => {
    expect(admittedOutputTokens(codingBounds(0), PROMPT)).toBe(32_768);
  });

  it("keeps the chat surface's own 8,192 reserve for the same window", () => {
    const chat = deriveContextProfileFromCapability(
      capability({ contextWindow: WINDOW, maxOutputTokens: 0 }),
    );
    expect(
      admittedOutputTokens(
        { maxPromptTokens: chat.maxInputTokens, maxOutputTokens: chat.reservedOutputTokens },
        PROMPT,
      ),
    ).toBe(8_192);
  });

  it("lets a smaller declared max_output_tokens win", () => {
    expect(admittedOutputTokens(codingBounds(4_096), PROMPT)).toBe(4_096);
  });

  it("shrinks the coding reserve to what the prompt leaves after the safety margin", () => {
    // 131,072 window, 4,096 safety margin at that size: a 120,000-token prompt leaves 6,976.
    expect(admittedOutputTokens(codingBounds(0), 120_000)).toBe(WINDOW - 120_000 - 4_096);
  });

  // #3873 review: a buffered coding turn is one whole-body read under the buffered attempt bound.
  // At self-hosted throughput the larger reserve would outlive it and turn a runaway answer into a
  // provider timeout the breaker counts and nothing repairs, so it keeps the shared reserve, and
  // the runaway ends as an exhausted answer the gateway steers a repair for.
  it("keeps the shared 8,192 reserve on a model that does not stream", () => {
    expect(admittedOutputTokens(codingBounds(0, { streaming: false }), PROMPT)).toBe(8_192);
  });

  // #3873 review: with coding streaming switched off, a streaming-capable model is still read over
  // its own stream under the silence floor (`readsOverStream`), not under the whole-body bound, so
  // shrinking its reserve would only bring back F17's exhaustion.
  it("keeps the 32,768 coding reserve when only the sidecar's streaming is switched off", () => {
    expect(admittedOutputTokens(codingBounds(0, { codingStreaming: "off" }), PROMPT)).toBe(32_768);
  });

  // Accepted case (#3873 review): a DECLARED output limit is the operator's statement and is used as
  // declared on every route; the troubleshooting entry tells them to declare a non-streaming route's
  // limit only as high as one whole-body attempt can produce.
  it("uses a declared output limit as declared on a model that does not stream", () => {
    expect(admittedOutputTokens(codingBounds(12_000, { streaming: false }), PROMPT)).toBe(12_000);
  });
});

// #3873 (F17): run 324076066246415201273338647160811469441 — Gemma 4 31B with reasoning enabled
// spent its whole output budget without a tool call, and the runtime retried the identical turn,
// which ran away identically, three times. The gateway now steers one repaired attempt
// (gateway.output-repair.test.ts); the turn's settlement lines say whether it ran and how it ended,
// and a repair that exhausted the budget again is answered as final to the runtime.
describe("coding sidecar gateway output-exhausted repair evidence (#3873 F17)", () => {
  afterEach(resetServerLogger);

  const runningOrchestrator = {
    getSnapshot: () => ({ state: "running", revision: 7 }),
  } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
  const exhaustedAgain = (): ProviderOutputExhaustedError =>
    Object.assign(new ProviderOutputExhaustedError("coding"), {
      outputRepair: "exhausted-again",
    });
  const recovered = (): NormalizedResponse => ({
    ...assistantResponse("azure-coding-model"),
    outputRepair: "recovered",
  });
  const lineOf = (events: readonly ServerLogEvent[], op: string): ServerLogEvent | undefined =>
    events.find((event) => event.op === op);
  const bufferedDeps = (answer: () => Promise<NormalizedResponse>): UiHandlerDeps => ({
    ...depsValue(configValue(provider(), capability()), () => answer),
    codingRuntimeOrchestrator: runningOrchestrator,
  });
  const streamedDeps = (stream: () => AsyncGenerator<GatewayStreamChunk>): UiHandlerDeps => ({
    ...runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-output-repair" } }),
      undefined,
      createOpenCodeGatewayReadinessRegistry(),
      (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
        stream(),
    ),
    codingRuntimeOrchestrator: runningOrchestrator,
  });
  const streamedContext = (): RouteContext =>
    authenticatedContext({
      model: "coding",
      stream: true,
      messages: [{ role: "user", content: "synthetic turn" }],
      tools: modelVisibleTools(),
    });

  it("refuses a runtime retry once the repaired buffered attempt exhausted the budget again", async () => {
    const sink = captureServerLog("info");
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      bufferedDeps(() => Promise.reject(exhaustedAgain())),
    );
    // A final 400, which the runtime reads as the end of the turn, not a 503 it would retry.
    expect(result).toMatchObject({ status: 400 });
    const failed = lineOf(sink.events, "coding-sidecar.gateway.turn-failed");
    expect(failed?.extra).toMatchObject({
      failureCode: "output-exhausted",
      runtimeRetry: "refused",
      repairAttempted: true,
      repairOutcome: "exhausted-again",
    });
    expect(
      expectActivityLogProof(
        "coding-sidecar.gateway.turn-failed.emitted-line",
        formatActivityLogProofLine(failed ?? {}),
      ),
    ).toMatchObject({ runtimeRetry: "refused", repairOutcome: "exhausted-again" });
    const outcome = lineOf(sink.events, "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "failed",
      repairAttempted: true,
      repairOutcome: "exhausted-again",
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.outcome.line",
      formatActivityLogProofLine(outcome ?? {}),
    );
  });

  it("keeps a first exhaustion the call could not repair retryable, with no repair recorded", async () => {
    const sink = captureServerLog("info");
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      bufferedDeps(() => Promise.reject(new ProviderOutputExhaustedError("coding"))),
    );
    expect(result).toMatchObject({ status: 503 });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "output-exhausted",
      runtimeRetry: "allowed",
      repairAttempted: false,
    });
    expect(
      lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra?.repairOutcome,
    ).toBeUndefined();
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      repairAttempted: false,
    });
  });

  it("records a recovered repair on the accepted buffered outcome", async () => {
    const sink = captureServerLog("info");
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      bufferedDeps(() => Promise.resolve(recovered())),
    );
    expect(result).toMatchObject({ status: 200 });
    expect(JSON.stringify(result)).not.toContain("outputRepair");
    const outcome = lineOf(sink.events, "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "accepted",
      repairAttempted: true,
      repairOutcome: "recovered",
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.outcome.line",
      formatActivityLogProofLine(outcome ?? {}),
    );
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")).toBeUndefined();
  });

  it("refuses a runtime retry once the repaired streamed attempt exhausted the budget again", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield* [];
      throw exhaustedAgain();
    };
    const result = await handleCodingSidecarGatewayChatCompletions(
      { ...streamedContext(), res: response.res },
      streamedDeps(stream),
    );
    expect(result).toBe(STREAMING);
    // The final rejection chunk, never `finish_reason: "error"`, which the runtime would retry.
    expect(response.body()).toContain('"code":400');
    expect(response.body()).not.toContain('"finish_reason":"error"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "output-exhausted",
      runtimeRetry: "refused",
      repairAttempted: true,
      repairOutcome: "exhausted-again",
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      repairAttempted: true,
      repairOutcome: "exhausted-again",
    });
  });

  it("records a recovered repair on the accepted streamed outcome", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const result = await handleCodingSidecarGatewayChatCompletions(
      { ...streamedContext(), res: response.res },
      streamedDeps(() => streamedResponse(recovered())),
    );
    expect(result).toBe(STREAMING);
    expect(response.body()).not.toContain("outputRepair");
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      repairAttempted: true,
      repairOutcome: "recovered",
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")).toBeUndefined();
  });
});

// Owner decision 2026-10-06 (#3873 F17, option iii): with the reasoning display on, a live coding
// turn has already shown its reasoning when the model exhausts the budget on it. The gateway's one
// steered repair still runs — the runtime sees a second reasoning passage, never a duplicated answer
// — and a second exhaustion is final for the runtime. Proven through the real gateway over the
// provider's wire, as the Workbench runs it.
describe("coding sidecar gateway output-exhausted repair after forwarded reasoning (#3873 F17, option iii)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  const runningOrchestrator = {
    getSnapshot: () => ({ state: "running", revision: 9 }),
  } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
  const lineOf = (events: readonly ServerLogEvent[], op: string): ServerLogEvent | undefined =>
    events.find((event) => event.op === op);

  // The provider's answer that spent its whole budget on reasoning: reasoning deltas, then
  // `finish_reason: "length"` with no content.
  function exhaustedReasoningAnswer(): Response {
    return providerSse([
      sseDelta({ role: "assistant", content: null, reasoning_content: "Think " }),
      sseDelta({ reasoning_content: "hard." }),
      sseFinish("length"),
      sseData({
        choices: [],
        usage: {
          prompt_tokens: 40,
          completion_tokens: 4_096,
          completion_tokens_details: { reasoning_tokens: 4_096 },
        },
      }),
      "data: [DONE]\n\n",
    ]);
  }

  function repairedAnswer(): Response {
    return providerSse([
      sseDelta({ role: "assistant", content: null, reasoning_content: "Briefly: " }),
      sseDelta({ content: "Done." }),
      sseFinish("stop"),
      sseData({
        choices: [],
        usage: {
          prompt_tokens: 70,
          completion_tokens: 12,
          completion_tokens_details: { reasoning_tokens: 4 },
        },
      }),
      "data: [DONE]\n\n",
    ]);
  }

  function liveRepairDeps(runId: string): UiHandlerDeps {
    return { ...liveDeps(runId), codingRuntimeOrchestrator: runningOrchestrator };
  }

  it("repairs a live turn that exhausted its budget after forwarded reasoning and delivers the second passage", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: unknown, init?: RequestInit) => {
        bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
        return Promise.resolve(bodies.length === 1 ? exhaustedReasoningAnswer() : repairedAnswer());
      }),
    );
    const response = mockResponse({ captureBody: true });

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        liveTurnContext(response),
        liveRepairDeps("run-repair-live"),
      ),
    ).toBe(STREAMING);

    expect(bodies).toHaveLength(2);
    expect(frameDeltas(response.body())).toEqual([
      { role: "assistant" },
      { reasoning_content: "Think hard." },
      { reasoning_content: "Briefly: " },
      { content: "Done." },
    ]);
    expect(response.body().trim().endsWith("data: [DONE]")).toBe(true);
    // The repaired request is the original plus the fixed correction, never the reasoning quoted back.
    const repaired = bodies[1] as { readonly messages?: readonly { readonly content?: unknown }[] };
    expect(repaired.messages?.at(-1)).toMatchObject({ role: "system" });
    expect(String(repaired.messages?.at(-1)?.content)).toContain("whole output budget");
    expect(JSON.stringify(bodies[1])).not.toContain("Think ");
    expect(lineOf(sink.events, "gateway.retry.scheduled")?.extra).toMatchObject({
      reason: "output-exhausted-repair",
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      repairAttempted: true,
      repairOutcome: "recovered",
      reasoningFrames: 2,
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")).toBeUndefined();
    expect(JSON.stringify(sink.events)).not.toContain("Think ");
  });

  it("refuses a runtime retry once the repaired live turn exhausted the budget again after forwarded reasoning", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const fetchMock = vi.fn(() => Promise.resolve(exhaustedReasoningAnswer()));
    vi.stubGlobal("fetch", fetchMock);
    const response = mockResponse({ captureBody: true });

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        liveTurnContext(response),
        liveRepairDeps("run-repair-exhausted"),
      ),
    ).toBe(STREAMING);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(frameDeltas(response.body())).toEqual([
      { role: "assistant" },
      { reasoning_content: "Think hard." },
      { reasoning_content: "Think hard." },
    ]);
    // The final rejection chunk the runtime reads as the end of the turn, never a retryable error.
    expect(response.body()).toContain('"code":400');
    expect(response.body()).not.toContain('"finish_reason":"error"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "output-exhausted",
      runtimeRetry: "refused",
      repairAttempted: true,
      repairOutcome: "exhausted-again",
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      repairAttempted: true,
      repairOutcome: "exhausted-again",
      reasoningFrames: 2,
    });
    expect(JSON.stringify(sink.events)).not.toContain("Think ");
  });

  // The forwarded-reasoning bound admits one passage per model attempt: the answer attempt and its
  // one steered repair. Two passages that each fit one allowance are not an overgrown reasoning.
  it("admits a second reasoning passage within the turn's two-attempt reasoning bound", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    // The fixture capability declares 4,096 output tokens: one passage of 15,000 bytes fits that
    // allowance in bytes (16,384); two of them exceed it and fit two.
    const passage = "r".repeat(15_000);
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-two-passages" } }),
      undefined,
      createOpenCodeGatewayReadinessRegistry(),
      (): (() => AsyncIterable<GatewayStreamChunk>) =>
        async function* (): AsyncGenerator<GatewayStreamChunk> {
          await Promise.resolve();
          yield { type: "reasoning", token: passage };
          yield { type: "reasoning", token: passage };
          yield { type: "delta", token: "ok" };
          yield {
            type: "done",
            response: { ...assistantResponse("azure-coding-model"), outputRepair: "recovered" },
          };
        },
    );

    expect(await handleCodingSidecarGatewayChatCompletions(liveTurnContext(response), deps)).toBe(
      STREAMING,
    );

    expect(response.body()).not.toContain('"finish_reason":"length"');
    expect(response.body()).toContain('"content":"ok"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      reasoningFrames: 2,
      repairAttempted: true,
      repairOutcome: "recovered",
    });
  });
});

// #3873 (F23): run 74202984158312182524609898190850427735 — Gemma 4 31B streamed through LiteLLM
// reasoned for about 4,500 tokens and ended its turn without a tool call or any text, and the
// runtime retried the identical turn seven times. The gateway now steers one repair for an answer
// that ended after reasoning (gateway.output-repair.test.ts); the turn's settlement lines say how it
// ended, and a repair that ended empty again is answered as final to the runtime, like an exhausted
// budget that stayed exhausted.
describe("coding sidecar gateway empty-answer repair evidence (#3873 F23)", () => {
  afterEach(resetServerLogger);

  const runningOrchestrator = {
    getSnapshot: () => ({ state: "running", revision: 7 }),
  } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
  const emptyAfterReasoning = (outputRepair?: "empty-again" | "failed"): ProviderEmptyAnswerError =>
    Object.assign(
      new ProviderEmptyAnswerError("coding", [], true),
      outputRepair === undefined ? {} : { outputRepair },
    );
  const lineOf = (events: readonly ServerLogEvent[], op: string): ServerLogEvent | undefined =>
    events.find((event) => event.op === op);
  const bufferedDeps = (answer: () => Promise<NormalizedResponse>): UiHandlerDeps => ({
    ...depsValue(configValue(provider(), capability()), () => answer),
    codingRuntimeOrchestrator: runningOrchestrator,
  });
  const streamedDeps = (stream: () => AsyncGenerator<GatewayStreamChunk>): UiHandlerDeps => ({
    ...runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-empty-repair" } }),
      undefined,
      createOpenCodeGatewayReadinessRegistry(),
      (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
        stream(),
    ),
    codingRuntimeOrchestrator: runningOrchestrator,
  });

  it("refuses a runtime retry once the repaired buffered attempt ended empty again", async () => {
    const sink = captureServerLog("info");
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      bufferedDeps(() => Promise.reject(emptyAfterReasoning("empty-again"))),
    );
    // A final 400, which the runtime reads as the end of the turn, not a 503 it would retry.
    expect(result).toMatchObject({ status: 400 });
    const failed = lineOf(sink.events, "coding-sidecar.gateway.turn-failed");
    expect(failed?.extra).toMatchObject({
      failureCode: "empty-answer",
      runtimeRetry: "refused",
      repairAttempted: true,
      repairOutcome: "empty-again",
    });
    expect(
      expectActivityLogProof(
        "coding-sidecar.gateway.turn-failed.emitted-line",
        formatActivityLogProofLine(failed ?? {}),
      ),
    ).toMatchObject({ runtimeRetry: "refused", repairOutcome: "empty-again" });
    const outcome = lineOf(sink.events, "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "failed",
      repairAttempted: true,
      repairOutcome: "empty-again",
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.outcome.line",
      formatActivityLogProofLine(outcome ?? {}),
    );
  });

  it.each([
    ["a first empty answer the call could not repair", undefined, false],
    ["a repair that never ran because its admission was refused", "failed", true],
  ] as const)("keeps %s retryable", async (_label, outputRepair, repairAttempted) => {
    const sink = captureServerLog("info");
    const result = await handleCodingSidecarGatewayChatCompletions(
      routeContext({ messages: [{ role: "user", content: "synthetic" }] }),
      bufferedDeps(() => Promise.reject(emptyAfterReasoning(outputRepair))),
    );
    expect(result).toMatchObject({ status: 503 });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "empty-answer",
      runtimeRetry: "allowed",
      repairAttempted,
    });
  });

  it("refuses a runtime retry once the repaired streamed attempt ended empty again", async () => {
    const sink = captureServerLog("info");
    const response = mockResponse({ captureBody: true });
    const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
      await Promise.resolve();
      yield* [];
      throw emptyAfterReasoning("empty-again");
    };
    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: [{ role: "user", content: "synthetic turn" }],
          tools: modelVisibleTools(),
        }),
        res: response.res,
      },
      streamedDeps(stream),
    );
    expect(result).toBe(STREAMING);
    // The final rejection chunk, never `finish_reason: "error"`, which the runtime would retry.
    expect(response.body()).toContain('"code":400');
    expect(response.body()).not.toContain('"finish_reason":"error"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "empty-answer",
      runtimeRetry: "refused",
      repairAttempted: true,
      repairOutcome: "empty-again",
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      repairAttempted: true,
      repairOutcome: "empty-again",
    });
  });
});

// The F23 loop on the sidecar's real wire: the provider's SSE answer ends after reasoning, the real
// gateway steers its one repair, and the runtime receives the second reasoning passage — or, when
// the repaired attempt ends empty again, the final rejection it reads as the end of the turn.
describe("coding sidecar gateway empty-answer repair after forwarded reasoning (#3873 F23)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  const runningOrchestrator = {
    getSnapshot: () => ({ state: "running", revision: 9 }),
  } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
  const lineOf = (events: readonly ServerLogEvent[], op: string): ServerLogEvent | undefined =>
    events.find((event) => event.op === op);
  const usageFrame = (): string =>
    sseData({
      choices: [],
      usage: {
        prompt_tokens: 40,
        completion_tokens: 900,
        completion_tokens_details: { reasoning_tokens: 900 },
      },
    });

  // The provider's answer that reasoned and ended its turn: reasoning deltas, `finish_reason: "stop"`
  // and no content or tool call (HTTP 200, so neither a broken stream nor an exhausted budget).
  function emptyAfterReasoningAnswer(): Response {
    return providerSse([
      sseDelta({ role: "assistant", content: null, reasoning_content: "Think " }),
      sseDelta({ reasoning_content: "hard." }),
      sseFinish("stop"),
      usageFrame(),
      "data: [DONE]\n\n",
    ]);
  }

  // The same, with no reasoning at all: the model's final word, never repaired (#3610).
  function plainEmptyAnswer(): Response {
    return providerSse([
      sseDelta({ role: "assistant", content: "" }),
      sseFinish("stop"),
      usageFrame(),
      "data: [DONE]\n\n",
    ]);
  }

  function repairedAnswer(): Response {
    return providerSse([
      sseDelta({ role: "assistant", content: null, reasoning_content: "Briefly: " }),
      sseDelta({ content: "Done." }),
      sseFinish("stop"),
      sseData({
        choices: [],
        usage: {
          prompt_tokens: 70,
          completion_tokens: 12,
          completion_tokens_details: { reasoning_tokens: 4 },
        },
      }),
      "data: [DONE]\n\n",
    ]);
  }

  function liveRepairDeps(runId: string): UiHandlerDeps {
    return { ...liveDeps(runId), codingRuntimeOrchestrator: runningOrchestrator };
  }

  it("repairs a live turn that ended empty after forwarded reasoning and delivers the second passage", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: unknown, init?: RequestInit) => {
        bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
        return Promise.resolve(
          bodies.length === 1 ? emptyAfterReasoningAnswer() : repairedAnswer(),
        );
      }),
    );
    const response = mockResponse({ captureBody: true });

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        liveTurnContext(response),
        liveRepairDeps("run-empty-repair-live"),
      ),
    ).toBe(STREAMING);

    expect(bodies).toHaveLength(2);
    expect(frameDeltas(response.body())).toEqual([
      { role: "assistant" },
      { reasoning_content: "Think hard." },
      { reasoning_content: "Briefly: " },
      { content: "Done." },
    ]);
    expect(response.body().trim().endsWith("data: [DONE]")).toBe(true);
    // The repaired request is the original plus the fixed correction, never the reasoning quoted back.
    const repaired = bodies[1] as { readonly messages?: readonly { readonly content?: unknown }[] };
    expect(repaired.messages?.at(-1)).toMatchObject({ role: "system" });
    expect(String(repaired.messages?.at(-1)?.content)).toContain("ended after reasoning");
    expect(JSON.stringify(bodies[1])).not.toContain("Think ");
    expect(lineOf(sink.events, "gateway.retry.scheduled")?.extra).toMatchObject({
      reason: "empty-answer-repair",
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      repairAttempted: true,
      repairOutcome: "recovered",
      reasoningFrames: 2,
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")).toBeUndefined();
    expect(JSON.stringify(sink.events)).not.toContain("Think ");
  });

  it("refuses a runtime retry once the repaired live turn ended empty again after forwarded reasoning", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const fetchMock = vi.fn(() => Promise.resolve(emptyAfterReasoningAnswer()));
    vi.stubGlobal("fetch", fetchMock);
    const response = mockResponse({ captureBody: true });

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        liveTurnContext(response),
        liveRepairDeps("run-empty-repair-exhausted"),
      ),
    ).toBe(STREAMING);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(frameDeltas(response.body())).toEqual([
      { role: "assistant" },
      { reasoning_content: "Think hard." },
      { reasoning_content: "Think hard." },
    ]);
    // The final rejection chunk the runtime reads as the end of the turn, never a retryable error.
    expect(response.body()).toContain('"code":400');
    expect(response.body()).not.toContain('"finish_reason":"error"');
    const failed = lineOf(sink.events, "coding-sidecar.gateway.turn-failed");
    expect(failed?.extra).toMatchObject({
      failureCode: "empty-answer",
      runtimeRetry: "refused",
      repairAttempted: true,
      repairOutcome: "empty-again",
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.turn-failed.emitted-line",
      formatActivityLogProofLine(failed ?? {}),
    );
    const outcome = lineOf(sink.events, "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "failed",
      repairAttempted: true,
      repairOutcome: "empty-again",
      reasoningFrames: 2,
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.outcome.line",
      formatActivityLogProofLine(outcome ?? {}),
    );
    expect(JSON.stringify(sink.events)).not.toContain("Think ");
  });

  // The #3610 pin on the real wire: an empty answer with no reasoning is the model's final word, so
  // it gets no repair and stays the retryable failure it always was.
  it("does not repair an empty live answer that carried no reasoning", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const fetchMock = vi.fn(() => Promise.resolve(plainEmptyAnswer()));
    vi.stubGlobal("fetch", fetchMock);
    const response = mockResponse({ captureBody: true });

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        liveTurnContext(response),
        liveRepairDeps("run-empty-no-repair"),
      ),
    ).toBe(STREAMING);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lineOf(sink.events, "gateway.retry.scheduled")).toBeUndefined();
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "empty-answer",
      runtimeRetry: "allowed",
      repairAttempted: false,
    });
  });
});

// #3873 (F23): the failed turn's reasoning stayed in OpenCode's history and was resent, which grew
// the prompt by about 6,200 tokens and two messages per attempt. Prior reasoning is never resent
// upstream: the sidecar drops the reasoning fields of prior assistant messages and every assistant
// message that carries nothing but reasoning, before the gateway request is built, and records how
// many it dropped as a count.
describe("coding sidecar gateway never resends prior reasoning upstream (#3873 F23)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  const lineOf = (events: readonly ServerLogEvent[], op: string): ServerLogEvent | undefined =>
    events.find((event) => event.op === op);
  const READ_CALL = {
    id: "call-1",
    type: "function",
    function: { name: "keiko_workspace_read", arguments: '{"relativePath":"src/a.ts"}' },
  };
  // OpenCode's history after a failed turn: the reasoning the sidecar forwarded came back as an
  // assistant message that carries nothing else, and earlier assistant messages carry their own.
  const HISTORY: readonly unknown[] = [
    { role: "system", content: "governed prompt" },
    { role: "user", content: "fix the parser" },
    { role: "assistant", content: "", reasoning_content: "private failed-turn reasoning" },
    { role: "user", content: "continue" },
    {
      role: "assistant",
      content: "Reading the file.",
      reasoning_content: "private reasoning beside a tool call",
      tool_calls: [READ_CALL],
    },
    { role: "tool", content: "file body", tool_call_id: "call-1" },
    { role: "assistant", content: null, reasoning: "private second failed-turn reasoning" },
    { role: "user", content: "go on" },
  ];

  it("drops prior reasoning and reasoning-only assistant messages before the gateway request is built", async () => {
    const sink = captureServerLog("info");
    const seen: GatewayRequest[] = [];

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({ model: "coding", messages: HISTORY, tools: v2ModelVisibleTools() }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-history" } }),
        (): ((request: GatewayRequest) => Promise<NormalizedResponse>) =>
          (request: GatewayRequest): Promise<NormalizedResponse> => {
            seen.push(request);
            return Promise.resolve(assistantResponse("azure-coding-model"));
          },
      ),
    );

    expect(result).toMatchObject({ status: 200 });
    expect(seen[0]?.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(seen[0]?.messages[3]).toMatchObject({
      role: "assistant",
      content: "Reading the file.",
      toolCalls: [expect.objectContaining({ id: "call-1" })],
    });
    expect(JSON.stringify(seen[0]?.messages)).not.toContain("private");
    expect(JSON.stringify(seen[0]?.messages)).not.toContain("reasoning");
    const validated = lineOf(sink.events, "coding-sidecar.gateway.request-validated");
    expect(validated?.extra).toMatchObject({
      inputMessageCount: 6,
      droppedReasoningMessageCount: 2,
      toolCallTextMessageCount: 1,
      offeredToolCount: OPENCODE_MODEL_VISIBLE_TOOL_NAMES.length,
    });
    expect(
      expectActivityLogProof(
        "coding-sidecar.gateway.request-validated.line",
        formatActivityLogProofLine(validated ?? {}),
      ),
    ).toMatchObject({ droppedReasoningMessageCount: 2, toolCallTextMessageCount: 1 });
    expect(JSON.stringify(sink.events)).not.toContain("private");
  });

  it("sends neither the reasoning nor a reasoning-only message over the provider wire", async () => {
    resetGatewayInstanceCacheForTests();
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: unknown, init?: RequestInit) => {
        bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
        return Promise.resolve(
          providerSse([
            sseDelta({ role: "assistant", content: "ok" }),
            sseFinish("stop"),
            "data: [DONE]\n\n",
          ]),
        );
      }),
    );
    const response = mockResponse({ captureBody: true });

    await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: HISTORY,
          tools: modelVisibleTools(),
        }),
        res: response.res,
      },
      liveDeps("run-history-wire"),
    );

    expect(bodies).toHaveLength(1);
    const upstream = bodies[0] as { readonly messages?: readonly Record<string, unknown>[] };
    expect(upstream.messages?.map((message) => message.role)).toEqual([
      "system",
      "user",
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    // No assistant message is empty, and none carries a reasoning field of either name.
    expect(
      upstream.messages?.every(
        (message) => !("reasoning_content" in message) && !("reasoning" in message),
      ),
    ).toBe(true);
    expect(JSON.stringify(bodies[0])).not.toContain("private");
  });

  it.each([
    ["an empty string", { content: "" }],
    ["null", { content: null }],
    ["no content field", {}],
    ["whitespace only", { content: " \n\t" }],
    ["an empty text part list", { content: [] }],
    ["empty text parts", { content: [{ type: "text", text: "" }] }],
    ["an empty list of tool calls", { content: "", tool_calls: [] }],
  ] as const)(
    "drops an assistant message whose only payload is reasoning, with %s as its content",
    async (_label, contentFields) => {
      const sink = captureServerLog("info");
      const seen: GatewayRequest[] = [];

      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [
            { role: "user", content: "task" },
            { role: "assistant", ...contentFields, reasoning_content: "private thought" },
            { role: "user", content: "continue" },
          ],
          tools: v2ModelVisibleTools(),
        }),
        runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-history-shapes" } }),
          (): ((request: GatewayRequest) => Promise<NormalizedResponse>) =>
            (request: GatewayRequest): Promise<NormalizedResponse> => {
              seen.push(request);
              return Promise.resolve(assistantResponse("azure-coding-model"));
            },
        ),
      );

      expect(result).toMatchObject({ status: 200 });
      expect(seen[0]?.messages.map((message) => message.role)).toEqual(["user", "user"]);
      expect(lineOf(sink.events, "coding-sidecar.gateway.request-validated")?.extra).toMatchObject({
        inputMessageCount: 2,
        droppedReasoningMessageCount: 1,
      });
    },
  );

  it.each([
    ["answer text", { content: "Done." }],
    ["a tool call", { content: "", tool_calls: [READ_CALL] }],
    ["a null content and a tool call", { content: null, tool_calls: [READ_CALL] }],
  ] as const)(
    "keeps an assistant message that carries %s beside its reasoning, without the reasoning",
    async (_label, payload) => {
      const sink = captureServerLog("info");
      const seen: GatewayRequest[] = [];
      const messages: unknown[] = [
        { role: "user", content: "task" },
        { role: "assistant", ...payload, reasoning_content: "private thought" },
      ];
      if ("tool_calls" in payload)
        messages.push({ role: "tool", content: "file body", tool_call_id: "call-1" });
      messages.push({ role: "user", content: "continue" });

      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({ model: "coding", messages, tools: v2ModelVisibleTools() }),
        runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-history-kept" } }),
          (): ((request: GatewayRequest) => Promise<NormalizedResponse>) =>
            (request: GatewayRequest): Promise<NormalizedResponse> => {
              seen.push(request);
              return Promise.resolve(assistantResponse("azure-coding-model"));
            },
        ),
      );

      expect(result).toMatchObject({ status: 200 });
      expect(seen[0]?.messages).toHaveLength(messages.length);
      expect(seen[0]?.messages[1]?.role).toBe("assistant");
      expect(JSON.stringify(seen[0]?.messages)).not.toContain("private");
      expect(lineOf(sink.events, "coding-sidecar.gateway.request-validated")?.extra).toMatchObject({
        droppedReasoningMessageCount: 0,
      });
    },
  );

  // A message that carries nothing at all is not a reasoning-only message: it was never dropped and
  // stays exactly as before, so the drop is no wider than the rule it implements.
  it("keeps an assistant message that carries nothing at all, as before", async () => {
    const seen: GatewayRequest[] = [];

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [
          { role: "user", content: "task" },
          { role: "assistant", content: "" },
          { role: "user", content: "continue" },
        ],
        tools: v2ModelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-history-empty" } }),
        (): ((request: GatewayRequest) => Promise<NormalizedResponse>) =>
          (request: GatewayRequest): Promise<NormalizedResponse> => {
            seen.push(request);
            return Promise.resolve(assistantResponse("azure-coding-model"));
          },
      ),
    );

    expect(result).toMatchObject({ status: 200 });
    expect(seen[0]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  });

  it("does not take a reasoning field on another role for a message to drop", async () => {
    const seen: GatewayRequest[] = [];

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [
          { role: "user", content: "task", reasoning_content: "private user-side field" },
          { role: "tool", content: "", tool_call_id: "call-x", reasoning_content: "private" },
        ],
        tools: v2ModelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-history-roles" } }),
        (): ((request: GatewayRequest) => Promise<NormalizedResponse>) =>
          (request: GatewayRequest): Promise<NormalizedResponse> => {
            seen.push(request);
            return Promise.resolve(assistantResponse("azure-coding-model"));
          },
      ),
    );

    expect(result).toMatchObject({ status: 200 });
    expect(seen[0]?.messages.map((message) => message.role)).toEqual(["user", "tool"]);
    expect(JSON.stringify(seen[0]?.messages)).not.toContain("private");
  });

  it("refuses a history that was nothing but reasoning-only messages as an empty one", async () => {
    const sink = captureServerLog("info");

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "assistant", content: "", reasoning_content: "private thought" }],
        tools: v2ModelVisibleTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-history-nothing" } }),
        (): (() => Promise<NormalizedResponse>) => (): Promise<NormalizedResponse> =>
          Promise.reject(new Error("the gateway must not be reached")),
      ),
    );

    expect(result).toMatchObject({ status: 400 });
    expect(lineOf(sink.events, "coding-sidecar.gateway.rejected")?.extra).toMatchObject({
      reason: "body-empty-messages",
    });
    expect(JSON.stringify(sink.events)).not.toContain("private");
  });
});

// #3873 review: while the gateway rides out a provider outage the turn waits silently, and the
// Workbench's run status read "Waiting for the model" for the whole window. The route hands every
// model call an observer of the gateway's retry loop; the first retry of an unavailable provider is
// published to the run's event replay as `model-gateway-retrying`, and the answer that ends the
// outage as `model-gateway-recovered`. Each publication leaves a body-free line on the Activity Log.
describe("coding sidecar gateway retry facts (#3873 review)", () => {
  afterEach(resetServerLogger);

  const runningOrchestrator = {
    getSnapshot: () => ({ state: "running", revision: 4 }),
  } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
  const retrySurfaced = (events: readonly ServerLogEvent[]): readonly ServerLogEvent[] =>
    events.filter((event) => event.op === "coding-sidecar.gateway.retry-surfaced");
  const SCHEDULED = { kind: "scheduled", attempt: 1, retryPolicy: "outage-window" } as const;
  const ANSWERED = { kind: "settled", outcome: "answered" } as const;

  function replayedFacts(hub: CodingRuntimeEventHub, runId: string): readonly unknown[] {
    const replay = hub.replay(runId);
    return replay.ok
      ? replay.events.map((event) =>
          event.kind === "runtime-event" ? event.eventKind : event.kind,
        )
      : [];
  }

  // A streamed turn whose gateway call tells the observer what the real retry loop tells it. A step
  // that is a function runs between the notices, as another frame of the run does in real time.
  function streamingDeps(
    runId: string,
    hub: CodingRuntimeEventHub,
    steps: readonly (GatewayRetryNotice | (() => void))[],
    orchestrator: UiHandlerDeps["codingRuntimeOrchestrator"] = runningOrchestrator,
    ending: "answer" | "failure" = "answer",
  ): UiHandlerDeps {
    return {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): ((request: GatewayCallRequest) => AsyncIterable<GatewayStreamChunk>) =>
          async function* (request): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            for (const step of steps) {
              if (typeof step === "function") step();
              else request.retryObserver?.(step);
            }
            if (ending === "failure") throw new TransportError("provider down");
            yield { type: "delta", token: "answer" };
            yield { type: "done", response: assistantResponse("azure-coding-model") };
          },
      ),
      codingRuntimeEventHub: hub,
      codingRuntimeOrchestrator: orchestrator,
    };
  }

  function streamedContext(content: string): RouteContext {
    return {
      ...authenticatedContext({
        model: "coding",
        stream: true,
        messages: [{ role: "user", content }],
        tools: modelVisibleTools(),
      }),
      res: mockResponse({ captureBody: true }).res,
    };
  }

  it("publishes one retrying frame per outage and a recovered frame once the call is answered", async () => {
    const sink = captureServerLog("info");
    const hub = new CodingRuntimeEventHub();
    const deps = streamingDeps("run-retry-streamed", hub, [
      SCHEDULED,
      { ...SCHEDULED, attempt: 2 },
      { ...SCHEDULED, attempt: 3 },
      ANSWERED,
    ]);

    expect(
      await handleCodingSidecarGatewayChatCompletions(streamedContext("ride out an outage"), deps),
    ).toBe(STREAMING);

    expect(replayedFacts(hub, "run-retry-streamed")).toEqual([
      "model-gateway-retrying",
      "model-gateway-recovered",
    ]);
    const lines = retrySurfaced(sink.events);
    expect(lines.map((line) => line.extra)).toEqual([
      expect.objectContaining({
        runId: "run-retry-streamed",
        revision: 4,
        state: "running",
        fact: "retrying",
        attempt: 1,
        retryPolicy: "outage-window",
        published: true,
        publicationReason: "published",
        completeness: "complete",
        loss: "none",
      }),
      expect.objectContaining({
        runId: "run-retry-streamed",
        fact: "recovered",
        published: true,
        publicationReason: "published",
      }),
    ]);
    expect(lines[1]?.extra).not.toHaveProperty("attempt");
    expect(lines[1]?.extra).not.toHaveProperty("retryPolicy");
    expect(lines[0]?.correlationId).toBe("run-retry-streamed");
    expect(
      expectActivityLogProof(
        "coding-sidecar.gateway.retry-surfaced.emitted-line",
        formatActivityLogProofLine(lines[0] ?? {}),
      ),
    ).toMatchObject({ fact: "retrying", attempt: 1, published: true });
  });

  // The whole path, with nothing replaced between the route and the provider: a coding turn's real
  // gateway call meets an overloaded provider, rides it out under the outage policy, and the run's
  // replay says so while it happens and when it ends.
  it("surfaces the real retry loop of a gateway call that meets an overloaded provider", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const hub = new CodingRuntimeEventHub();
    let providerCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => {
        providerCalls += 1;
        if (providerCalls <= 2) {
          return Promise.resolve(new Response("overloaded", { status: 503 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: "chatcmpl-retry",
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "done" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    try {
      const runtimeConfig = probeVerifiedGatewayConfig(
        configValue(provider({ maxRetries: 3, retryBaseDelayMs: 1 }), capability()),
      );
      const deps = {
        ...runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-retry-real" } })),
        gatewayConfig: runtimeConfig,
        codingRuntimeEventHub: hub,
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;

      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "ride out the overload" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );

      expect(result).toMatchObject({ status: 200 });
      expect(providerCalls).toBe(3);
      expect(replayedFacts(hub, "run-retry-real")).toEqual([
        "model-gateway-retrying",
        "model-gateway-recovered",
      ]);
      expect(retrySurfaced(sink.events)[0]?.extra).toMatchObject({
        fact: "retrying",
        attempt: 1,
        retryPolicy: "outage-window",
      });
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  // One retry, two numbers, on purpose (review thread 6pydYN), through the whole path: an answer that
  // spent its output budget gets the gateway's one steered repair, and the retry that follows an
  // overloaded provider after it is scheduled as attempt 2 on the gateway's own ladder, which counts
  // the repair, while the line surfaced to the run names it as the retry that follows provider
  // attempt 1. Both lines join on the run's correlation id, so the difference is read, not guessed.
  it("numbers a retry by its provider attempt on the surfaced line, apart from the scheduled line's ladder", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const hub = new CodingRuntimeEventHub();
    const answers: readonly Response[] = [
      new Response(
        JSON.stringify({
          id: "chatcmpl-exhausted",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
      new Response("overloaded", { status: 503 }),
      new Response(
        JSON.stringify({
          id: "chatcmpl-answered",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ];
    let providerCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => {
        const answer = answers[providerCalls];
        providerCalls += 1;
        return Promise.resolve(answer ?? new Response("unexpected", { status: 500 }));
      }),
    );
    try {
      const deps = {
        ...runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-retry-numbers" } })),
        gatewayConfig: probeVerifiedGatewayConfig(
          configValue(provider({ maxRetries: 3, retryBaseDelayMs: 1 }), capability()),
        ),
        codingRuntimeEventHub: hub,
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;

      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            messages: [{ role: "user", content: "repair, then ride out the overload" }],
            tools: modelVisibleTools(),
          }),
          correlationId: "corr-retry-numbers",
        },
        deps,
      );

      expect(result).toMatchObject({ status: 200 });
      expect(providerCalls).toBe(3);
      const scheduled = sink.events.filter((event) => event.op === "gateway.retry.scheduled");
      expect(scheduled.map((line) => [line.extra?.reason, line.extra?.attempt])).toEqual([
        ["output-exhausted-repair", 1],
        ["retryable-error", 2],
      ]);
      const [retrying] = retrySurfaced(sink.events);
      expect(retrying?.extra).toMatchObject({ fact: "retrying", attempt: 1 });
      expect(scheduled.map((line) => line.correlationId)).toEqual([
        "corr-retry-numbers",
        "corr-retry-numbers",
      ]);
      expect(retrying?.correlationId).toBe("corr-retry-numbers");
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  it("surfaces the retry of a buffered turn the same way", async () => {
    const sink = captureServerLog("info");
    const hub = new CodingRuntimeEventHub();
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-retry-buffered" } }),
        (): ((request: GatewayCallRequest) => Promise<NormalizedResponse>) => (request) => {
          request.retryObserver?.(SCHEDULED);
          request.retryObserver?.(ANSWERED);
          return Promise.resolve(assistantResponse("azure-coding-model"));
        },
      ),
      codingRuntimeEventHub: hub,
      codingRuntimeOrchestrator: runningOrchestrator,
    } as UiHandlerDeps;

    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "ride out an outage" }],
        tools: modelVisibleTools(),
      }),
      deps,
    );

    expect(result).toMatchObject({ status: 200 });
    expect(replayedFacts(hub, "run-retry-buffered")).toEqual([
      "model-gateway-retrying",
      "model-gateway-recovered",
    ]);
    expect(retrySurfaced(sink.events)).toHaveLength(2);
  });

  // A call that gives up publishes no recovery: its turn failure follows the retrying frame, and the
  // status the operator reads ends on the failure.
  it("publishes no recovered frame for a call that failed after its retries", async () => {
    const hub = new CodingRuntimeEventHub();
    const deps = streamingDeps(
      "run-retry-failed",
      hub,
      [SCHEDULED, { kind: "settled", outcome: "failed" }],
      runningOrchestrator,
      "failure",
    );

    await handleCodingSidecarGatewayChatCompletions(streamedContext("give up"), deps);

    expect(replayedFacts(hub, "run-retry-failed")).toEqual([
      "model-gateway-retrying",
      "failure-redacted",
    ]);
  });

  // PR #3876 review: a call that queues behind an open breaker, a saturated probe or a provider
  // cooldown before its first attempt follows no failed attempt, so only the gateway's admission
  // wait can tell the Workbench that the gateway is the reason it is waiting.
  describe("a call whose admission waits", () => {
    const WAITING = {
      kind: "admission-wait",
      reason: "circuit-cooldown",
      retryPolicy: "outage-window",
    } as const;

    it("publishes one retrying frame for the wait and a recovered frame once the call is answered", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const deps = streamingDeps("run-wait-streamed", hub, [WAITING, ANSWERED]);

      expect(
        await handleCodingSidecarGatewayChatCompletions(streamedContext("queue behind"), deps),
      ).toBe(STREAMING);

      expect(replayedFacts(hub, "run-wait-streamed")).toEqual([
        "model-gateway-retrying",
        "model-gateway-recovered",
      ]);
      const lines = retrySurfaced(sink.events);
      expect(lines.map((line) => line.extra)).toEqual([
        expect.objectContaining({
          runId: "run-wait-streamed",
          revision: 4,
          state: "running",
          fact: "retrying",
          waitReason: "circuit-cooldown",
          retryPolicy: "outage-window",
          published: true,
          publicationReason: "published",
          completeness: "complete",
          loss: "none",
        }),
        expect.objectContaining({ fact: "recovered", published: true }),
      ]);
      expect(lines[0]?.extra).not.toHaveProperty("attempt");
      expect(lines[1]?.extra).not.toHaveProperty("waitReason");
      expect(lines[1]?.extra).not.toHaveProperty("retryPolicy");
      expect(lines[0]?.correlationId).toBe("run-wait-streamed");
    });

    it.each(["provider-cooldown", "circuit-cooldown", "probe-saturated"] as const)(
      "records the %s that held it on a line the log's own proof accepts",
      async (reason) => {
        const sink = captureServerLog("info");
        const hub = new CodingRuntimeEventHub();
        const deps = streamingDeps(`run-wait-${reason}`, hub, [{ ...WAITING, reason }, ANSWERED]);

        await handleCodingSidecarGatewayChatCompletions(streamedContext("held"), deps);

        const [line] = retrySurfaced(sink.events);
        expect(
          expectActivityLogProof(
            "coding-sidecar.gateway.retry-surfaced.emitted-line",
            formatActivityLogProofLine(line ?? {}),
          ),
        ).toMatchObject({
          fact: "retrying",
          waitReason: reason,
          retryPolicy: "outage-window",
          published: true,
        });
      },
    );

    it("surfaces the wait of a buffered turn the same way", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-wait-buffered" } }),
          (): ((request: GatewayCallRequest) => Promise<NormalizedResponse>) => (request) => {
            request.retryObserver?.(WAITING);
            request.retryObserver?.(ANSWERED);
            return Promise.resolve(assistantResponse("azure-coding-model"));
          },
        ),
        codingRuntimeEventHub: hub,
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;

      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "queue behind" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );

      expect(result).toMatchObject({ status: 200 });
      expect(replayedFacts(hub, "run-wait-buffered")).toEqual([
        "model-gateway-retrying",
        "model-gateway-recovered",
      ]);
      expect(retrySurfaced(sink.events)[0]?.extra).toMatchObject({
        fact: "retrying",
        waitReason: "circuit-cooldown",
      });
    });

    // One outage of a call is one frame, whether it began with a wait or with a failed attempt and
    // however many waits and retries follow: the first notice decides what the line says.
    it("publishes one frame for an outage that mixes waits and retries, and names the first cause", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const deps = streamingDeps("run-wait-mixed", hub, [WAITING, SCHEDULED, WAITING, ANSWERED]);

      await handleCodingSidecarGatewayChatCompletions(streamedContext("mixed"), deps);

      expect(replayedFacts(hub, "run-wait-mixed")).toEqual([
        "model-gateway-retrying",
        "model-gateway-recovered",
      ]);
      const [retrying] = retrySurfaced(sink.events);
      expect(retrying?.extra).toMatchObject({ fact: "retrying", waitReason: "circuit-cooldown" });
      expect(retrying?.extra).not.toHaveProperty("attempt");
    });

    it("names a failed attempt, not a wait, when the retry came first", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const deps = streamingDeps("run-retry-then-wait", hub, [SCHEDULED, WAITING, ANSWERED]);

      await handleCodingSidecarGatewayChatCompletions(streamedContext("retry first"), deps);

      const [retrying] = retrySurfaced(sink.events);
      expect(retrying?.extra).toMatchObject({ fact: "retrying", attempt: 1 });
      expect(retrying?.extra).not.toHaveProperty("waitReason");
    });

    // A call the window refused publishes no recovery: its turn failure follows the retrying frame,
    // and the status the operator reads ends on the failure.
    it("publishes no recovered frame for a call that failed after its wait", async () => {
      const hub = new CodingRuntimeEventHub();
      const deps = streamingDeps(
        "run-wait-failed",
        hub,
        [WAITING, { kind: "settled", outcome: "failed" }],
        runningOrchestrator,
        "failure",
      );

      await handleCodingSidecarGatewayChatCompletions(streamedContext("refused"), deps);

      expect(replayedFacts(hub, "run-wait-failed")).toEqual([
        "model-gateway-retrying",
        "failure-redacted",
      ]);
    });

    // The observer runs inside the gateway's wait: a publication that threw is recorded on the
    // operator diagnostic, never raised into the call, and the next wait surfaces the fact again.
    it("surfaces the wait again when the first publication threw", async () => {
      const sink = captureServerLog("info");
      const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
      const hub = new CodingRuntimeEventHub();
      const publish = hub.publishModelGatewayFact.bind(hub);
      vi.spyOn(hub, "publishModelGatewayFact")
        .mockImplementationOnce(() => {
          throw new Error("hub exploded");
        })
        .mockImplementation(publish);
      const deps = {
        ...streamingDeps("run-wait-twice", hub, [WAITING, WAITING, ANSWERED]),
        diagnostics,
      } as UiHandlerDeps;

      await handleCodingSidecarGatewayChatCompletions(streamedContext("again"), deps);

      expect(retrySurfaced(sink.events).map((line) => line.extra?.fact)).toEqual([
        "retrying",
        "recovered",
      ]);
      expect(
        diagnostics.record.mock.calls.filter(
          ([entry]) => entry.source === "coding-sidecar-gateway.retry-observer",
        ),
      ).toHaveLength(1);
    });
  });

  // PR #3876 review: the Workbench names the gateway phase only while the retrying fact is the NEWEST
  // frame of the run's replay. A frame that follows the fact ends the phase on the client although the
  // call keeps retrying, and a call that ended with neither an answer nor a failure frame of its own
  // (the run cancelled it) left the fact standing while the model visibly generated again.
  describe("a retrying fact the run's replay no longer shows", () => {
    const FAILED = { kind: "settled", outcome: "failed" } as const;
    const lineSummary = (events: readonly ServerLogEvent[]): readonly unknown[] =>
      retrySurfaced(events).map((line) => [line.extra?.fact, line.extra?.attempt]);
    // Another frame of the run, as a pause, a mode change or a research revoke publishes it.
    const supersede =
      (hub: CodingRuntimeEventHub, runId: string): (() => void) =>
      (): void => {
        hub.publish({ schemaVersion: "1", kind: "status", runId, state: "running", revision: 5 });
      };

    it("publishes the fact again once a later frame superseded it, and not while it is the newest", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const runId = "run-retry-superseded";
      const deps = streamingDeps(runId, hub, [
        SCHEDULED,
        { ...SCHEDULED, attempt: 2 },
        supersede(hub, runId),
        { ...SCHEDULED, attempt: 3 },
        { ...SCHEDULED, attempt: 4 },
        ANSWERED,
      ]);

      await handleCodingSidecarGatewayChatCompletions(streamedContext("superseded"), deps);

      expect(replayedFacts(hub, runId)).toEqual([
        "model-gateway-retrying",
        "status",
        "model-gateway-retrying",
        "model-gateway-recovered",
      ]);
      expect(lineSummary(sink.events)).toEqual([
        ["retrying", 1],
        ["retrying", 3],
        ["recovered", undefined],
      ]);
    });

    it("publishes the fact again after the replay refused its first publication", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const publish = hub.publishModelGatewayFact.bind(hub);
      vi.spyOn(hub, "publishModelGatewayFact")
        .mockReturnValueOnce({ ok: false, reason: "capacity-pressure" })
        .mockImplementation(publish);
      const deps = streamingDeps("run-retry-refused", hub, [
        SCHEDULED,
        { ...SCHEDULED, attempt: 2 },
        ANSWERED,
      ]);

      await handleCodingSidecarGatewayChatCompletions(streamedContext("refused first"), deps);

      expect(replayedFacts(hub, "run-retry-refused")).toEqual([
        "model-gateway-retrying",
        "model-gateway-recovered",
      ]);
      expect(
        retrySurfaced(sink.events).map((line) => [
          line.extra?.fact,
          line.extra?.published,
          line.extra?.publicationReason,
          line.extra?.attempt,
        ]),
      ).toEqual([
        ["retrying", false, "capacity-pressure", 1],
        ["retrying", true, "published", 2],
        ["recovered", true, "published", undefined],
      ]);
    });

    // A fact the replay never took has nothing to recover from: an answer must not publish a
    // `recovered` frame that follows no `retrying` one.
    it("publishes no recovery for a call whose retrying fact the replay refused every time", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      vi.spyOn(hub, "publishModelGatewayFact").mockReturnValue({
        ok: false,
        reason: "capacity-pressure",
      });
      const deps = streamingDeps("run-retry-never-shown", hub, [
        SCHEDULED,
        { ...SCHEDULED, attempt: 2 },
        ANSWERED,
      ]);

      await handleCodingSidecarGatewayChatCompletions(streamedContext("never shown"), deps);

      expect(replayedFacts(hub, "run-retry-never-shown")).toEqual([]);
      expect(lineSummary(sink.events)).toEqual([
        ["retrying", 1],
        ["retrying", 2],
      ]);
    });

    // The gateway's own end of a cancelled call: the observer hears the call fail, then the call
    // throws. Buffered and streamed turns end the same way. `started` settles once the call waits
    // for its cancellation, which is when a test may end it.
    function cancellableDeps(
      runId: string,
      hub: CodingRuntimeEventHub,
      announced: readonly GatewayRetryNotice[] = [SCHEDULED],
    ): { readonly deps: UiHandlerDeps; readonly started: Promise<void> } {
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const held = (request: GatewayCallRequest): Promise<unknown> =>
        new Promise((_resolve, reject) => {
          for (const notice of announced) request.retryObserver?.(notice);
          request.cancellationSignal?.addEventListener(
            "abort",
            () => {
              request.retryObserver?.(FAILED);
              reject(new CancelledError("request cancelled during retry backoff"));
            },
            { once: true },
          );
          markStarted();
        });
      const deps = {
        ...runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId } }),
          (): ((request: GatewayCallRequest) => Promise<NormalizedResponse>) => async (request) => {
            await held(request);
            return assistantResponse("azure-coding-model");
          },
          createOpenCodeGatewayReadinessRegistry(),
          (): ((request: GatewayCallRequest) => AsyncIterable<GatewayStreamChunk>) =>
            async function* (request): AsyncGenerator<GatewayStreamChunk> {
              await held(request);
              yield* [] as GatewayStreamChunk[];
            },
        ),
        codingRuntimeEventHub: hub,
        codingRuntimeOrchestrator: runningOrchestrator,
      } as UiHandlerDeps;
      return { deps, started };
    }

    function cancellableContext(shape: "buffered" | "streamed"): RouteContext {
      return shape === "streamed"
        ? streamedContext("cancel the retry")
        : authenticatedContext({
            model: "coding",
            messages: [{ role: "user", content: "cancel the retry" }],
            tools: modelVisibleTools(),
          });
    }

    it.each(["buffered", "streamed"] as const)(
      "closes the retrying fact of a %s call the run cancelled, so a later call adds nothing to it",
      async (shape) => {
        const sink = captureServerLog("info");
        const hub = new CodingRuntimeEventHub();
        const runId = `run-retry-cancelled-${shape}`;
        const context = cancellableContext(shape);
        const { deps, started } = cancellableDeps(runId, hub);
        const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
        await started;
        expect(replayedFacts(hub, runId)).toEqual(["model-gateway-retrying"]);

        context.res.emit("close");
        await pending;

        expect(replayedFacts(hub, runId)).toEqual([
          "model-gateway-retrying",
          "model-gateway-retry-stopped",
        ]);
        expect(hub.modelGatewayRetrying(runId)).toBe(false);
        const lines = retrySurfaced(sink.events);
        expect(lines.map((line) => line.extra?.fact)).toEqual(["retrying", "retry-stopped"]);
        expect(lines[1]?.extra).toMatchObject({
          runId,
          revision: 4,
          state: "running",
          published: true,
          publicationReason: "published",
        });
        for (const absent of ["attempt", "waitReason", "retryPolicy"]) {
          expect(lines[1]?.extra).not.toHaveProperty(absent);
        }
        expect(lines[1]?.correlationId).toBe(runId);
        expect(
          expectActivityLogProof(
            "coding-sidecar.gateway.retry-surfaced.emitted-line",
            formatActivityLogProofLine(lines[1] ?? {}),
          ),
        ).toMatchObject({ fact: "retry-stopped", published: true });

        // The next call answers on its first attempt, as it will once the breaker admits again.
        await handleCodingSidecarGatewayChatCompletions(
          streamedContext("answers at once"),
          streamingDeps(runId, hub, []),
        );
        expect(replayedFacts(hub, runId)).toEqual([
          "model-gateway-retrying",
          "model-gateway-retry-stopped",
        ]);
      },
    );

    it("closes the fact of a call cancelled while its admission waited, as it does a retried call", async () => {
      const hub = new CodingRuntimeEventHub();
      const runId = "run-wait-cancelled";
      const context = cancellableContext("streamed");
      const { deps, started } = cancellableDeps(runId, hub, [
        { kind: "admission-wait", reason: "probe-saturated", retryPolicy: "outage-window" },
      ]);
      const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
      await started;
      expect(replayedFacts(hub, runId)).toEqual(["model-gateway-retrying"]);

      context.res.emit("close");
      await pending;

      expect(replayedFacts(hub, runId)).toEqual([
        "model-gateway-retrying",
        "model-gateway-retry-stopped",
      ]);
    });

    it("publishes no closing fact for a cancelled call the Workbench was never told about", async () => {
      const hub = new CodingRuntimeEventHub();
      const sink = captureServerLog("info");
      const context = cancellableContext("buffered");
      const { deps, started } = cancellableDeps("run-quiet-cancel", hub, []);
      const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
      await started;

      context.res.emit("close");
      await pending;

      expect(replayedFacts(hub, "run-quiet-cancel")).toEqual([]);
      expect(retrySurfaced(sink.events)).toEqual([]);
    });

    // A call that failed for good leaves its turn-failure frame as the newest one: nothing is left
    // open for the route to close.
    it("closes nothing for a call that failed for good, whose turn-failure frame follows", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const deps = streamingDeps(
        "run-failed-for-good",
        hub,
        [SCHEDULED, FAILED],
        undefined,
        "failure",
      );

      await handleCodingSidecarGatewayChatCompletions(streamedContext("give up"), deps);

      expect(replayedFacts(hub, "run-failed-for-good")).toEqual([
        "model-gateway-retrying",
        "failure-redacted",
      ]);
      expect(lineSummary(sink.events)).toEqual([["retrying", 1]]);
    });

    it("records a closing fact the replay refused as a warning and never fails the call", async () => {
      const sink = captureServerLog("info");
      const hub = new CodingRuntimeEventHub();
      const runId = "run-retry-stop-refused";
      const publish = hub.publishModelGatewayFact.bind(hub);
      vi.spyOn(hub, "publishModelGatewayFact").mockImplementation(
        (id, state, revision, eventKind) =>
          eventKind === "model-gateway-retry-stopped"
            ? { ok: false, reason: "capacity-pressure" }
            : publish(id, state, revision, eventKind),
      );
      const context = cancellableContext("buffered");
      const { deps, started } = cancellableDeps(runId, hub);
      const pending = handleCodingSidecarGatewayChatCompletions(context, deps);
      await started;
      expect(replayedFacts(hub, runId)).toEqual(["model-gateway-retrying"]);

      context.res.emit("close");
      await expect(pending).resolves.toMatchObject({ status: 503 });

      const stopped = retrySurfaced(sink.events).at(-1);
      expect(stopped).toMatchObject({ level: "warn", errorKind: "unavailable" });
      expect(stopped?.extra).toMatchObject({
        fact: "retry-stopped",
        published: false,
        publicationReason: "capacity-pressure",
      });
    });
  });

  it("surfaces a second outage of a later call, which has its own observer", async () => {
    const hub = new CodingRuntimeEventHub();
    for (const content of ["first outage", "second outage"]) {
      const deps = streamingDeps("run-retry-twice", hub, [SCHEDULED, ANSWERED]);
      await handleCodingSidecarGatewayChatCompletions(streamedContext(content), deps);
    }
    expect(replayedFacts(hub, "run-retry-twice")).toEqual([
      "model-gateway-retrying",
      "model-gateway-recovered",
      "model-gateway-retrying",
      "model-gateway-recovered",
    ]);
  });

  it.each([
    { label: "has stopped", state: "stopping" as const },
    { label: "is unknown to the orchestrator", state: undefined },
  ])("surfaces nothing for a run that $label", async ({ state }) => {
    const sink = captureServerLog("info");
    const hub = new CodingRuntimeEventHub();
    const orchestrator = {
      getSnapshot: (): { readonly state: string; readonly revision: number } | undefined =>
        state === undefined ? undefined : { state, revision: 4 },
    } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
    const deps = streamingDeps("run-retry-not-live", hub, [SCHEDULED, ANSWERED], orchestrator);

    await handleCodingSidecarGatewayChatCompletions(streamedContext("not live"), deps);

    expect(replayedFacts(hub, "run-retry-not-live")).toEqual([]);
    expect(retrySurfaced(sink.events)).toEqual([]);
  });

  it("records a publication the replay refused as a warning and never fails the turn", async () => {
    const sink = captureServerLog("info");
    const hub = new CodingRuntimeEventHub();
    hub.publish({
      schemaVersion: "1",
      kind: "runtime-event",
      runId: "run-retry-settled",
      state: "succeeded",
      revision: 9,
      eventKind: "runtime-stopped",
    });
    const deps = streamingDeps("run-retry-settled", hub, [SCHEDULED]);

    expect(await handleCodingSidecarGatewayChatCompletions(streamedContext("settled"), deps)).toBe(
      STREAMING,
    );

    const [line] = retrySurfaced(sink.events);
    expect(line?.level).toBe("warn");
    expect(line?.errorKind).toBe("unavailable");
    expect(line?.extra).toMatchObject({
      fact: "retrying",
      published: false,
      publicationReason: "terminal-run",
    });
  });

  it("records an unavailable event hub as a refused publication", async () => {
    const sink = captureServerLog("info");
    const { codingRuntimeEventHub: _hub, ...withoutHub } = streamingDeps(
      "run-retry-no-hub",
      new CodingRuntimeEventHub(),
      [SCHEDULED],
    );

    await handleCodingSidecarGatewayChatCompletions(streamedContext("no hub"), withoutHub);

    expect(retrySurfaced(sink.events)[0]?.extra).toMatchObject({
      published: false,
      publicationReason: "event-hub-unavailable",
    });
  });

  // The observer runs inside the gateway's retry loop: a failure to surface the fact is recorded on
  // the operator diagnostic, never raised into the model call.
  it("records a failing publication on the operator diagnostic instead of raising it", async () => {
    const diagnostics = { record: vi.fn<(record: ServerDiagnosticRecord) => void>() };
    const hub = new CodingRuntimeEventHub();
    vi.spyOn(hub, "publishModelGatewayFact").mockImplementation(() => {
      throw new Error("hub exploded with key sk-ABCDEFGHIJKLMNOPQRSTUV");
    });
    // A retry whose fact never reached the replay is surfaced again by the next retry, and an
    // answer that follows it has no retrying fact to recover from.
    const deps = {
      ...streamingDeps("run-retry-throws", hub, [
        SCHEDULED,
        { ...SCHEDULED, attempt: 2 },
        ANSWERED,
      ]),
      diagnostics,
    };

    expect(
      await handleCodingSidecarGatewayChatCompletions(
        streamedContext("throws"),
        deps as UiHandlerDeps,
      ),
    ).toBe(STREAMING);

    const records = diagnostics.record.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.source === "coding-sidecar-gateway.retry-observer");
    expect(records).toHaveLength(2);
    expect(records[0]?.correlationId).toBe("run-retry-throws");
    expect(JSON.stringify(records)).not.toContain("sk-ABCDEFGHIJKLMNOPQRSTUV");
    expect(JSON.stringify(records)).not.toContain("exploded");
  });
});

function nativeCodeModeRequestTools(): ModelVisibleRequestTool[] {
  const fixture = JSON.parse(
    readFileSync(
      new URL(
        "./coding-runtime/opencodeToolSchemas.opencode-2.0.10-codemode.fixture.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    readonly tools: readonly {
      readonly name: string;
      readonly parameters: Readonly<Record<string, unknown>>;
    }[];
  };
  return modelVisibleTools(fixture.tools);
}

it.each([false, true])(
  "admits direct readiness without shell and rejects an unexpected shell before forwarding (MCP %s)",
  async (withMcp) => {
    const runId = "run-without-shell";
    const readiness = createOpenCodeGatewayReadinessRegistry("direct");
    expect(readiness.bindWindowsShell).toBeUndefined();
    const mcp = modelVisibleTools([{ name: "docs_lookup", parameters: { type: "object" } }]);
    if (withMcp) readiness.bindMappedMcpTools?.(runId, [["docs_lookup"]]);
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId } }),
      () => chat,
      readiness,
    );
    const tools = [...modelVisibleTools(), ...(withMcp ? mcp : [])];
    const pending = readiness.waitForObservedRequest(runId, new AbortController().signal);
    const send = (content: string): Promise<RouteResult | typeof STREAMING> =>
      handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({ model: "coding", messages: [{ role: "user", content }], tools }),
        deps,
      );
    expect(await send(OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({ status: 200 });
    expect(await pending).toBe(true);
    tools.push(...modelVisibleTools(PINNED_NATIVE_TOOLS.filter(({ name }) => name === "shell")));
    expect(await send("continue")).toMatchObject({ status: 403 });
    expect(chat).not.toHaveBeenCalled();
  },
);

describe("direct Windows Workbench shell contract when enabled", () => {
  beforeEach(() => {
    const offer = vi.spyOn(agents, "windowsWorkbenchShellEnabled").mockReturnValue(true);
    return (): void => {
      offer.mockRestore();
    };
  });

  const RUN = "run-with-windows-shell";
  const SHELL = modelVisibleTools(PINNED_NATIVE_TOOLS.filter(({ name }) => name === "shell"));
  const MCP = modelVisibleTools([{ name: "docs_lookup", parameters: { type: "object" } }]);
  const send = (
    deps: UiHandlerDeps,
    tools: ModelVisibleRequestTool[],
    content = "continue",
  ): Promise<RouteResult | typeof STREAMING> =>
    handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({ model: "coding", messages: [{ role: "user", content }], tools }),
      deps,
    );

  it("sends the pinned shell, selected MCP and entire mapped catalog through the provider adapter", async () => {
    resetGatewayInstanceCacheForTests();
    const readiness = createOpenCodeGatewayReadinessRegistry();
    readiness.bindWindowsShell?.(RUN);
    readiness.bindMappedMcpTools?.(RUN, [["docs_lookup"]]);
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: RUN } }),
      undefined,
      readiness,
    );
    const tools = [...modelVisibleTools(), ...SHELL, ...MCP];
    const sent: ModelVisibleRequestTool[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (typeof init?.body !== "string")
          throw new TypeError("Expected serialized provider request");
        sent.push((JSON.parse(init.body) as { tools: ModelVisibleRequestTool[] }).tools);
        return Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    try {
      const partial = readiness.waitForObservedRequest(RUN, new AbortController().signal);
      expect(
        await send(deps, [...modelVisibleTools(), ...SHELL], OPENCODE_RUNTIME_READINESS_PROMPT),
      ).toMatchObject({ status: 403 });
      expect(await partial).toBe(false);
      const full = readiness.waitForObservedRequest(RUN, new AbortController().signal);
      expect(await send(deps, tools, OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({
        status: 200,
      });
      expect(await full).toBe(true);
      expect(sent).toHaveLength(0);
      expect(await send(deps, tools)).toMatchObject({ status: 200 });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.map((tool) => tool.function.name).sort()).toEqual(
        [...OPENCODE_MODEL_VISIBLE_TOOL_NAMES, "shell", "docs_lookup"].sort(),
      );
      expect(sent[0]?.find((tool) => tool.function.name === "shell")?.function.parameters).toEqual(
        SHELL[0]?.function.parameters,
      );
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  it.each([false, true])(
    "requires a shell for the armed Windows Build challenge with MCP %s",
    async (withMcp) => {
      const sink = captureServerLog("warn");
      const readiness = createOpenCodeGatewayReadinessRegistry();
      readiness.bindWindowsShell?.(RUN);
      if (withMcp) readiness.bindMappedMcpTools?.(RUN, [["docs_lookup"]]);
      const deps = runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: RUN } }),
        undefined,
        readiness,
      );
      const tools = [...modelVisibleTools(), ...(withMcp ? MCP : [])];
      const pending = readiness.waitForObservedRequest(RUN, new AbortController().signal);
      expect(await send(deps, tools, OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({
        status: 403,
      });
      expect(await pending).toBe(false);
      expect(readiness.isVerified(RUN)).toBe(false);
      expect(readiness.mappedMcpReadinessRejected?.(RUN)).toBe(false);
      expect(
        sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
      ).toMatchObject({
        expectedToolCount: modelVisibleTools().length + 1 + (withMcp ? 1 : 0),
        receivedToolCount: tools.length,
        missingToolCount: 1,
        unexpectedToolCount: 0,
      });
      const complete = readiness.waitForObservedRequest(RUN, new AbortController().signal);
      expect(
        await send(deps, [...tools, ...SHELL], OPENCODE_RUNTIME_READINESS_PROMPT),
      ).toMatchObject({ status: 200 });
      expect(await complete).toBe(true);
    },
  );

  it("accepts a mapped Plan turn without shell and advertises shell only on a turn that supplies it", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    readiness.bindWindowsShell?.(RUN);
    const chat = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: RUN } }),
      () => chat,
      readiness,
    );
    expect(await send(deps, modelVisibleTools())).toMatchObject({ status: 200 });
    expect(await send(deps, [...modelVisibleTools(), ...SHELL])).toMatchObject({ status: 200 });
    const offers = chat.mock.calls.map(([request]) => boundGatewayToolCatalog(request.toolCatalog));
    expect(offers[0]).not.toHaveProperty("runtimeWindowsShell");
    expect(offers[1]).not.toHaveProperty("runtimeMcpTools");
    expect(offers[1]?.runtimeWindowsShell?.tools.map(({ name }) => name)).toEqual(["shell"]);
  });

  it("binds once per direct run, independently of MCP aliases", () => {
    for (const profile of ["native", "code-mode"] as const) {
      expect(() => createOpenCodeGatewayReadinessRegistry(profile).bindWindowsShell?.(RUN)).toThrow(
        TypeError,
      );
    }
    const readiness = createOpenCodeGatewayReadinessRegistry();
    expect(() => readiness.bindMappedMcpTools?.(RUN, [["shell"]])).toThrow(TypeError);
    expect(() => readiness.bindWindowsShell?.("")).toThrow(TypeError);
    readiness.bindWindowsShell?.(RUN);
    expect(() => readiness.bindWindowsShell?.(RUN)).toThrow(TypeError);
    readiness.clear(RUN, true);
    expect(readiness.windowsShellBound?.(RUN)).toBe(true);
    readiness.clear(RUN);
    expect(readiness.windowsShellBound?.(RUN)).toBe(false);
  });

  function previousBinding(
    kind: string,
  ): ReturnType<typeof createOpenCodeGatewayReadinessRegistry> {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    if (kind !== "unbound")
      readiness.bindWindowsShell?.(kind === "wrong-run" ? "another-run" : RUN);
    if (kind === "retired") readiness.clear(RUN);
    return readiness;
  }

  it.each([
    "unbound",
    "wrong-run",
    "retired",
    "duplicate",
    "schema",
    "renamed",
    "missing-mapped",
    "oversize",
  ])("refuses a %s shell offer before provider admission", async (kind) => {
    const readiness = previousBinding(kind);
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: RUN } }),
      () => chat,
      readiness,
    );
    const tools = modelVisibleTools();
    if (kind === "missing-mapped") tools.pop();
    if (kind === "duplicate") tools.push(...SHELL);
    for (const tool of SHELL) {
      const definition = tool.function;
      const parameters =
        kind === "schema" ? { type: "object", properties: {} } : definition.parameters;
      const name = kind === "renamed" ? "bash" : definition.name;
      const description =
        kind === "oversize"
          ? "x".repeat(GATEWAY_NATIVE_TOOL_ADVERTISEMENT_LIMITS.maxDescriptionChars + 1)
          : "";
      const advertised = { name, parameters, description };
      tools.push({ type: "function", function: advertised });
    }
    expect(await send(deps, tools)).toMatchObject({ status: 403 });
    expect(chat).not.toHaveBeenCalled();
  });
});

describe("mapped OpenCode MCP offers", () => {
  const ALIAS = "selected_probe";
  const RUN = "run-with-selected-mcp";
  const DEFINITION = { name: ALIAS, parameters: { type: "object", properties: {} } };

  it("adds the run's selected MCP tool without replacing the mapped catalog", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    readiness.bindMappedMcpTools?.(RUN, [[ALIAS]]);
    const chat = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: RUN } }),
      () => chat,
      readiness,
    );
    const tools = [...modelVisibleTools(), ...modelVisibleTools([DEFINITION])];
    const pending = readiness.waitForObservedRequest(RUN, new AbortController().signal);
    expect(
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
          tools,
        }),
        deps,
      ),
    ).toMatchObject({ status: 200 });
    expect(await pending).toBe(true);
    const started = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "private task" }],
        tools,
      }),
      deps,
    );
    expect(started).toMatchObject({ status: 200 });
    const request = chat.mock.calls[0]?.[0];
    const catalog = boundGatewayToolCatalog(request?.toolCatalog);
    expect(request).not.toHaveProperty("tools");
    expect(catalog?.projection.profile.id).toBe("opencode");
    expect(catalog?.runtimeMcpTools?.tools.map(({ name }) => name)).toEqual([ALIAS]);
  });

  it("guides only a live native Workbench run offering its own Ask Human action", async () => {
    const sink = captureServerLog("info");
    onTestFinished(resetServerLogger);
    const db = openNodeUiDatabase(":memory:");
    onTestFinished(() => {
      db.close();
    });
    const product = askHumanProduct.createProductAskHuman({
      store: createUiAskHumanStore(db),
      log: createBufferedServerLogSink(),
      secrets: () => [],
    });
    const lookup = vi.spyOn(askHumanProduct, "productAskHuman").mockReturnValue(product);
    onTestFinished(() => {
      lookup.mockRestore();
    });
    const run = createWorkbenchAskHumanRun(
      product,
      { surface: "workbench", runId: RUN, scopeId: RUN, correlationId: RUN },
      { runId: RUN, currentScopes: () => [] },
    );
    onTestFinished(() => run.close());
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: RUN } }),
      () => chat,
      createOpenCodeGatewayReadinessRegistry("native"),
    );
    const send = async (name: string, expected = "Rules", system = true): Promise<void> => {
      const before = chat.mock.calls.length;
      const request = authenticatedContext({
        model: "coding",
        messages: [
          ...(system
            ? [
                { role: "system", content: "Agent" },
                { role: "system", content: "Rules" },
              ]
            : []),
          { role: "user", content: "continue" },
        ],
        tools: modelVisibleTools([{ ...DEFINITION, name }]),
      });
      expect(await handleCodingSidecarGatewayChatCompletions(request, deps)).toMatchObject({
        status: 200,
      });
      expect(chat).toHaveBeenCalledTimes(before + 1);
      expect(chat.mock.calls[before]?.[0].messages).toEqual([
        ...(system ? [{ role: "system", content: "Agent" }] : []),
        { role: "system", content: expected },
        { role: "user", content: "continue" },
      ]);
    };
    const ask = WORKBENCH_ASK_HUMAN_ACTION;
    await send(ask);
    let current = true;
    run.bind({
      sessionId: "ses_fixture",
      current: () => current,
      client: {
        recentMessages: () => Promise.resolve({ messages: [], truncated: false }),
        active: () => Promise.resolve({}),
      },
    });
    const instruction =
      "After checking the available sources, if a required fact can only be obtained from a source you cannot access, call ask_human before giving a partial answer or declaring missing evidence. Ask only for that fact. Never use ask_human for clarification, choices, approval or secrets.";
    await send(ask, `Rules ${instruction}`);
    await send(ask, `Rules ${instruction}`);
    const rounds = sink.events.filter(
      (event) => event.op === "coding-sidecar.gateway.request-validated",
    );
    expect(rounds.at(-1)?.extra).toMatchObject({ inputMessageCount: 3, offeredToolCount: 1 });
    expect(JSON.stringify(rounds)).not.toContain(ASK_HUMAN_GUIDANCE);
    await send(ask, instruction, false);
    await send(ask + "_status");
    current = false;
    await send(ask);
    current = true;
    expect(product.setEnabled(false, RUN, () => true)).toBe(true);
    await send(ask);
  });

  it("guides the Workbench only in a round offering the bound Ask Human action", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const ask = WORKBENCH_ASK_HUMAN_ACTION;
    const status = ask + "_status";
    readiness.bindMappedMcpTools?.(RUN, [[ask, status]]);
    const chat = vi.fn((request: GatewayRequest) =>
      Promise.resolve(assistantResponse(request.modelId)),
    );
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: RUN } }),
      () => chat,
      readiness,
    );
    const tools = (names: string[]): ModelVisibleRequestTool[] => [
      ...modelVisibleTools(),
      ...modelVisibleTools(names.map((name) => ({ ...DEFINITION, name }))),
    ];
    const send = (names: string[], content = "continue"): Promise<RouteResult | typeof STREAMING> =>
      handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [
            { role: "system", content: "Agent rules." },
            { role: "user", content },
          ],
          tools: tools(names),
        }),
        deps,
      );
    const ready = readiness.waitForObservedRequest(RUN, new AbortController().signal);
    expect(await send([ask, status], OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({
      status: 200,
    });
    expect(await ready).toBe(true);
    expect(chat).not.toHaveBeenCalled();
    expect(await send([ask, status])).toMatchObject({ status: 200 });
    expect(await send([status])).toMatchObject({ status: 200 });
    expect(await send([])).toMatchObject({ status: 200 });
    expect(
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "No initial system message." }],
          tools: tools([ask]),
        }),
        deps,
      ),
    ).toMatchObject({ status: 200 });
    const system = (index: number): string[] =>
      (chat.mock.calls[index]?.[0].messages ?? [])
        .filter(({ role }) => role === "system")
        .map(({ content }) => content);
    expect(system(0)).toEqual([`Agent rules. ${ASK_HUMAN_GUIDANCE}`]);
    expect(system(1)).toEqual(["Agent rules."]);
    expect(system(2)).toEqual(["Agent rules."]);
    expect(system(3)).toEqual([ASK_HUMAN_GUIDANCE]);
    expect(chat.mock.calls[0]?.[0].messages.at(-1)).toMatchObject({
      role: "user",
      content: "continue",
    });
  });

  it("requires a real readiness offer from each selected server before admitting a normal turn", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    readiness.bindMappedMcpTools?.(RUN, [[ALIAS], ["other_probe"]]);
    const chat = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: RUN } }),
      () => chat,
      readiness,
    );
    const tools = [...modelVisibleTools(), ...modelVisibleTools([DEFINITION])];
    const send = (content: string, advertised = tools): Promise<RouteResult | typeof STREAMING> =>
      handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content }],
          tools: advertised,
        }),
        deps,
      );

    expect(await send("ignored until readiness")).toMatchObject({ status: 403 });
    expect(chat).not.toHaveBeenCalled();
    expect(await send(OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({ status: 403 });
    expect(readiness.mappedMcpReadinessRejected?.(RUN)).toBe(false);
    const partial = readiness.waitForObservedRequest(RUN, new AbortController().signal);
    expect(await send(OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({ status: 403 });
    expect(await partial).toBe(false);
    expect(readiness.mappedMcpReadinessRejected?.(RUN)).toBe(true);
    const complete = readiness.waitForObservedRequest(RUN, new AbortController().signal);
    expect(
      await send(OPENCODE_RUNTIME_READINESS_PROMPT, [
        ...tools,
        ...modelVisibleTools([{ ...DEFINITION, name: "other_probe" }]),
      ]),
    ).toMatchObject({ status: 200 });
    expect(await complete).toBe(true);
    expect(readiness.mappedMcpReadinessRejected?.(RUN)).toBe(false);
    expect(await send("A later turn may use a subset")).toMatchObject({ status: 200 });
    expect(await send(OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({ status: 200 });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it.each(["count", "schema", "total bytes"] as const)(
    "records an armed mapped MCP readiness refusal for invalid %s",
    async (kind) => {
      const { maxTools, maxSchemaBytes } = GATEWAY_NATIVE_TOOL_ADVERTISEMENT_LIMITS;
      const readiness = createOpenCodeGatewayReadinessRegistry();
      const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
      const deps = runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: RUN } }),
        () => chat,
        readiness,
      );
      const count = kind === "count" ? maxTools + 1 : kind === "total bytes" ? 9 : 1;
      const descriptors = Array.from({ length: count }, (_, index) => ({
        name: `selected_probe_${String(index)}`,
        parameters: {
          ...DEFINITION.parameters,
          description: "x".repeat(
            kind === "schema" ? maxSchemaBytes : kind === "total bytes" ? maxSchemaBytes - 128 : 0,
          ),
        },
      }));
      readiness.bindMappedMcpTools?.(RUN, [descriptors.map(({ name }) => name)]);
      const send = (content: string): Promise<RouteResult | typeof STREAMING> =>
        handleCodingSidecarGatewayChatCompletions(
          authenticatedContext({
            model: "coding",
            messages: [{ role: "user", content }],
            tools: [...modelVisibleTools(), ...modelVisibleTools(descriptors)],
          }),
          deps,
        );
      const regularRefusal = kind === "total bytes" ? 400 : 403;
      expect(await send(OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({
        status: regularRefusal,
      });
      expect(readiness.mappedMcpReadinessRejected?.(RUN)).toBe(false);
      const pending = readiness.waitForObservedRequest(RUN, new AbortController().signal);
      expect(await send("A non-readiness request")).toMatchObject({ status: regularRefusal });
      expect(readiness.mappedMcpReadinessRejected?.(RUN)).toBe(false);
      expect(await send(OPENCODE_RUNTIME_READINESS_PROMPT)).toMatchObject({ status: 403 });
      expect(await pending).toBe(false);
      expect(readiness.mappedMcpReadinessRejected?.(RUN)).toBe(true);
      expect(chat).not.toHaveBeenCalled();
    },
  );

  it.each(["wrong-run", "retired", "unselected", "replaces-mapped-tool"])(
    "refuses %s advertisements before provider admission",
    async (kind) => {
      const readiness = createOpenCodeGatewayReadinessRegistry();
      readiness.bindMappedMcpTools?.(RUN, [[ALIAS]]);
      if (kind === "retired") readiness.clear(RUN);
      const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
      const mapped = modelVisibleTools();
      if (kind === "replaces-mapped-tool") mapped.pop();
      const offered =
        kind === "unselected" ? { ...DEFINITION, name: "unselected_probe" } : DEFINITION;
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "private task" }],
          tools: [...mapped, ...modelVisibleTools([offered])],
        }),
        runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: kind === "wrong-run" ? "another-run" : RUN } }),
          () => chat,
          readiness,
        ),
      );
      expect(result).toMatchObject({ status: 403 });
      expect(chat).not.toHaveBeenCalled();
    },
  );
});

describe("inactive Code Mode readiness selection", () => {
  afterEach(() => {
    resetServerLogger();
  });

  it("admits the exact producer advertisement under a trusted explicit profile", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry("code-mode");
    const observed = readiness.waitForObservedRequest("run-1", new AbortController().signal);
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
        tools: nativeCodeModeRequestTools(),
      }),
      runtimeGatewayDeps(() => ({ ok: true, binding: { runId: "run-1" } }), undefined, readiness),
    );
    expect(result).toMatchObject({ status: 200 });
    expect(await observed).toBe(true);
    expect(readiness.isVerified("run-1")).toBe(true);
    expect(readiness.toolProfile).toBe("code-mode");
    expect(Reflect.set(readiness, "toolProfile", "direct")).toBe(false);
  });

  it("never selects Code Mode from incoming tools or a request profile field", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry();
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        profile: "code-mode",
        messages: [{ role: "user", content: "private task" }],
        tools: nativeCodeModeRequestTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
        readiness,
      ),
    );
    expect(result).toMatchObject({ status: 403 });
    expect(chat).not.toHaveBeenCalled();
    expect(readiness.toolProfile).toBe("direct");
    expect(readiness.isVerified("run-1")).toBe(false);
  });

  it("advertises two outer tools and retains the nineteen canonical inner bindings", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry("code-mode");
    const chat = vi.fn((_request: GatewayRequest) =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: [{ role: "user", content: "private task" }],
        tools: nativeCodeModeRequestTools(),
      }),
      runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-1" } }),
        () => chat,
        readiness,
      ),
    );
    expect(result).toMatchObject({ status: 200 });
    const request = chat.mock.calls[0]?.[0];
    expect(request).not.toHaveProperty("tools");
    const catalog = boundGatewayToolCatalog(request?.toolCatalog);
    expect(catalog?.projection.nativeExtensions.map((tool) => tool.alias)).toEqual([
      "execute",
      "question",
    ]);
    expect(catalog?.projection.tools).toHaveLength(19);
    expect(catalog?.offered.toolRefs).toHaveLength(19);
    expect(catalog?.projection.profile).toEqual({
      id: "opencode-code-mode",
      version: 1,
    });
  });

  it.each(["direct", "mixed", "drift"])(
    "refuses %s shape under the selected native profile with body-free evidence",
    async (kind) => {
      const sink = captureServerLog("info");
      const tools = kind === "direct" ? modelVisibleTools() : nativeCodeModeRequestTools();
      if (kind === "mixed") tools.push(...modelVisibleTools().slice(0, 1));
      if (kind === "drift") {
        const execute = tools.find((tool) => tool.function.name === "execute");
        if (execute === undefined) throw new TypeError("Missing producer execute");
        const parameters = execute.function.parameters;
        if (typeof parameters !== "object" || parameters === null)
          throw new TypeError("Missing producer schema");
        tools.splice(tools.indexOf(execute), 1, {
          ...execute,
          function: {
            ...execute.function,
            parameters: { ...parameters, description: "private-customer-schema" },
          },
        });
      }
      const readiness = createOpenCodeGatewayReadinessRegistry("code-mode");
      const pending = readiness.waitForObservedRequest("run-1", new AbortController().signal);
      const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
          tools,
        }),
        runtimeGatewayDeps(
          () => ({ ok: true, binding: { runId: "run-1" } }),
          () => chat,
          readiness,
        ),
      );
      expect(result).toMatchObject({ status: 403 });
      expect(await pending).toBe(false);
      expect(chat).not.toHaveBeenCalled();
      expect(readiness.isVerified("run-1")).toBe(false);
      const event = sink.events.find((entry) => entry.op === "coding-sidecar.gateway.rejected");
      expect(event?.extra).toMatchObject({ expectedToolCount: 2, reason: "tool-contract-drift" });
      const persisted = expectActivityLogProof(
        "coding-sidecar.gateway.rejected.line",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(persisted).toMatchObject({ expectedToolCount: 2, reason: "tool-contract-drift" });
      expect(JSON.stringify(sink.events)).not.toContain("private-customer-schema");
    },
  );

  it("rejects an unknown server-selected profile", () => {
    expect(() => {
      Reflect.apply(createOpenCodeGatewayReadinessRegistry, undefined, ["unknown"]);
    }).toThrow(TypeError);
  });
});

describe("inactive Code Mode run-bound compaction", () => {
  it("retains the authenticated handshake and clear boundaries", async () => {
    const readiness = createOpenCodeGatewayReadinessRegistry("code-mode");
    const chat = vi.fn(() => Promise.resolve(assistantResponse("azure-coding-model")));
    const deps = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-1" } }),
      () => chat,
      readiness,
    );
    const compact = (): Promise<RouteResult | typeof STREAMING> =>
      handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({ model: "coding", messages: [{ role: "user", content: "compact" }] }),
        deps,
      );
    expect(await compact()).toMatchObject({ status: 403 });
    const pending = readiness.waitForObservedRequest("run-1", new AbortController().signal);
    expect(
      await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: OPENCODE_RUNTIME_READINESS_PROMPT }],
          tools: nativeCodeModeRequestTools(),
        }),
        deps,
      ),
    ).toMatchObject({ status: 200 });
    expect(await pending).toBe(true);
    expect(await compact()).toMatchObject({ status: 200 });
    readiness.clear("run-1");
    expect(await compact()).toMatchObject({ status: 403 });
    expect(chat).toHaveBeenCalledOnce();
    expect(readiness.toolProfile).toBe("code-mode");
  });
});

describe("configuration-bound chat serving for new coding tasks", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetServerLogger();
  });

  function servingDeps(): UiHandlerDeps {
    const config = configValue(provider(), capability());
    const holder = probeVerifiedGatewayConfig(config);
    holder.recordVerifiedCapability(
      "azure-coding-model",
      { toolCalling: true },
      new Date().toISOString(),
      holder.generation(),
    );
    return { ...depsValue(config), gatewayConfig: holder };
  }

  async function observeChat(
    deps: UiHandlerDeps,
    successful: boolean,
    modelId = "azure-coding-model",
  ): Promise<void> {
    await runGatewayReadiness(
      { modelId, options: { probes: ["chat"] } },
      {
        ...deps,
        gatewayReadinessFetch: () =>
          Promise.resolve(
            Response.json({
              choices: successful ? [{ message: { content: "OK" }, finish_reason: "stop" }] : [],
            }),
          ),
      },
    );
  }

  function servingContext(): RouteContext {
    return {
      ...routeContext({}),
      url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile"),
      correlationId: "serving-projection-0001",
    };
  }

  function liveAdmission(deps: UiHandlerDeps): unknown {
    return admitCodingRunModel(
      deps.gatewayConfig?.current(),
      "azure-coding-model",
      undefined,
      deps.gatewayConfig,
    );
  }

  const firstProofMs = Date.parse("2026-09-11T00:00:00.000Z");
  const admittedMs = firstProofMs + TOOL_CALLING_VERIFICATION_MAX_AGE_MS - 300_000;
  const recheckedMs = firstProofMs + TOOL_CALLING_VERIFICATION_MAX_AGE_MS + 1;
  const primary = "azure-coding-model";
  const alternate = "small-coding-model";

  function provenModel(
    served: ModelProviderConfig,
    checkedAtMs: number,
    status: "verified" | "unsupported" = "verified",
  ): ModelCapability {
    return capability({
      id: served.modelId,
      toolCalling: status === "verified",
      toolCallingVerification: {
        status,
        checkedAt: new Date(checkedAtMs).toISOString(),
        configurationFingerprint: toolCallingConfigurationFingerprint(served),
        probe: "gateway-tool-calling-v1",
      },
    });
  }

  function renewedCatalog(
    changed = provider(),
    proof = provenModel(changed, recheckedMs),
  ): GatewayConfig {
    const secondary = provider({ modelId: alternate });
    return {
      ...configValue(changed, proof),
      providers: [changed, secondary],
      capabilities: [proof, provenModel(secondary, recheckedMs)],
    };
  }

  function admittedProofRoute(): {
    readonly ask: (model?: string) => Promise<RouteResult | typeof STREAMING>;
    readonly dispatched: string[];
    readonly readiness: ReturnType<typeof createOpenCodeGatewayReadinessRegistry>;
    readonly deps: UiHandlerDeps;
    readonly publish: (config: GatewayConfig) => void;
  } {
    vi.useFakeTimers({ toFake: ["Date"], now: admittedMs });
    const providers = [provider(), provider({ modelId: alternate })];
    let active: GatewayConfig = {
      ...configValue(provider(), capability()),
      providers,
      capabilities: providers.map((entry) => provenModel(entry, firstProofMs)),
    };
    const holder = { ...freshServingHolder(active), current: (): GatewayConfig => active };
    const readiness = createOpenCodeGatewayReadinessRegistry("native", holder);
    const dispatched: string[] = [];
    const deps = {
      ...runtimeGatewayDeps(
        () => ({
          ok: true,
          binding: { runId: "run-tool-proof", modelProfileId: primary },
          issuedAtMs: admittedMs,
        }),
        () =>
          (request: GatewayRequest): Promise<NormalizedResponse> => {
            dispatched.push(request.modelId);
            return Promise.resolve(assistantResponse(request.modelId));
          },
        readiness,
      ),
      gatewayConfig: holder,
    };
    expect(liveAdmission(deps)).toEqual({ profileId: primary });
    readiness.bindContinuationRoute("run-tool-proof", undefined);
    return {
      deps,
      dispatched,
      readiness,
      publish: (config): void => {
        active = config;
      },
      ask: (model = "coding") =>
        handleCodingSidecarGatewayChatCompletions(
          authenticatedContext({
            model,
            messages: [{ role: "user", content: "continue" }],
            tools: modelVisibleTools(),
          }),
          deps,
        ),
    };
  }

  it("keeps the primary model's live step when a native agent streams on another model", async () => {
    const route = admittedProofRoute();
    const sink = captureServerLog("info");
    const runId = "run-tool-proof";
    const projection = createCodingSafeActivityProjection();
    projection.open({
      runId,
      workspaceId: "workspace-proof",
      workspaceIsCurrent: () => true,
      authorityExpiresAt: new Date(recheckedMs).toISOString(),
    });
    const counts = vi.fn();
    const subscription = projection.subscribeContent(vi.fn(), counts);
    const dispatched: string[] = [];
    const settled: (RouteResult | typeof STREAMING)[] = [];
    const deps: UiHandlerDeps = {
      ...route.deps,
      beginCodingModelStep: (id) => projection.beginModelStep?.(id),
      codingSidecarGatewayChatStreamFactory: () =>
        async function* (request: GatewayCallRequest): AsyncGenerator<GatewayStreamChunk> {
          dispatched.push(request.modelId);
          if (dispatched.length === 1) {
            request.generationObserver?.(128);
            settled.push(await ask(alternate));
            request.generationObserver?.(384);
          } else request.generationObserver?.(4096);
          yield* streamedResponse(assistantResponse(request.modelId));
        },
    };
    function ask(model: string): Promise<RouteResult | typeof STREAMING> {
      const messages = [{ role: "user", content: "continue" }];
      const ctx = authenticatedContext({
        model,
        stream: true,
        messages,
        tools: modelVisibleTools(),
      });
      return handleCodingSidecarGatewayChatCompletions(ctx, deps);
    }
    try {
      settled.push(await ask("coding"));
      expect(dispatched).toEqual([primary, alternate]);
      expect(settled).toEqual([STREAMING, STREAMING]);
      const usage = sink.events.filter((e) => e.op === "coding-sidecar.gateway.usage-settled");
      expect(usage.map((e) => e.extra?.completionTokens)).toEqual([8, 8]);
      expect(counts.mock.calls).toEqual([
        [{ kind: "model-progress", runId, step: 1, chars: 0 }],
        [{ kind: "model-progress", runId, step: 1, chars: 128 }],
        [{ kind: "model-progress", runId, step: 1, chars: 384 }],
      ]);
    } finally {
      subscription.detach();
      projection.purgeAll("shutdown");
    }
  });

  it.each(["coding", alternate])(
    "keeps the admitted tool proof through a fresh recheck for %s",
    async (model) => {
      const route = admittedProofRoute();
      const log = captureServerLog("info");
      const source = model === "coding" ? primary : alternate;
      const generation = route.deps.gatewayConfig?.generation();
      expect(await route.ask(model)).toMatchObject({ status: 200 });
      vi.setSystemTime(recheckedMs);
      expect(() => liveAdmission(route.deps)).toThrow(
        expect.objectContaining({
          failureCode: "model-unavailable",
          reason: "tool-calling-unverified",
        }) as Error,
      );
      expect(await route.ask(model)).toMatchObject({ status: 200 });
      route.publish(
        model === "coding"
          ? renewedCatalog()
          : renewedCatalog(provider(), provenModel(provider(), firstProofMs)),
      );
      expect(route.deps.gatewayConfig?.generation()).toBe(generation);
      expect(await route.ask(model)).toMatchObject({ status: 200 });
      expect(route.dispatched).toEqual([source, source, source]);
      const validated = log.events.filter(
        (entry) => entry.op === "coding-sidecar.gateway.request-validated",
      );
      expect(validated).toHaveLength(3);
      expect(validated.at(-1)?.extra).toMatchObject({ completeness: "complete", loss: "none" });
      expect(JSON.stringify(log.events)).not.toContain(provider().apiKey);
    },
  );

  it("uses the admitted tool proof through a manual recheck before expiry", async () => {
    const route = admittedProofRoute();
    vi.setSystemTime(admittedMs + 1);
    route.publish(renewedCatalog(provider(), provenModel(provider(), admittedMs + 1)));
    expect(await route.ask()).toMatchObject({ status: 200 });
    expect(route.dispatched).toEqual([primary]);
  });

  it("refuses a different native agent deployment for the admitted tool proof", async () => {
    const route = admittedProofRoute();
    vi.setSystemTime(recheckedMs);
    const replacement = provider({ modelId: alternate, deploymentIdentitySha256: "f".repeat(64) });
    route.publish({
      ...renewedCatalog(),
      providers: [provider(), replacement],
      capabilities: [provenModel(provider(), firstProofMs), provenModel(replacement, recheckedMs)],
    });
    expect(await route.ask(alternate)).toMatchObject({
      status: 400,
      body: { error: { code: "INVALID_MODEL" } },
    });
    expect(route.dispatched).toEqual([]);
  });

  it.each([
    "future",
    "expired",
    "unsupported",
    "deployment",
    "fingerprint",
    "generation",
    "cleared",
  ])("keeps the admitted tool proof closed on %s replacement", async (change) => {
    const route = admittedProofRoute();
    vi.setSystemTime(recheckedMs);
    const other = provider({ deploymentIdentitySha256: "f".repeat(64) });
    route.publish(renewedCatalog());
    if (change === "future")
      route.publish(renewedCatalog(provider(), provenModel(provider(), recheckedMs + 1)));
    if (change === "expired")
      vi.setSystemTime(recheckedMs + TOOL_CALLING_VERIFICATION_MAX_AGE_MS + 1);
    if (change === "unsupported")
      route.publish(
        renewedCatalog(provider(), provenModel(provider(), recheckedMs, "unsupported")),
      );
    if (change === "deployment") route.publish(renewedCatalog(other));
    if (change === "fingerprint")
      route.publish(renewedCatalog(provider(), provenModel(other, recheckedMs)));
    if (change === "generation") {
      const rotated = renewedCatalog(provider({ apiKey: "test-rotated" }));
      route.publish(rotated);
      route.deps.gatewayConfig?.set(rotated, true);
      route.deps.gatewayConfig?.recordVerifiedCapability(
        primary,
        { conversationReady: true },
        new Date(recheckedMs).toISOString(),
        route.deps.gatewayConfig.generation(),
      );
      route.readiness.bindContinuationRoute("run-tool-proof", undefined);
    }
    if (change === "cleared") route.readiness.clear("run-tool-proof");
    expect(await route.ask()).toMatchObject({ status: 503 });
    expect(route.dispatched).toEqual([]);
  });

  // #4492 finding 8: with models configured but none activated the Workbench said "Choose Check
  // tool calling" while it hides that button until an activated model is chosen.
  it("names an unproven model nobody activated as not activated, not as unverified tool calling", async () => {
    const { toolCallingVerification: _verification, ...unverified } = capability();
    const config = configValue(provider(), unverified);
    const deps = { ...depsValue(config), gatewayConfig: probeVerifiedGatewayConfig(config) };
    const notActivated = await handleCodingSidecarGatewayProfile(servingContext(), deps);
    expect(notActivated.body).toEqual({ status: "unavailable", reason: "conversation-not-ready" });

    await observeChat(deps, true);
    const activated = await handleCodingSidecarGatewayProfile(servingContext(), deps);
    expect(activated.body).toEqual({ status: "unavailable", reason: "tool-calling-unverified" });
  });

  it("refuses an actually failed legacy alias despite a fresh configured tool proof", async () => {
    const sink = captureServerLog("warn");
    const deps = servingDeps();
    try {
      await observeChat(deps, false);
      expect(
        handleModels({ url: new URL("http://127.0.0.1/api/models") } as RouteContext, deps).body,
      ).toMatchObject({ models: [{ id: "azure-coding-model", conversationReady: false }] });
      expect(() => liveAdmission(deps)).toThrow(
        expect.objectContaining({
          failureCode: "model-unavailable",
          reason: "conversation-not-ready",
        }) as Error,
      );
      const profile = await handleCodingSidecarGatewayProfile(servingContext(), deps);
      expect(profile.body).toEqual({ status: "unavailable", reason: "conversation-not-ready" });
      const event = sink.events.find(
        (entry) => entry.op === "coding-sidecar.gateway.readiness-insufficient",
      );
      const line = expectActivityLogProof(
        "coding-sidecar.gateway.readiness-insufficient.line",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(line).toMatchObject({
        reason: "conversation-not-ready",
        probeMode: "passive",
        correlationId: "serving-projection-0001",
      });
      expect(JSON.stringify(line)).not.toMatch(
        /azure-coding-model|provider-secret|baseUrl|apiKey/u,
      );
      await observeChat(deps, true);
      expect((await handleCodingSidecarGatewayProfile(servingContext(), deps)).body).toMatchObject({
        status: "available",
        modelAlias: "azure-coding-model",
      });
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
    } finally {
      deps.store.close();
    }
  });

  it("keeps the actual F73 gateway request and new-task admission after a long idle", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const model = capability();
    const featureProof = model.toolCallingVerification;
    if (featureProof === undefined) throw new Error("missing tool proof fixture");
    const issuedAtMs = Date.parse(featureProof.checkedAt);
    vi.setSystemTime(issuedAtMs);
    const config = configValue(provider(), model);
    const holder = probeVerifiedGatewayConfig(config);
    holder.recordVerifiedCapability(
      "azure-coding-model",
      { toolCalling: true, conversationReady: true },
      featureProof.checkedAt,
      holder.generation(),
    );
    const observation = holder.verifiedCapability("azure-coding-model");
    if (observation === undefined) throw new Error("missing serving observation fixture");
    // The existing test holder predates the independent chat timestamp. Extend its typed reply,
    // retaining the producer's feature timestamp and generation rather than re-dating the proof.
    const liveHolder = {
      ...holder,
      verifiedCapability: (id: string): VerifiedModelCapabilityObservation | undefined => {
        const value = holder.verifiedCapability(id);
        return value === undefined
          ? undefined
          : { ...value, conversationCheckedAt: observation.checkedAt };
      },
    };
    const chat = vi.fn((): Promise<NormalizedResponse> =>
      Promise.resolve(assistantResponse("azure-coding-model")),
    );
    const deps = {
      ...runtimeGatewayDeps(
        () => ({
          ok: true,
          binding: { runId: "run-admitted-chat", modelProfileId: "azure-coding-model" },
          issuedAtMs,
        }),
        () => chat,
      ),
      gatewayConfig: liveHolder,
    };
    const request = (): Promise<RouteResult | typeof STREAMING> =>
      handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "coding",
          messages: [{ role: "user", content: "continue" }],
          tools: modelVisibleTools(),
        }),
        deps,
      );
    try {
      expect(admitCodingRunModel(config, "azure-coding-model", undefined, liveHolder)).toEqual({
        profileId: "azure-coding-model",
      });
      const before = await request();
      assertRouteResult(before);
      expect(before.status).toBe(200);
      vi.setSystemTime(issuedAtMs + CONVERSATION_READINESS_CACHED_AFTER_MS);
      expect(liveHolder.verifiedCapability("azure-coding-model")).toMatchObject({
        checkedAt: observation.checkedAt,
        conversationCheckedAt: observation.checkedAt,
        generation: observation.generation,
        fields: { toolCalling: true, conversationReady: true },
      });
      expect(holder.current()).toBe(config);
      expect(admitCodingRunModel(config, "azure-coding-model", undefined, liveHolder)).toEqual({
        profileId: "azure-coding-model",
      });
      const after = await request();
      assertRouteResult(after);
      expect(after.status).toBe(200);
      expect(chat).toHaveBeenCalledTimes(2);
    } finally {
      deps.store.close();
    }
  });

  // A model nobody activated never authorizes a run or starts a hidden provider check; the
  // Workbench names it not ready instead of a check that is not happening (2026-11-16).
  it("keeps unobserved new-task admission strict without request-time probes", async () => {
    const deps = servingDeps();
    const fetch = vi.fn(() => Promise.resolve(Response.json({})));
    try {
      expect(() => liveAdmission(deps)).toThrow(
        expect.objectContaining({ reason: "conversation-not-ready" }) as Error,
      );
      const profile = await handleCodingSidecarGatewayProfile(servingContext(), {
        ...deps,
        gatewayReadinessFetch: fetch,
      });
      expect(profile.body).toEqual({ status: "unavailable", reason: "conversation-not-ready" });
      await awaitCodingRunModelReadiness(
        { ...deps, gatewayReadinessFetch: fetch },
        "azure-coding-model",
        "serving-start-0001",
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(() => liveAdmission(deps)).toThrow(
        expect.objectContaining({ reason: "conversation-not-ready" }) as Error,
      );
      // Activation in Settings > Models supplies the same generation-bound observation.
      await observeChat(deps, true);
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
    } finally {
      await stopConfiguredConversationReadiness(deps);
      deps.store.close();
    }
  });

  // Startup success remains usable after an idle period without a new provider request.
  it("admits a start after a long idle from cached startup readiness", async () => {
    const deps = servingDeps();
    const holder = deps.gatewayConfig;
    if (holder === undefined) throw new Error("missing serving fixture");
    holder.recordVerifiedCapability(
      "azure-coding-model",
      { toolCalling: true, conversationReady: true },
      new Date(Date.now() - CONVERSATION_READINESS_CACHED_AFTER_MS - 60_000).toISOString(),
      holder.generation(),
    );
    const fetch = vi.fn(() =>
      Promise.resolve(
        Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }),
      ),
    );
    const checking = { ...deps, gatewayReadinessFetch: fetch };
    try {
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
      await awaitCodingRunModelReadiness(checking, "azure-coding-model", "serving-idle-start");
      expect(fetch).not.toHaveBeenCalled();
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
    } finally {
      await stopConfiguredConversationReadiness(deps);
      deps.store.close();
    }
  });

  // F3 (customer 1.3.4): a check that outlives the bounded profile wait is still running; the
  // projection says "still checking" exactly then, so the Workbench re-reads until it settles.
  it("reports a pending verification exactly while a check of that model runs", async () => {
    const deps = servingDeps();
    let answer: ((response: Response) => void) | undefined;
    const fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    const checking = { ...deps, gatewayReadinessFetch: fetch };
    try {
      initializeConfiguredConversationReadiness(checking, "serving-f3-startup");
      const check = awaitCodingRunModelReadiness(checking, "azure-coding-model", "serving-f3");
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledOnce();
      });
      const running = await handleCodingSidecarGatewayProfile(servingContext(), deps);
      expect(running.body).toEqual({ status: "unavailable", reason: "model-verification-pending" });
      answer?.(Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }));
      await check;
      const settled = await handleCodingSidecarGatewayProfile(servingContext(), deps);
      expect(settled.body).toMatchObject({ status: "available", verification: "verified" });
    } finally {
      await stopConfiguredConversationReadiness(deps);
      deps.store.close();
    }
  });

  // FU-1221-02.1 (#4931): the check of another model says nothing about the model that was asked for.
  it.each([
    ["tool-calling-unverified", { toolCallingVerification: undefined }],
    ["model-context-window-insufficient", { contextWindow: 8_000 }],
  ])("reports %s while only another model is being checked", async (reason, overrides) => {
    const base = servingDeps();
    const holder = base.gatewayConfig;
    const first = holder?.current();
    if (holder === undefined || first === undefined) throw new Error("missing serving fixture");
    holder.set(
      {
        ...first,
        providers: [...first.providers, provider({ modelId: "other-model" })],
        capabilities: [capability(overrides), capability({ id: "other-model" })],
      },
      true,
    );
    const toolProven =
      reason === "tool-calling-unverified"
        ? ["other-model"]
        : ["other-model", "azure-coding-model"];
    for (const modelId of toolProven) {
      holder.recordVerifiedCapability(
        modelId,
        { toolCalling: true },
        new Date().toISOString(),
        holder.generation(),
      );
    }
    const ok = (): Response =>
      Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] });
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = vi.fn(async () => {
      await held;
      return ok();
    });
    const context = {
      ...servingContext(),
      url: new URL(
        "http://127.0.0.1/api/coding-sidecar/gateway/profile?modelId=azure-coding-model",
      ),
    };
    try {
      await observeChat(base, true);
      const check = ensureOnDemandConversationReadiness(
        { ...base, gatewayReadinessFetch: fetch },
        "other-model",
        "serving-other-check",
      );
      await vi.waitFor(() => {
        expect(fetch).toHaveBeenCalledOnce();
      });
      const profile = await handleCodingSidecarGatewayProfile(context, base);
      expect(profile.body).toEqual({ status: "unavailable", reason });
      expect(fetch).toHaveBeenCalledOnce();
      release?.();
      await check;
    } finally {
      release?.();
      await stopConfiguredConversationReadiness(base);
      base.store.close();
    }
  });

  it("elects the original fresh default while preserving a freshly healthy explicit choice", async () => {
    const deps = servingDeps();
    const first = deps.gatewayConfig?.current();
    if (first === undefined || deps.gatewayConfig === undefined)
      throw new Error("missing serving fixture");
    const config = {
      ...first,
      providers: [...first.providers, provider({ modelId: "healthy-alternative" })],
      capabilities: [
        ...(first.capabilities ?? []),
        capability({ id: "healthy-alternative", costClass: "high" }),
      ],
    };
    deps.gatewayConfig.set(config, true);
    try {
      await observeChat(deps, true, "healthy-alternative");
      expect(admitCodingRunModel(config, undefined, undefined, deps.gatewayConfig)).toEqual({
        profileId: "healthy-alternative",
      });
      expect(() => liveAdmission(deps)).toThrow(
        expect.objectContaining({ reason: "conversation-not-ready" }) as Error,
      );
      await observeChat(deps, true);
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
      expect(
        admitCodingRunModel(config, "healthy-alternative", undefined, deps.gatewayConfig),
      ).toEqual({ profileId: "healthy-alternative" });
    } finally {
      deps.store.close();
    }
  });

  it("invalidates new admission on removal or rotation without reusing the old observation", async () => {
    const deps = servingDeps();
    try {
      await observeChat(deps, true);
      const config = deps.gatewayConfig?.current();
      if (config === undefined || deps.gatewayConfig === undefined)
        throw new Error("missing serving fixture");
      deps.gatewayConfig.set(
        {
          ...config,
          providers: config.providers.map((value) => ({ ...value, apiKey: "rotated-test-key" })),
        },
        true,
      );
      expect(() => liveAdmission(deps)).toThrow(
        expect.objectContaining({ reason: "conversation-not-ready" }) as Error,
      );
      expect(() =>
        admitCodingRunModel(config, "azure-coding-model", undefined, deps.gatewayConfig),
      ).toThrow(expect.objectContaining({ reason: "conversation-not-ready" }) as Error);
      deps.gatewayConfig.set({ ...config, providers: [], capabilities: [] }, true);
      expect(() => liveAdmission(deps)).toThrow(
        expect.objectContaining({ failureCode: "model-unavailable" }) as Error,
      );
    } finally {
      deps.store.close();
    }
  });

  it.each(["invalid-time", "2999-01-01T00:00:00.000Z"])(
    "keeps malformed or future chat observations not ready: %s",
    (checkedAt) => {
      const deps = servingDeps();
      try {
        deps.gatewayConfig?.recordVerifiedCapability(
          "azure-coding-model",
          { conversationReady: true },
          checkedAt,
          deps.gatewayConfig.generation(),
        );
        expect(() => liveAdmission(deps)).toThrow(
          expect.objectContaining({ reason: "conversation-not-ready" }) as Error,
        );
      } finally {
        deps.store.close();
      }
    },
  );

  it("retains a checked explicit configured alias at and beyond the old expiry boundary", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-08T12:00:00.000Z"));
    const deps = servingDeps();
    try {
      await observeChat(deps, true);
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
      vi.setSystemTime(
        Date.parse("2026-10-08T12:00:00.000Z") + CONVERSATION_READINESS_CACHED_AFTER_MS - 1,
      );
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
      vi.setSystemTime(
        Date.parse("2026-10-08T12:00:00.000Z") + CONVERSATION_READINESS_CACHED_AFTER_MS,
      );
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
      vi.setSystemTime(Date.parse("2026-10-08T12:00:00.000Z") + 86_400_000);
      expect(liveAdmission(deps)).toEqual({ profileId: "azure-coding-model" });
    } finally {
      deps.store.close();
    }
  });
});

describe("pending readiness original cause evidence", () => {
  afterEach(() => {
    resetServerLogger();
    resetCodingWorkbenchContextWindowProbesForTests();
    vi.useRealTimers();
  });

  it.each([false, true])(
    "retains the actual stored tool shortfall while pending: %s",
    async (declared) => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      // #4271 L3: a verification that is still running is a state, recorded at info, so the capture
      // threshold is info; every settled shortfall elsewhere in this file stays asserted at warn.
      const sink = captureServerLog("info");
      const { toolCallingVerification: _verification, ...unverified } = capability();
      const config = configValue(provider({ tokenCounter: "litellm" }), {
        ...unverified,
        toolCalling: declared,
      });
      let release: () => void = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const deps: UiHandlerDeps = {
        ...freshProfileDeps(depsValue(config)),
        gatewayReadinessFetch: async (): Promise<Response> => {
          await held;
          return Response.json({
            choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          });
        },
      };
      const probe = ensureCodingWorkbenchContextWindows(
        deps,
        undefined,
        "corr-stored-shortfall",
        true,
      );
      try {
        const read = handleCodingSidecarGatewayProfile(
          {
            correlationId: "corr-shortfall-read",
            url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile"),
          } as RouteContext,
          deps,
        );
        await vi.advanceTimersByTimeAsync(PROFILE_PROBE_WAIT_MS);
        expect((await read).body).toEqual({
          status: "unavailable",
          reason: "model-verification-pending",
        });
        const event = sink.events.find(
          (entry) => entry.op === "coding-sidecar.gateway.readiness-insufficient",
        );
        expect(event?.level).toBe("info");
        expect(event?.extra).toMatchObject({
          reason: "model-verification-pending",
          storedReason: "tool-calling-unverified",
          probeMode: "pending",
        });
        const line = expectActivityLogProof(
          "coding-sidecar.gateway.readiness-insufficient.line",
          formatActivityLogProofLine(event ?? {}),
        );
        expect(line.storedReason).toBe("tool-calling-unverified");
        expect(JSON.stringify(line)).not.toContain("provider-secret");
        expect(JSON.stringify(line)).not.toContain("provider.example");
      } finally {
        release();
        await probe;
      }
    },
  );
});

// #3897 S14 (review P2): the native `read` of a workspace image reaches the model as an
// OpenAI-compatible user message holding one `image_url` data-URL part. The route admits it only
// for the native profile and a model whose configuration declares image input, hands it to the
// existing gateway content-part path (token accounting, admission evidence, provider projection),
// and refuses everything else under a closed, body-free reason.
describe("coding-sidecar gateway native image input", () => {
  afterEach(() => {
    resetServerLogger();
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
  });

  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const NATIVE_TOOLS = ["read", "glob", "grep", "edit", "shell", "todo"].map((name) => ({
    type: "function" as const,
    function: { name, description: "", parameters: { type: "object", properties: {} } },
  }));

  function pngDataUrl(extraBytes = 56): string {
    const bytes = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(extraBytes, 7)]);
    return `data:image/png;base64,${bytes.toString("base64")}`;
  }

  // The shape the pinned OpenCode 2.1.4 sends after a native `read` of an image: the tool result
  // text, then the image alone in a user message (captured by opencodeNativeMediaInput.real.test).
  function readImageMessages(url: string): readonly Record<string, unknown>[] {
    return [
      { role: "user", content: "Look at pixel.png" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_image_1",
            type: "function",
            function: { name: "read", arguments: '{"path":"pixel.png"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_image_1", content: "Image read successfully" },
      { role: "user", content: [{ type: "image_url", image_url: { url } }] },
    ];
  }

  function nativeDeps(
    options: {
      readonly imageInput?: boolean;
      readonly documentInput?: boolean;
      readonly toolProfile?: "direct" | "code-mode" | "native";
      readonly contextWindow?: number;
      readonly chatFactory?: UiHandlerDeps["codingSidecarGatewayChatFactory"];
    } = {},
  ): UiHandlerDeps {
    return {
      ...depsValue(
        configValue(
          provider(),
          capability({
            supportsImageInput: options.imageInput ?? true,
            supportsDocumentInput: options.documentInput ?? false,
            ...(options.contextWindow === undefined
              ? {}
              : { contextWindow: options.contextWindow }),
          }),
        ),
        options.chatFactory,
      ),
      runtimeCapabilityAuthenticator: {
        authenticate: () => ({ ok: true, binding: { runId: "run-native-image" } }),
        admitModelCall: () => ({ ok: true, runId: "run-native-image" }),
      },
      openCodeGatewayReadinessRegistry: createOpenCodeGatewayReadinessRegistry(
        options.toolProfile ?? "native",
      ),
    };
  }

  function send(
    messages: readonly Record<string, unknown>[],
    deps: UiHandlerDeps,
  ): Promise<RouteResult | typeof STREAMING> {
    return handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({ model: "coding", messages, tools: NATIVE_TOOLS }),
      deps,
    );
  }

  function stubProvider(): { readonly bodies: Record<string, unknown>[] } {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        bodies.push(
          JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>,
        );
        return Promise.resolve(
          new Response(
            JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }),
    );
    return { bodies };
  }

  function rejectionLine(sink: BufferedServerLogSink): ServerLogEvent | undefined {
    return sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected");
  }

  it("forwards a read image to the provider as one image_url part through the gateway path", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const provider = stubProvider();
    const url = pngDataUrl();

    const result = await send(readImageMessages(url), nativeDeps());

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(provider.bodies).toHaveLength(1);
    const sent = provider.bodies[0]?.messages as readonly { content: unknown }[];
    expect(sent[0]?.content).toBe("Look at pixel.png");
    expect(sent[3]?.content).toEqual([{ type: "image_url", image_url: { url } }]);
    // The existing gateway admission path accounted for the image and logged it without bytes.
    const admission = sink.events.find((event) => event.op === "gateway.prompt.admission");
    expect(admission?.extra).toMatchObject({
      imageCount: 1,
      imageAccounting: "fallback-estimated",
    });
    expect(Number(admission?.extra?.imageReserveTokens)).toBeGreaterThan(0);
    const validated = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.request-validated",
    );
    expect(validated?.extra).toMatchObject({ runId: "run-native-image", imageCount: 1 });
    expect(JSON.stringify(sink.events)).not.toContain(url.slice(30));
  });

  it("charges the gateway's image allowance and keeps the part list beside the joined text", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const seen: GatewayRequest[] = [];
    const url = pngDataUrl();
    const deps = nativeDeps({
      chatFactory:
        (_config, modelId) =>
        (request): Promise<NormalizedResponse> => {
          seen.push(request);
          return Promise.resolve(assistantResponse(modelId));
        },
    });

    const result = await send(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "first" },
            { type: "image_url", image_url: { url, detail: "low" } },
            { type: "text", text: "second" },
          ],
        },
      ],
      deps,
    );

    assertRouteResult(result);
    expect(result.status).toBe(200);
    expect(seen[0]?.messages).toEqual([
      {
        role: "user",
        content: "first\n\nsecond",
        contentParts: [
          { type: "text", text: "first" },
          { type: "image_url", image_url: { url } },
          { type: "text", text: "second" },
        ],
      },
    ]);
    const validated = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.request-validated",
    );
    const withoutImage = countGatewayPromptTokens({
      messages: [{ role: "user", content: "first\n\nsecond" }],
    });
    const estimated = Number(validated?.extra?.estimatedPromptTokens);
    // The estimate is the shared gateway counter over the complete projection, image included.
    expect(estimated).toBe(
      countGatewayPromptTokens({
        messages: seen[0]?.messages ?? [],
        tools: NATIVE_TOOLS.map(({ function: tool }) => tool),
      }),
    );
    expect(estimated).toBeGreaterThan(withoutImage);
  });

  it.each([
    { label: "a text-only model", options: { imageInput: false } },
    { label: "the direct (mapped) profile", options: { toolProfile: "direct" as const } },
    { label: "the Code Mode (mapped) profile", options: { toolProfile: "code-mode" as const } },
  ])("refuses image input for $label before any provider call", async ({ options }) => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("warn");
    const provider = stubProvider();
    const url = pngDataUrl();

    const result = await send(readImageMessages(url), nativeDeps(options));

    assertRouteResult(result);
    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: CODING_SIDECAR_IMAGE_REJECTION_MESSAGES["image-input-unsupported"],
        },
      },
    });
    expect(provider.bodies).toHaveLength(0);
    expect(rejectionLine(sink)).toMatchObject({
      level: "warn",
      status: 400,
      errorKind: "invalid-request",
      extra: { reason: "image-input-unsupported", runId: "run-native-image" },
    });
    expect(JSON.stringify(sink.events)).not.toContain(url.slice(30));
  });

  it.each([
    { reason: "image-part-invalid", url: "data:image/png;base64,@@@@" },
    { reason: "image-part-invalid", url: "data:image/png;base64,AAAAA" },
    { reason: "image-part-invalid", url: "data:image/png;base64," },
    { reason: "image-part-invalid", url: "data:image/png;base64,AA=A" },
    { reason: "image-part-invalid", url: "data:image/png,AAAA" },
    { reason: "image-part-invalid", url: "data:image/png;charset=utf-8;base64,AAAA" },
    { reason: "image-mime-unsupported", url: "data:image/svg+xml;base64,AAAA" },
    { reason: "image-mime-unsupported", url: "data:image/svg;base64,AAAA" },
    { reason: "image-mime-unsupported", url: "data:application/pdf;base64,AAAA" },
    { reason: "image-mime-unsupported", url: "data:text/plain;base64,AAAA" },
    { reason: "image-mime-unsupported", url: "data:;base64,AAAA" },
  ])("refuses the image part $url with $reason", async ({ reason, url }) => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("warn");
    const provider = stubProvider();

    const result = await send(readImageMessages(url), nativeDeps());

    assertRouteResult(result);
    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      error: {
        code: "BAD_REQUEST",
        message:
          CODING_SIDECAR_IMAGE_REJECTION_MESSAGES[
            reason as keyof typeof CODING_SIDECAR_IMAGE_REJECTION_MESSAGES
          ],
      },
    });
    expect(rejectionLine(sink)?.extra).toMatchObject({ reason });
    expect(provider.bodies).toHaveLength(0);
  });

  it.each(["assistant", "system", "tool"])(
    "refuses an image part on a %s message, which providers never accept",
    async (role) => {
      resetGatewayInstanceCacheForTests();
      const sink = captureServerLog("warn");
      const message =
        role === "tool"
          ? {
              role,
              tool_call_id: "call_1",
              content: [{ type: "image_url", image_url: { url: pngDataUrl() } }],
            }
          : { role, content: [{ type: "image_url", image_url: { url: pngDataUrl() } }] };

      const result = await send([{ role: "user", content: "go" }, message], nativeDeps());

      assertRouteResult(result);
      expect(result.status).toBe(400);
      expect(rejectionLine(sink)?.extra).toMatchObject({ reason: "image-part-invalid" });
    },
  );

  it("refuses more image parts than one request may carry, and admits exactly that many", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("warn");
    stubProvider();
    const images = (count: number): Record<string, unknown> => ({
      role: "user",
      content: Array.from({ length: count }, () => ({
        type: "image_url",
        image_url: { url: pngDataUrl(0) },
      })),
    });
    // A large declared window keeps the prompt-token bound out of the way of the count bound.
    const deps = nativeDeps({ contextWindow: 4_000_000 });

    const admitted = await send([images(CODING_SIDECAR_MAX_IMAGE_PARTS)], deps);
    assertRouteResult(admitted);
    expect(admitted.status).toBe(200);

    const refused = await send([images(CODING_SIDECAR_MAX_IMAGE_PARTS + 1)], deps);
    assertRouteResult(refused);
    expect(refused.status).toBe(400);
    expect(rejectionLine(sink)?.extra).toMatchObject({ reason: "image-count-exceeded" });
  });

  it("refuses an image that exceeds the request-body ceiling under the existing size reason", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("warn");
    const provider = stubProvider();
    const oversized = `data:image/png;base64,${"A".repeat(5 * 1_048_576)}`;

    const result = await send(readImageMessages(oversized), nativeDeps());

    assertRouteResult(result);
    expect(result.status).toBe(413);
    expect(rejectionLine(sink)?.extra).toMatchObject({ reason: "request-too-large" });
    expect(provider.bodies).toHaveLength(0);
  });

  it("keeps a remote or file image reference an unsupported content part", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("warn");
    for (const url of [
      "https://example.invalid/x.png",
      "file:///etc/passwd",
      "http://127.0.0.1/x",
    ]) {
      const result = await send(readImageMessages(url), nativeDeps());
      assertRouteResult(result);
      expect(result.status).toBe(400);
    }
    expect(
      sink.events
        .filter((event) => event.op === "coding-sidecar.gateway.rejected")
        .map((event) => event.extra?.reason),
    ).toEqual(["content-part-unsupported", "content-part-unsupported", "content-part-unsupported"]);
  });

  // #3906: the shape OpenCode's OpenAI-chat serializer sends for a read PDF.
  const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n", "latin1");
  const pdfDataUrl = `data:application/pdf;base64,${PDF_BYTES.toString("base64")}`;
  const readDocumentMessages = (fileData: string): readonly Record<string, unknown>[] => [
    { role: "user", content: "Summarize spec.pdf" },
    {
      role: "user",
      content: [{ type: "file", file: { filename: "spec.pdf", file_data: fileData } }],
    },
  ];

  it("forwards a read PDF to a document-capable model as one file part (#3906)", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("info");
    const provider = stubProvider();

    const result = await send(
      readDocumentMessages(pdfDataUrl),
      nativeDeps({ documentInput: true }),
    );

    assertRouteResult(result);
    expect(result.status).toBe(200);
    const sent = provider.bodies[0]?.messages as readonly { content: unknown }[];
    expect(sent[1]?.content).toEqual([
      { type: "file", file: { filename: "spec.pdf", file_data: pdfDataUrl } },
    ]);
    const admission = sink.events.find((event) => event.op === "gateway.prompt.admission");
    expect(admission?.extra).toMatchObject({
      imageCount: 0,
      documentCount: 1,
      imageAccounting: "fallback-estimated",
    });
    expect(Number(admission?.extra?.imageReserveTokens)).toBeGreaterThan(0);
    const validated = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.request-validated",
    );
    expect(validated?.extra).toMatchObject({ documentCount: 1 });
    expect(JSON.stringify(sink.events)).not.toContain(PDF_BYTES.toString("base64").slice(4));
  });

  it("refuses PDF input openly for a model or profile that does not declare it (#3906)", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("warn");
    const provider = stubProvider();
    for (const deps of [
      nativeDeps({ documentInput: false }),
      nativeDeps({ documentInput: true, toolProfile: "direct" }),
    ]) {
      const result = await send(readDocumentMessages(pdfDataUrl), deps);
      assertRouteResult(result);
      expect(result.status).toBe(400);
    }
    expect(provider.bodies).toHaveLength(0);
    expect(
      sink.events
        .filter((event) => event.op === "coding-sidecar.gateway.rejected")
        .map((event) => event.extra?.reason),
    ).toEqual(["document-input-unsupported", "document-input-unsupported"]);
  });

  it("refuses a non-PDF or remote file part and more documents than one request may carry", async () => {
    resetGatewayInstanceCacheForTests();
    const sink = captureServerLog("warn");
    stubProvider();
    const deps = nativeDeps({ documentInput: true, contextWindow: 4_000_000 });
    const documents = (count: number): Record<string, unknown> => ({
      role: "user",
      content: Array.from({ length: count }, () => ({
        type: "file",
        file: { filename: "spec.pdf", file_data: pdfDataUrl },
      })),
    });
    const admitted = await send([documents(CODING_SIDECAR_MAX_DOCUMENT_PARTS)], deps);
    assertRouteResult(admitted);
    expect(admitted.status).toBe(200);
    for (const messages of [
      [documents(CODING_SIDECAR_MAX_DOCUMENT_PARTS + 1)],
      readDocumentMessages(`data:text/html;base64,${PDF_BYTES.toString("base64")}`),
      readDocumentMessages("https://example.invalid/spec.pdf"),
    ]) {
      const refused = await send(messages, deps);
      assertRouteResult(refused);
      expect(refused.status).toBe(400);
    }
    expect(
      sink.events
        .filter((event) => event.op === "coding-sidecar.gateway.rejected")
        .map((event) => event.extra?.reason),
    ).toEqual(["document-count-exceeded", "document-mime-unsupported", "content-part-unsupported"]);
  });

  it("classifies each document refusal message under its own closed reason", () => {
    for (const [reason, message] of Object.entries(CODING_SIDECAR_DOCUMENT_REJECTION_MESSAGES)) {
      expect(
        _classifyBadRequestReasonForTests({
          status: 400,
          body: { error: { code: "BAD_REQUEST", message } },
        }),
      ).toBe(reason);
    }
  });

  it("classifies each image refusal message under its own closed reason", () => {
    for (const [reason, message] of Object.entries(CODING_SIDECAR_IMAGE_REJECTION_MESSAGES)) {
      expect(
        _classifyBadRequestReasonForTests({
          status: 400,
          body: { error: { code: "BAD_REQUEST", message } },
        }),
      ).toBe(reason);
    }
  });
});

describe("coding sidecar gateway carries the run's bound private skill (#4025, #3897 review)", () => {
  afterEach(resetServerLogger);
  const RUN_ID = "run-gateway-test";
  const MARKER = "AUDIT_SKILL_RECEIPT_4064";
  const BODY = `# Audit method\nFor the audit receipt task, include ${MARKER} in the reply.\n`;
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A Coding History task whose run began with `body` selected (or nothing selected). */
  function runStore(body?: string): {
    readonly store: ReturnType<typeof createInMemoryUiStore>;
    readonly skill?: { readonly id: string; readonly revision: number; readonly digest: string };
  } {
    const root = mkdtempSync(join(tmpdir(), "keiko-gateway-skill-"));
    roots.push(root);
    const store = createInMemoryUiStore();
    const history = store.codingHistory;
    if (history === undefined) throw new Error("Coding History store missing");
    const task = {
      projectPath: root,
      title: "Audit receipt",
      modelId: "coding",
      workspaceId: "ws_skill",
      taskId: "task_skill",
      branch: "keiko/task/skill",
      operatorDigest: "a".repeat(64),
    };
    const created = history.create(task);
    const imported =
      body === undefined
        ? undefined
        : store.markdownSkills.import({
            fileName: "audit.md",
            contentBase64: Buffer.from(body).toString("base64"),
          });
    const skill =
      imported === undefined
        ? undefined
        : { id: imported.id, revision: imported.revision, digest: imported.digest };
    if (skill !== undefined) store.markdownSkills.select(created.id, skill, 0);
    history.begin({
      ...task,
      conversationId: created.id,
      runId: RUN_ID,
      intent: "Give a receipt.",
    });
    return { store, ...(skill === undefined ? {} : { skill }) };
  }

  async function dispatch(
    store: ReturnType<typeof createInMemoryUiStore>,
    contextWindow = 128_000,
  ): Promise<{ readonly result: RouteResult; readonly sent: GatewayCallRequest[] }> {
    resetGatewayInstanceCacheForTests();
    const sent: GatewayCallRequest[] = [];
    const chat = vi.spyOn(Gateway.prototype, "chat").mockImplementation((request) => {
      sent.push(request);
      return Promise.resolve(assistantResponse("azure-coding-model"));
    });
    try {
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "azure-coding-model",
          messages: [
            { role: "system", content: "You are the coding runtime." },
            { role: "user", content: "Give a receipt." },
            { role: "assistant", content: "Reading." },
            { role: "user", content: "Continue." },
          ],
          tools: [],
        }),
        { ...depsValue(configValue(provider(), capability({ contextWindow }))), store },
      );
      assertRouteResult(result);
      return { result, sent };
    } finally {
      chat.mockRestore();
      resetGatewayInstanceCacheForTests();
    }
  }

  const occurrences = (request: GatewayCallRequest | undefined, text: string): number =>
    JSON.stringify(request?.messages ?? []).split(text).length - 1;

  it("sends the selected skill exactly once, in the task turn, and records only its identity", async () => {
    const sink = captureServerLog("info");
    const { store, skill } = runStore(BODY);

    const { result, sent } = await dispatch(store);

    expect(result.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(occurrences(sent[0], MARKER)).toBe(1);
    const messages = sent[0]?.messages ?? [];
    expect(JSON.stringify(messages[1])).toContain(MARKER);
    expect(JSON.stringify(messages[1])).toContain("Give a receipt.");
    expect(JSON.stringify(messages[3])).not.toContain(MARKER);
    const attached = sink.events.find(
      (event) => event.op === "coding-sidecar.gateway.skill-attached",
    );
    expect(attached?.extra).toMatchObject({
      runId: RUN_ID,
      skillRevision: skill?.revision,
      skillDigest: skill?.digest,
      skillByteCount: Buffer.byteLength(BODY),
    });
    expect(JSON.stringify(sink.events)).not.toContain(MARKER);
    expectActivityLogProof(
      "coding-sidecar.gateway.skill-attached.line",
      formatActivityLogProofLine(attached ?? {}),
    );
  });

  it("sends no skill text and records no attachment for a run that began without a selection", async () => {
    const sink = captureServerLog("info");
    const { store } = runStore();

    const { result, sent } = await dispatch(store);

    expect(result.status).toBe(200);
    expect(occurrences(sent[0], "Selected skill instructions")).toBe(0);
    expect(sink.events.some((event) => event.op === "coding-sidecar.gateway.skill-attached")).toBe(
      false,
    );
  });

  it("keeps the revision the run was bound to when the skill is replaced afterwards", async () => {
    const { store, skill } = runStore(BODY);
    if (skill === undefined) throw new Error("expected a selected skill");
    store.markdownSkills.replace(skill.id, skill.revision, {
      fileName: "audit.md",
      contentBase64: Buffer.from("# Audit method\nA REPLACED METHOD.\n").toString("base64"),
    });

    const { sent } = await dispatch(store);

    expect(occurrences(sent[0], MARKER)).toBe(1);
    expect(occurrences(sent[0], "A REPLACED METHOD")).toBe(0);
  });

  it("refuses the dispatch once the bound skill was deleted, before any provider call", async () => {
    const sink = captureServerLog("info");
    const { store, skill } = runStore(BODY);
    if (skill === undefined) throw new Error("expected a selected skill");
    store.markdownSkills.delete(skill.id, skill.revision);

    const { result, sent } = await dispatch(store);

    expect(result.status).toBe(409);
    expect(sent).toHaveLength(0);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
    ).toMatchObject({ reason: "skill-unavailable", runId: RUN_ID });
  });

  /**
   * The real gateway and its retry, with only the provider's HTTP replaced: the first attempt is
   * answered 503, `between` runs before that answer returns, and the retry is answered 200, as one
   * JSON answer or, for a streamed turn, as a stream.
   */
  async function dispatchWithRetry(
    store: ReturnType<typeof createInMemoryUiStore>,
    between: () => void,
    stream = false,
  ): Promise<{
    readonly result: RouteResult | typeof STREAMING;
    readonly bodies: string[];
    readonly streamed: string;
  }> {
    resetGatewayInstanceCacheForTests();
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit): Promise<Response> => {
        bodies.push(typeof init?.body === "string" ? init.body : "");
        if (bodies.length === 1) {
          between();
          return Promise.resolve(new Response("{}", { status: 503 }));
        }
        return Promise.resolve(
          stream
            ? providerSse([
                sseDelta({ content: "Receipt." }),
                sseFinish("stop"),
                "data: [DONE]\n\n",
              ])
            : new Response(
                JSON.stringify({
                  choices: [{ finish_reason: "stop", message: { content: "Receipt." } }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
        );
      }),
    );
    const response = mockResponse({ captureBody: true });
    try {
      const config = configValue(provider({ maxRetries: 1, retryBaseDelayMs: 1 }), capability());
      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "azure-coding-model",
            messages: [{ role: "user", content: "Give a receipt." }],
            tools: [],
            stream,
          }),
          res: response.res,
        },
        { ...depsValue(config), store },
      );
      return { result, bodies, streamed: response.body() };
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  }

  it.each([
    ["a buffered", false],
    ["a streamed", true],
  ])(
    "sends the bound skill once in every physical attempt of %s turn, a retry included",
    async (_label, stream) => {
      const { store } = runStore(BODY);

      const { result, bodies, streamed } = await dispatchWithRetry(store, () => undefined, stream);

      expect(bodies.map((body) => body.split(MARKER).length - 1)).toEqual([1, 1]);
      if (stream) {
        expect(result).toBe(STREAMING);
        expect(frameDeltas(streamed)).toContainEqual({ content: "Receipt." });
      } else {
        expect(result).toMatchObject({ status: 200 });
      }
    },
  );

  it("refuses the retry when the bound skill was deleted after the first attempt", async () => {
    const sink = captureServerLog("info");
    const { store, skill } = runStore(BODY);
    if (skill === undefined) throw new Error("expected a selected skill");

    const { result, bodies } = await dispatchWithRetry(store, () => {
      store.markdownSkills.delete(skill.id, skill.revision);
    });

    // The skill was current when the first attempt was sent; the retry is checked again and never
    // reaches the provider.
    expect(bodies).toHaveLength(1);
    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "SKILL_SELECTION_CHANGED" } },
    });
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
    ).toMatchObject({ reason: "skill-unavailable", runId: RUN_ID });
    expect(JSON.stringify(sink.events)).not.toContain(MARKER);
  });

  it("ends a streamed turn as rejected when the bound skill was deleted before its retry", async () => {
    const sink = captureServerLog("info");
    const { store, skill } = runStore(BODY);
    if (skill === undefined) throw new Error("expected a selected skill");

    const { result, bodies, streamed } = await dispatchWithRetry(
      store,
      () => {
        store.markdownSkills.delete(skill.id, skill.revision);
      },
      true,
    );

    expect(bodies).toHaveLength(1);
    expect(result).toBe(STREAMING);
    // A rejection, not a retryable fault: the runtime does not resend a turn the skill check refuses.
    expect(streamed).toContain("invalid_request_error");
    expect(streamed).not.toContain("Receipt.");
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
    ).toMatchObject({ reason: "skill-unavailable", runId: RUN_ID });
  });

  it("sends no further attempt once the run's capability is revoked", async () => {
    const sink = captureServerLog("info");
    const { store } = runStore(BODY);
    let revoked = false;
    const deps = (config: GatewayConfig): UiHandlerDeps => {
      const base = depsValue(config);
      const authenticator = base.runtimeCapabilityAuthenticator;
      return {
        ...base,
        store,
        runtimeCapabilityAuthenticator: {
          ...authenticator,
          authenticate: (capability: string, audience: "model-gateway" | "tool-facade") =>
            revoked ? { ok: false } : authenticator?.authenticate(capability, audience),
        },
      };
    };
    resetGatewayInstanceCacheForTests();
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => {
        calls += 1;
        revoked = true;
        return Promise.resolve(new Response("{}", { status: 503 }));
      }),
    );
    try {
      const config = configValue(provider({ maxRetries: 1, retryBaseDelayMs: 1 }), capability());
      const result = await handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({
          model: "azure-coding-model",
          messages: [{ role: "user", content: "Give a receipt." }],
          tools: [],
        }),
        deps(config),
      );
      expect(calls).toBe(1);
      expect(result).toMatchObject({ status: 401 });
      expect(
        sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
      ).toMatchObject({ reason: "capability-invalid", runId: RUN_ID });
    } finally {
      vi.unstubAllGlobals();
      resetGatewayInstanceCacheForTests();
    }
  });

  it("counts the skill against the prompt bound: a skill that does not fit refuses as overflow", async () => {
    const sink = captureServerLog("info");
    const { store } = runStore(`${BODY}${"Keep every step of this method in mind. ".repeat(600)}`);

    const { result, sent } = await dispatch(store, 8_192);

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "context_length_exceeded" } });
    expect(sent).toHaveLength(0);
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
    ).toMatchObject({ reason: "prompt-tokens-exceeded" });
  });
});

describe("configured thinking continuation (#4059)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });
  const nativeTools = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    },
  ];
  const tool = (
    id: string,
  ): { id: string; type: "function"; function: { name: string; arguments: string } } => ({
    id,
    type: "function",
    function: { name: "read_file", arguments: '{"path":"README.md"}' },
  });
  const reply = (
    index: number,
  ): {
    role: string;
    content: string;
    reasoning_content: string;
    tool_calls?: ReturnType<typeof tool>[];
  } => ({
    role: "assistant",
    content: index === 1 || index === 2 ? "" : `Answer ${String(index)}`,
    reasoning_content: `Reasoning for completed step ${String(index)}.`,
    ...(index === 1 || index === 2 ? { tool_calls: [tool(`call-${String(index)}`)] } : {}),
  });

  function thinkingDeps(): UiHandlerDeps {
    const deps: UiHandlerDeps = {
      ...liveDeps("run-thinking", {
        providers: [provider({ maxRetries: 0, reasoningContinuation: "required-with-tools" })],
        codingReasoningDisplay: "off",
      }),
      openCodeGatewayReadinessRegistry: createOpenCodeGatewayReadinessRegistry("native"),
    };
    const profile = resolveCodingSafeSidecarGatewayProfile(deps.config);
    if (profile.status !== "available") throw new Error("thinking fixture unavailable");
    deps.openCodeGatewayReadinessRegistry?.bindContinuationRoute(
      "run-thinking",
      profile.runMetadata.continuationRouteDigest,
    );
    return deps;
  }

  it.each(["endpoint", "deployment", "remove-policy"])(
    "refuses a reverified %s change during the same run before contacting the provider",
    async (change) => {
      const bodies: Record<string, unknown>[] = [];
      strictProvider(bodies);
      const deps = thinkingDeps();
      const original = deps.config;
      if (original === undefined) throw new Error("fixture config missing");
      const changed = original.providers.map((value) => ({
        ...value,
        ...(change === "endpoint" ? { baseUrl: "https://changed.example/v1" } : {}),
        ...(change === "deployment" ? { deploymentIdentitySha256: "d".repeat(64) } : {}),
        ...(change === "remove-policy" ? { reasoningContinuation: undefined } : {}),
      }));
      const config = { ...original, providers: changed };
      const result = await sendThinking(
        { ...deps, config },
        [{ role: "user", content: "Later request" }],
        false,
      );
      expect(result.result).toMatchObject({ status: 400 });
      expect(bodies).toHaveLength(0);
    },
  );

  it("retains route binding after the handshake and drops it only at final disposal", () => {
    const registry = createOpenCodeGatewayReadinessRegistry("native");
    const digest = "a".repeat(64);
    expect(registry.matchesContinuationRoute("run", digest)).toBe(false);
    registry.bindContinuationRoute("run", undefined);
    expect(registry.matchesContinuationRoute("run", digest)).toBe(false);
    expect(() => {
      registry.bindContinuationRoute("run", digest);
    }).toThrow(/cannot be rebound/u);
    registry.clear("run");
    registry.bindContinuationRoute("run", digest);
    registry.verifyObserved("run");
    registry.clear("run", true);
    expect(registry.matchesContinuationRoute("run", digest)).toBe(true);
    expect(registry.isVerified("run")).toBe(true);
    registry.clear("run");
    expect(registry.matchesContinuationRoute("run", digest)).toBe(false);
  });

  function strictProvider(bodies: Record<string, unknown>[]): void {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "") as Record<
          string,
          unknown
        >;
        const messages = body.messages as Record<string, unknown>[];
        const valid = messages
          .filter((message) => message.role === "assistant")
          .every((message, index) => message.reasoning_content === reply(index).reasoning_content);
        if (!valid) return Promise.resolve(new Response("{}", { status: 400 }));
        bodies.push(body);
        const message = reply(bodies.length - 1);
        const finishReason = "tool_calls" in message ? "tool_calls" : "stop";
        if (!body.stream)
          return Promise.resolve(
            new Response(JSON.stringify({ choices: [{ message, finish_reason: finishReason }] }), {
              headers: { "content-type": "application/json" },
            }),
          );
        return Promise.resolve(
          providerSse([
            sseDelta({
              role: "assistant",
              reasoning_content: message.reasoning_content.slice(0, 7),
            }),
            sseDelta({
              reasoning_content: message.reasoning_content.slice(7),
              content: message.content,
              ...("tool_calls" in message
                ? { tool_calls: message.tool_calls.map((call) => ({ index: 0, ...call })) }
                : {}),
            }),
            sseFinish(finishReason),
            "data: [DONE]\n\n",
          ]),
        );
      }),
    );
  }

  async function sendThinking(
    deps: UiHandlerDeps,
    messages: readonly unknown[],
    stream: boolean,
    tools = true,
  ): Promise<{ readonly result: RouteResult | typeof STREAMING; readonly response: MockResponse }> {
    const response = mockResponse({ captureBody: true });
    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          messages,
          stream,
          ...(tools ? { tools: nativeTools } : {}),
        }),
        res: response.res,
      },
      deps,
    );
    if (result !== STREAMING && result.status === 200) {
      response.res.writeHead(200);
      response.res.end();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { result, response };
  }

  it.each([false, true])(
    "preserves complete state across two tool rounds and a later user turn (stream=%s)",
    async (stream) => {
      const bodies: Record<string, unknown>[] = [];
      strictProvider(bodies);
      const deps = thinkingDeps();
      const history: unknown[] = [{ role: "user", content: "Inspect the project" }];
      try {
        for (let index = 0; index < 5; index++) {
          const { result } = await sendThinking(deps, history, stream);
          expect(
            typeof result === "symbol" ? 200 : result.status,
            `round ${String(index)}: ${JSON.stringify(result)}`,
          ).toBe(200);
          expect(bodies).toHaveLength(index + 1);
          history.push(reply(index));
          if (index === 1 || index === 2)
            history.push({
              role: "tool",
              tool_call_id: `call-${String(index)}`,
              content: "File observed",
            });
          else history.push({ role: "user", content: `Follow up ${String(index)}` });
        }
        const wire = bodies.at(-1)?.messages as Record<string, unknown>[];
        expect(
          wire
            .filter((message) => message.role === "assistant")
            .map((message) => message.reasoning_content),
        ).toEqual([0, 1, 2, 3].map((index) => reply(index).reasoning_content));
      } finally {
        deps.store.close();
      }
    },
  );

  it("refuses absent, conflicting and credential-bearing state before egress", async () => {
    const bodies: Record<string, unknown>[] = [];
    strictProvider(bodies);
    const deps = thinkingDeps();
    try {
      for (const assistant of [
        { role: "assistant", content: "A prior answer" },
        { ...reply(0), reasoning: "Conflicting state" },
        { ...reply(0), reasoning_content: "provider-secret" },
      ]) {
        const { result } = await sendThinking(
          deps,
          [
            { role: "user", content: "Inspect the project" },
            assistant,
            { role: "user", content: "Continue" },
          ],
          false,
        );
        expect(result).toMatchObject({ status: 400 });
      }
      expect(bodies).toHaveLength(0);
    } finally {
      deps.store.close();
    }
  });

  it.each([false, true])(
    "rejects successful output without required reasoning (stream=%s)",
    async (stream) => {
      for (const toolCall of [false, true]) {
        const deps = thinkingDeps();
        vi.stubGlobal(
          "fetch",
          vi.fn(() =>
            Promise.resolve(
              stream
                ? providerSse([
                    sseDelta({
                      role: "assistant",
                      content: "Answer",
                      ...(toolCall ? { tool_calls: [tool("call")] } : {}),
                    }),
                    sseFinish(toolCall ? "tool_calls" : "stop"),
                    "data: [DONE]\n\n",
                  ])
                : new Response(
                    JSON.stringify({
                      choices: [
                        {
                          finish_reason: toolCall ? "tool_calls" : "stop",
                          message: {
                            role: "assistant",
                            content: "Answer",
                            ...(toolCall ? { tool_calls: [tool("call")] } : {}),
                          },
                        },
                      ],
                    }),
                    { headers: { "content-type": "application/json" } },
                  ),
            ),
          ),
        );
        try {
          const { result, response } = await sendThinking(
            deps,
            [{ role: "user", content: "Inspect" }],
            stream,
          );
          if (typeof result === "symbol") {
            expect(response.body()).not.toContain('"finish_reason":"stop"');
            expect(response.body()).not.toContain('"finish_reason":"tool_calls"');
            expect(response.body()).toContain('"code":400');
          } else expect(result.status).toBe(400);
          expect(vi.mocked(fetch)).toHaveBeenCalledOnce();
        } finally {
          deps.store.close();
          resetGatewayInstanceCacheForTests();
        }
      }
    },
  );

  it.each(["stop", "length"])(
    "never merges failed required reasoning with a repair after %s",
    async (finishReason) => {
      const deps = thinkingDeps();
      const fetchImpl = vi.fn(() =>
        Promise.resolve(
          providerSse([
            sseDelta({ role: "assistant", reasoning_content: "Discarded physical attempt." }),
            sseFinish(finishReason),
            "data: [DONE]\n\n",
          ]),
        ),
      );
      vi.stubGlobal("fetch", fetchImpl);
      try {
        const { response } = await sendThinking(deps, [{ role: "user", content: "Inspect" }], true);
        expect(fetchImpl).toHaveBeenCalledOnce();
        expect(response.body()).not.toContain('"finish_reason":"stop"');
        expect(response.body()).not.toContain('"finish_reason":"length"');
        expect(response.body()).toMatch(/"finish_reason":"error"|invalid_request_error/u);
      } finally {
        deps.store.close();
      }
    },
  );

  it.each([false, true])(
    "refuses a complete reasoning passage above its own byte allowance (stream=%s)",
    async (stream) => {
      const deps = thinkingDeps();
      const profile = resolveCodingSafeSidecarGatewayProfile(deps.config);
      if (profile.status !== "available") throw new Error("fixture profile missing");
      // Owner decision 2026-11-24: the reasoning allowance is eight bytes per output token.
      const reasoning = "r".repeat(profile.runMetadata.maxOutputTokens * 8 + 1);
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            stream
              ? providerSse([
                  sseDelta({ role: "assistant", reasoning_content: reasoning }),
                  sseDelta({ content: "Answer" }),
                  sseFinish("stop"),
                  "data: [DONE]\n\n",
                ])
              : new Response(
                  JSON.stringify({
                    choices: [
                      {
                        message: {
                          role: "assistant",
                          content: "Answer",
                          reasoning_content: reasoning,
                        },
                        finish_reason: "stop",
                      },
                    ],
                  }),
                  { headers: { "content-type": "application/json" } },
                ),
          ),
        ),
      );
      try {
        const { result, response } = await sendThinking(
          deps,
          [{ role: "user", content: "Inspect" }],
          stream,
        );
        if (typeof result === "symbol") {
          expect(response.body()).not.toContain('"finish_reason":"stop"');
          expect(response.body()).toContain('"finish_reason":"error"');
        } else expect(result.status).not.toBe(200);
      } finally {
        deps.store.close();
      }
    },
  );

  // Owner decision 2026-11-24: a reasoning of six bytes per allowed token (above the former four,
  // below the eight-byte allowance) is a legitimate reasoning, never a refused answer.
  it.each([false, true])(
    "delivers a complete reasoning passage within eight bytes per allowed token (stream=%s)",
    async (stream) => {
      const deps = thinkingDeps();
      const profile = resolveCodingSafeSidecarGatewayProfile(deps.config);
      if (profile.status !== "available") throw new Error("fixture profile missing");
      const reasoning = "r".repeat(profile.runMetadata.maxOutputTokens * 6);
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            stream
              ? providerSse([
                  sseDelta({ role: "assistant", reasoning_content: reasoning }),
                  sseDelta({ content: "Answer" }),
                  sseFinish("stop"),
                  "data: [DONE]\n\n",
                ])
              : new Response(
                  JSON.stringify({
                    choices: [
                      {
                        message: {
                          role: "assistant",
                          content: "Answer",
                          reasoning_content: reasoning,
                        },
                        finish_reason: "stop",
                      },
                    ],
                  }),
                  { headers: { "content-type": "application/json" } },
                ),
          ),
        ),
      );
      try {
        const { result, response } = await sendThinking(
          deps,
          [{ role: "user", content: "Inspect" }],
          stream,
        );
        if (typeof result === "symbol") {
          expect(response.body()).toContain('"finish_reason":"stop"');
          expect(response.body()).not.toContain('"finish_reason":"error"');
        } else expect(result.status).toBe(200);
      } finally {
        deps.store.close();
      }
    },
  );

  it.each([false, true])(
    "refuses opaque output containing another configured credential (stream=%s)",
    async (stream) => {
      const secret = "synthetic-private-env-credential";
      const deps = { ...thinkingDeps(), env: { KEIKO_DEFAULT_API_KEY: secret } };
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            stream
              ? providerSse([
                  sseDelta({ role: "assistant", reasoning_content: `State ${secret}` }),
                  sseDelta({ content: "Answer" }),
                  sseFinish("stop"),
                  "data: [DONE]\n\n",
                ])
              : new Response(
                  JSON.stringify({
                    choices: [
                      {
                        message: {
                          role: "assistant",
                          content: "Answer",
                          reasoning_content: `State ${secret}`,
                        },
                        finish_reason: "stop",
                      },
                    ],
                  }),
                  { headers: { "content-type": "application/json" } },
                ),
          ),
        ),
      );
      try {
        const { result, response } = await sendThinking(
          deps,
          [{ role: "user", content: "Inspect" }],
          stream,
        );
        if (typeof result === "symbol") {
          expect(response.body()).not.toContain('"finish_reason":"stop"');
          expect(response.body()).not.toContain(secret);
        } else expect(result.status).not.toBe(200);
      } finally {
        deps.store.close();
      }
    },
  );
  it.each(["aborted", "insufficient_system_resource"])(
    "never publishes %s partial state as a successful continuation",
    async (finishReason) => {
      for (const stream of [false, true]) {
        const deps = thinkingDeps();
        vi.stubGlobal(
          "fetch",
          vi.fn(() =>
            Promise.resolve(
              stream
                ? providerSse([
                    sseDelta({
                      role: "assistant",
                      reasoning_content: "Partial reasoning",
                      content: "Partial answer",
                    }),
                    sseFinish(finishReason),
                    "data: [DONE]\n\n",
                  ])
                : new Response(
                    JSON.stringify({
                      choices: [
                        {
                          message: {
                            role: "assistant",
                            content: "Partial answer",
                            reasoning_content: "Partial reasoning",
                          },
                          finish_reason: finishReason,
                        },
                      ],
                    }),
                    { headers: { "content-type": "application/json" } },
                  ),
            ),
          ),
        );
        try {
          const { result, response } = await sendThinking(
            deps,
            [{ role: "user", content: "Inspect" }],
            stream,
          );
          const wire = typeof result === "symbol" ? response.body() : JSON.stringify(result.body);
          expect(wire).not.toContain('"finish_reason":"stop"');
          expect(wire).toContain('"finish_reason":"error"');
        } finally {
          deps.store.close();
          resetGatewayInstanceCacheForTests();
        }
      }
    },
  );
});

describe("coding sidecar completed reasoning continuation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  it.each(["on", "off"] as const)(
    "restores provider reasoning independently of runtime echoes with display %s",
    async (codingReasoningDisplay) => {
      const bodies: Record<string, unknown>[] = [];
      const call = {
        id: "call-q",
        type: "function",
        function: { name: "question", arguments: '{"questions":[]}' },
      };
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: unknown, init?: RequestInit) => {
          bodies.push(
            JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
              string,
              unknown
            >,
          );
          return Promise.resolve(
            providerSse(
              bodies.length === 1
                ? [
                    sseDelta({
                      role: "assistant",
                      reasoning_content: "Completed provider thinking.",
                      content: "Asking first.",
                    }),
                    sseDelta({ tool_calls: [{ index: 0, ...call }] }),
                    sseFinish("tool_calls"),
                    "data: [DONE]\n\n",
                  ]
                : [
                    sseDelta({ role: "assistant", content: "Verified." }),
                    sseFinish("stop"),
                    "data: [DONE]\n\n",
                  ],
            ),
          );
        }),
      );
      const deps = liveDeps("run-required-history", {
        providers: [provider({ reasoningHistory: "required-with-tools" })],
        codingReasoningDisplay,
      });
      const first = mockResponse({ captureBody: true });
      expect(await handleCodingSidecarGatewayChatCompletions(liveTurnContext(first), deps)).toBe(
        STREAMING,
      );
      const second = mockResponse({ captureBody: true });
      const context = {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          tools: modelVisibleTools(),
          messages: [
            { role: "user", content: "fix the parser" },
            {
              role: "assistant",
              content: "",
              reasoning_content: "Failed attempt's runtime-only reasoning.",
            },
            {
              role: "assistant",
              content: "Asking first.",
              reasoning_content: "Forged echo.",
              tool_calls: [call],
            },
            { role: "tool", content: "Continue.", tool_call_id: "call-q" },
          ],
        }),
        res: second.res,
      };
      expect(await handleCodingSidecarGatewayChatCompletions(context, deps)).toBe(STREAMING);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]?.messages).toEqual([
        { role: "user", content: "fix the parser" },
        {
          role: "assistant",
          content: "Asking first.",
          reasoning_content: "Completed provider thinking.",
          tool_calls: [call],
        },
        { role: "tool", content: "Continue.", tool_call_id: "call-q" },
      ]);
      expect(JSON.stringify(bodies)).not.toContain("Forged echo.");
      expect(JSON.stringify(bodies)).not.toContain("runtime-only reasoning");
      if (codingReasoningDisplay === "off")
        expect(first.body()).not.toContain("Completed provider thinking.");
    },
  );
});

it("reports a rejection after a live stream has opened", async () => {
  const sink = captureServerLog("warn");
  const response = mockResponse({ captureBody: true });
  const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
    await Promise.resolve();
    yield { type: "delta", token: "Visible partial answer.\nMore." };
    throw new ProviderError("synthetic rejection", 400);
  };
  try {
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-live-history-unavailable" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 5 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    };
    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          tools: modelVisibleTools(),
          messages: [{ role: "user", content: "synthetic" }],
        }),
        res: response.res,
      },
      deps,
    );
    expect(result).toBe(STREAMING);
    expect(response.body()).toContain("Visible partial answer.");
    expect(response.body()).toContain("The model provider rejected this turn.");
    expect(response.body()).not.toContain('"finish_reason":"error"');
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ runtimeRetry: "refused" });
  } finally {
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  }
});
it("reports a rejection after a live stream has opened when the answer is a single line", async () => {
  const sink = captureServerLog("warn");
  const response = mockResponse({ captureBody: true });
  const stream = async function* (): AsyncGenerator<GatewayStreamChunk> {
    await Promise.resolve();
    yield { type: "delta", token: "Visible partial answer." };
    throw new ProviderError("synthetic rejection", 400);
  };
  try {
    const deps = {
      ...runtimeGatewayDeps(
        () => ({ ok: true, binding: { runId: "run-live-history-unavailable-single" } }),
        undefined,
        createOpenCodeGatewayReadinessRegistry(),
        (): (() => AsyncIterable<GatewayStreamChunk>) => (): AsyncIterable<GatewayStreamChunk> =>
          stream(),
      ),
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 5 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    };
    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          tools: modelVisibleTools(),
          messages: [{ role: "user", content: "synthetic" }],
        }),
        res: response.res,
      },
      deps,
    );
    expect(result).toBe(STREAMING);
    expect(response.body()).toContain("Visible partial answer.");
    expect(response.body()).toContain("The model provider rejected this turn.");
    expect(response.body()).not.toContain('"finish_reason":"error"');
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.turn-failed")?.extra,
    ).toMatchObject({ runtimeRetry: "refused" });
  } finally {
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  }
});

it("goes on with earlier steps as text where their reasoning is gone", async () => {
  const bodies: string[] = [];
  vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
    bodies.push(typeof init?.body === "string" ? init.body : "");
    return Promise.resolve(
      new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "Next." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  });
  try {
    resetGatewayInstanceCacheForTests();
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        tools: modelVisibleTools(),
        messages: [
          { role: "user", content: "Earlier task." },
          { role: "assistant", content: "Earlier answer.", reasoning_content: "Untrusted echo." },
          { role: "user", content: "Continue." },
        ],
      }),
      liveDeps("run-missing-history", {
        providers: [provider({ reasoningHistory: "required-with-tools" })],
      }),
    );
    expect(result).toMatchObject({ status: 200 });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("Earlier answer.");
    expect(bodies[0]).not.toContain("Untrusted echo.");
    expect(bodies[0]).not.toContain('"role":"assistant"');
  } finally {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  }
});

// ─── O-1: route admission calibrated from the provider's reported prompt usage ──────────────────
// The local tokenizer over-counts repetitive tool output (about +65% measured live), so the route
// used to refuse prompts that fit. A request extending one whose real usage is known is admitted
// against that usage plus the estimated growth; a true overflow is still refused.
describe("coding-sidecar gateway route prompt calibration", () => {
  afterEach(resetServerLogger);

  function repetitive(tokens: number): string {
    const line = "trace 1 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n";
    const sample = 2_000;
    const perLine =
      countGatewayPromptTokens({ messages: [{ role: "user", content: line.repeat(sample) }] }) /
      sample;
    return line.repeat(Math.ceil(tokens / perLine));
  }

  interface Message {
    role: "user" | "assistant";
    content: string;
  }
  const firstTurn = (): Message[] => [
    { role: "user", content: "run the trace" },
    { role: "assistant", content: "running" },
    { role: "user", content: repetitive(95_000) },
  ];
  const extend = (messages: Message[], tokens: number): Message[] => [
    ...messages,
    { role: "assistant", content: "done" },
    { role: "user", content: repetitive(tokens) },
  ];

  function send(
    messages: Message[],
    reportedPromptTokens: number,
  ): ReturnType<typeof handleCodingSidecarGatewayChatCompletions> {
    const reply = {
      ...assistantResponse("azure-coding-model"),
      usage: { ...assistantResponse("x").usage, promptTokens: reportedPromptTokens },
    };
    return handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({ model: "azure-coding-model", messages, tools: [] }),
      depsValue(configValue(provider(), capability()), () => vi.fn(() => Promise.resolve(reply))),
    );
  }

  it("refuses a prompt over the bound when no usage of its prefix is known", async () => {
    const sink = captureServerLog("info");
    const result = await send(extend(firstTurn(), 30_000), 1);
    expect(result).toMatchObject({
      status: 400,
      body: { error: { code: "context_length_exceeded" } },
    });
    const rejected = sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected");
    expect(rejected?.extra).toMatchObject({
      reason: "prompt-tokens-exceeded",
      promptEstimateSource: "local",
    });
  });

  it("admits the same prompt after one calibrated turn, and refuses a true overflow", async () => {
    const sink = captureServerLog("info");
    const first = firstTurn();
    expect(await send(first, 60_250)).toMatchObject({ status: 200 });
    const second = extend(first, 30_000);
    expect(await send(second, 61_000)).toMatchObject({ status: 200 });
    const validated = sink.events.filter(
      (event) => event.op === "coding-sidecar.gateway.request-validated",
    );
    expect(validated.at(-1)?.extra).toMatchObject({ promptEstimateSource: "usage-calibrated" });
    const calibrated = validated.at(-1)?.extra?.estimatedPromptTokens as number;
    expect(calibrated).toBeLessThan(validated.at(-1)?.extra?.localPromptTokens as number);
    expect(calibrated).toBeGreaterThan(60_250);
    const overflow = await send(extend(second, 90_000), 1);
    expect(overflow).toMatchObject({
      status: 400,
      body: { error: { code: "context_length_exceeded" } },
    });
    expect(
      sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
    ).toMatchObject({ reason: "prompt-tokens-exceeded", promptEstimateSource: "usage-calibrated" });
  });

  // A cache-exclusive provider reports only the uncached part as prompt_tokens; the adapter puts the
  // whole footprint in totalPromptTokens. Calibration, the run's context size and the settlement
  // read that normalized total in the buffered AND the streamed path, and an ambiguous cache layout
  // is never calibrated from.
  describe.each([
    { label: "buffered JSON", stream: false },
    { label: "streamed SSE", stream: true },
  ])("cache-exclusive usage, $label", ({ stream }) => {
    afterEach(() => {
      vi.restoreAllMocks();
      resetGatewayInstanceCacheForTests();
    });

    async function turn(
      messages: Message[],
      usage: Partial<NormalizedResponse["usage"]>,
      observed: number[] = [],
      settled: { reserved: number; actual: number }[] = [],
    ): Promise<unknown> {
      resetGatewayInstanceCacheForTests();
      const reply = {
        ...assistantResponse("azure-coding-model"),
        usage: { ...assistantResponse("x").usage, ...usage },
      };
      vi.spyOn(Gateway.prototype, "chat").mockImplementation(() => Promise.resolve(reply));
      vi.spyOn(Gateway.prototype, "chatStream").mockImplementation(() => streamedResponse(reply));
      const deps = depsValue(configValue(provider(), capability()));
      return handleCodingSidecarGatewayChatCompletions(
        authenticatedContext({ model: "azure-coding-model", stream, messages, tools: [] }),
        {
          ...deps,
          runtimeCapabilityAuthenticator: {
            ...deps.runtimeCapabilityAuthenticator,
            observeProviderPromptTokens: (_capability: string, tokens: number): void => {
              observed.push(tokens);
            },
            settlePromptTokens: (_capability: string, reserved: number, actual: number) => {
              settled.push({ reserved, actual });
              return { ok: true };
            },
          } as unknown as NonNullable<UiHandlerDeps["runtimeCapabilityAuthenticator"]>,
        },
      );
    }

    it("calibrates and observes the total prompt count, not the uncached part", async () => {
      const sink = captureServerLog("info");
      const observed: number[] = [];
      const settled: { reserved: number; actual: number }[] = [];
      const first = firstTurn();
      await turn(first, { promptTokens: 5_000, totalPromptTokens: 60_250 }, observed, settled);
      expect(observed).toEqual([60_250]);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.actual).toBe(60_250);
      await turn(extend(first, 30_000), { promptTokens: 5_000, totalPromptTokens: 61_000 });
      const validated = sink.events.filter(
        (event) => event.op === "coding-sidecar.gateway.request-validated",
      );
      expect(validated.at(-1)?.extra).toMatchObject({ promptEstimateSource: "usage-calibrated" });
    });

    it("never calibrates from a report whose cache layout is ambiguous", async () => {
      const sink = captureServerLog("info");
      const first = firstTurn();
      const observed: number[] = [];
      const settled: { reserved: number; actual: number }[] = [];
      await turn(
        first,
        { promptTokens: 60_250, promptCacheLayoutAmbiguous: true },
        observed,
        settled,
      );
      // The figure is the prompt or only its uncached part: it is not the run's measured context
      // size, and the call settles on the reserved estimate rather than as provider-reported.
      expect(observed).toEqual([]);
      expect(settled).toHaveLength(1);
      expect(settled[0]?.actual).toBe(settled[0]?.reserved);
      expect(settled[0]?.actual).not.toBe(60_250);
      const second = await turn(extend(first, 30_000), { promptTokens: 61_000 });
      expect(second).toMatchObject({ status: 400 });
      expect(
        sink.events.find((event) => event.op === "coding-sidecar.gateway.rejected")?.extra,
      ).toMatchObject({ promptEstimateSource: "local" });
    });
  });
});

// Live defect M-1: a model that ends its turn with a tool call written as TEXT (`<shell .../>`,
// `<tool_call>{...}</tool_call>`) and no native tool call. The runtime reads that as the end of the
// turn, so the gateway re-requests the model once or twice with a fixed hint, never hands the markup
// to the runtime when that succeeds, and never executes anything parsed from the text.
describe("coding sidecar gateway textual tool-call recovery (M-1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetGatewayInstanceCacheForTests();
    resetServerLogger();
  });

  // The REAL native catalog the sidecar sees: the pinned OpenCode advertisement, with its own tool
  // names (`todowrite`, `shell`, …) and parameter schemas.
  const NATIVE_RECOVERY_TOOLS = PINNED_NATIVE_TOOLS.filter(
    (tool) => !tool.name.startsWith("keiko_"),
  ).map((tool) => ({
    type: "function" as const,
    function: { name: tool.name, description: "", parameters: tool.parameters },
  }));
  // The answer observed live (M-1, Gemma 4 31B): a plan written as `<todo>` elements, then the call.
  const GEMMA_MARKUP = `<todo> <todo content="Verify the fix by running npm test" status="in_progress"/> <todo content="Commit the fix" status="pending"/> </todo>\n<shell command="npm test | tail -n 1" />`;
  const QWEN_MARKUP = `<tool_call>\n{"name": "shell", "arguments": {"command": "git commit -am fix"}}\n</tool_call>`;
  const lineOf = (events: readonly ServerLogEvent[], op: string): ServerLogEvent | undefined =>
    events.find((event) => event.op === op);
  const TASK_MESSAGES = [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "fix the bug, run npm test, then commit" },
  ];
  const textual = (content: string): NormalizedResponse => ({
    ...assistantResponse("azure-coding-model"),
    content,
  });
  const nativeCall = (command = "git commit -am fix"): NormalizedResponse => ({
    ...assistantResponse("azure-coding-model"),
    content: "",
    finishReason: "tool_calls",
    toolCalls: [{ id: "call-1", name: "shell", arguments: { command } }],
  });

  const settlements = vi.fn(() => ({ ok: true }));

  function recoveryDeps(
    chat: (request: GatewayRequest) => Promise<NormalizedResponse>,
    stream: (request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>,
    readiness = createOpenCodeGatewayReadinessRegistry("native"),
  ): UiHandlerDeps {
    const base = runtimeGatewayDeps(
      () => ({ ok: true, binding: { runId: "run-textual-recovery" } }),
      () => chat,
      readiness,
      () => stream,
    );
    return {
      ...base,
      runtimeCapabilityAuthenticator: {
        ...base.runtimeCapabilityAuthenticator,
        settlePromptTokens: settlements,
      } as unknown as UiHandlerDeps["runtimeCapabilityAuthenticator"],
      codingRuntimeOrchestrator: {
        getSnapshot: () => ({ state: "running", revision: 9 }),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
    };
  }

  interface Sequence {
    readonly requests: GatewayRequest[];
    readonly chat: (request: GatewayRequest) => Promise<NormalizedResponse>;
    readonly stream: (request: GatewayRequest) => AsyncIterable<GatewayStreamChunk>;
  }

  // An `Error` among the answers is a request that fails (a failing retry).
  function sequence(answers: readonly (NormalizedResponse | Error)[]): Sequence {
    const requests: GatewayRequest[] = [];
    const next = (request: GatewayRequest): NormalizedResponse | Error => {
      requests.push(request);
      return answers[Math.min(requests.length, answers.length) - 1] ?? textual("");
    };
    return {
      requests,
      chat: (request): Promise<NormalizedResponse> => {
        const answer = next(request);
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
      stream: (request): AsyncIterable<GatewayStreamChunk> => {
        const answer = next(request);
        return answer instanceof Error ? failingStream(answer) : streamedResponse(answer);
      },
    };
  }

  async function* failingStream(error: Error): AsyncGenerator<GatewayStreamChunk> {
    await Promise.resolve();
    yield* [];
    throw error;
  }

  // The hint rides at the end of the LAST message: no message is added or reordered and every
  // earlier byte (the prompt prefix the provider caches) is unchanged.
  const hasHint = (request: GatewayRequest | undefined): boolean =>
    request?.messages.at(-1)?.content.includes("native tool-calling interface") === true;

  async function buffered(answers: readonly (NormalizedResponse | Error)[]): Promise<{
    readonly result: RouteResult | typeof STREAMING;
    readonly seq: Sequence;
    readonly sink: BufferedServerLogSink;
  }> {
    const sink = captureServerLog("info");
    const seq = sequence(answers);
    const result = await handleCodingSidecarGatewayChatCompletions(
      authenticatedContext({
        model: "coding",
        messages: TASK_MESSAGES,
        tools: NATIVE_RECOVERY_TOOLS,
      }),
      recoveryDeps(seq.chat, seq.stream),
    );
    return { result, seq, sink };
  }

  async function live(answers: readonly (NormalizedResponse | Error)[]): Promise<{
    readonly body: string;
    readonly seq: Sequence;
    readonly sink: BufferedServerLogSink;
  }> {
    const sink = captureServerLog("info");
    const seq = sequence(answers);
    const response = mockResponse({ captureBody: true });
    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: TASK_MESSAGES,
          tools: NATIVE_RECOVERY_TOOLS,
        }),
        res: response.res,
      },
      recoveryDeps(seq.chat, seq.stream),
    );
    expect(result).toBe(STREAMING);
    return { body: response.body(), seq, sink };
  }

  function rejectedDiscoverCall(streamed: boolean): Response {
    const message = {
      content: "",
      tool_calls: [
        {
          index: 0,
          id: "discarded-fixture",
          type: "function",
          function: {
            name: "keiko_workspace_discover",
            arguments: JSON.stringify({
              mode: "keywords",
              directory: "",
              query: "fixture",
              maxResults: "many",
            }),
          },
        },
      ],
    };
    const usage = { prompt_tokens: 100, cache_read_input_tokens: 900, completion_tokens: 7 };
    if (!streamed) {
      return Response.json({ choices: [{ message, finish_reason: "tool_calls" }], usage });
    }
    const chunks = [
      { choices: [{ delta: message, finish_reason: "tool_calls" }] },
      { choices: [], usage },
    ];
    return new Response(
      chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  }

  it.each([
    ["buffered", false],
    ["live", true],
  ] as const)(
    "settles discarded provider usage once when a %s gateway correction fails",
    async (_path, stream) => {
      const sink = captureServerLog("info");
      const calls: string[] = [];
      const gateway = new Gateway(
        configValue(provider({ maxRetries: 1 }), capability({ streaming: stream })),
        {
          clock: { now: Date.now, sleep: (): Promise<void> => Promise.resolve() },
          fetchImpl: (_url, init): Promise<Response> => {
            if (typeof init?.body !== "string")
              throw new TypeError("Expected a JSON request body.");
            calls.push(init.body);
            return Promise.resolve(
              calls.length === 1
                ? rejectedDiscoverCall(stream)
                : new Response("synthetic-provider-terminal", { status: 400 }),
            );
          },
        },
      );
      const response = mockResponse({ captureBody: true });
      settlements.mockClear();
      const result = await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            stream,
            messages: TASK_MESSAGES,
            tools: modelVisibleTools(),
          }),
          res: response.res,
        },
        recoveryDeps(
          (request) => gateway.chat(request),
          (request) => gateway.chatStream(request),
          createOpenCodeGatewayReadinessRegistry(),
        ),
      );

      expect(calls.map((body) => body.includes('"stream":true'))).toEqual([stream, stream]);
      expect(calls[1]).toContain("Retry tool call discarded-fixture");
      if (stream) {
        expect(result).toBe(STREAMING);
        expect(response.body()).toContain("The model provider rejected this turn.");
      } else {
        expect(result).toMatchObject({ status: 400 });
      }
      expect(settlements).toHaveBeenCalledTimes(1);
      const [, reserved, settled] = settlements.mock.calls[0] as unknown as [
        string,
        number,
        number,
      ];
      expect(settled).toBe(reserved + 1_000);
      expect(
        sink.events.filter((event) => event.op === "coding-sidecar.gateway.usage-settled"),
      ).toMatchObject([
        {
          extra: {
            completionTokens: 0,
            promptSource: "reserved-estimate",
            discardedAttemptCount: 1,
            discardedPromptTokens: 1_000,
            discardedCompletionTokens: 7,
          },
        },
      ]);
      expect(JSON.stringify(sink.events)).not.toContain("synthetic-provider-terminal");
    },
  );

  // A model that names a tool it was not offered, or sends arguments the tool does not take, gets a
  // refused result from the runtime; the next request tells it what was wrong (ADR-0003, #4944).
  const UNOFFERED_RESULT =
    '{"error":{"type":"tool.execution","message":"No tool named \\"shell\\" is currently available. Please use a tool from the available tool list."},"content":[]}';

  function mistakenRound(
    id: string,
    name = "bash",
    args = '{"command":"PRIVATE_ARGUMENT"}',
    result = UNOFFERED_RESULT,
  ): readonly Record<string, unknown>[] {
    return [
      {
        role: "assistant",
        content: "Let me look.",
        tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
      },
      { role: "tool", tool_call_id: id, content: result },
    ];
  }

  interface MistakeCase {
    readonly profile: "direct" | "native";
    readonly stream: boolean;
  }
  const MISTAKE_CASES: readonly MistakeCase[] = [
    { profile: "direct", stream: false },
    { profile: "direct", stream: true },
    { profile: "native", stream: false },
    { profile: "native", stream: true },
  ];

  /** One request through the production route and gateway; only the provider's answer is fixed. */
  async function askAfterMistakes(
    { profile, stream }: MistakeCase,
    history: readonly Record<string, unknown>[],
    answer: () => Response = () => textualProviderAnswer(stream, "Done.", { completion_tokens: 2 }),
  ): Promise<{
    readonly sent: readonly string[];
    readonly body: string;
    readonly result: Awaited<ReturnType<typeof handleCodingSidecarGatewayChatCompletions>>;
    readonly sink: BufferedServerLogSink;
  }> {
    const sink = captureServerLog("info");
    const sent: string[] = [];
    const gateway = new Gateway(
      configValue(provider({ maxRetries: 0 }), capability({ streaming: stream })),
      {
        log: sink,
        clock: { now: Date.now, sleep: (): Promise<void> => Promise.resolve() },
        fetchImpl: (_url, init): Promise<Response> => {
          if (typeof init?.body !== "string") throw new TypeError("Expected a JSON request body.");
          sent.push(init.body);
          return Promise.resolve(answer());
        },
      },
    );
    const response = mockResponse({ captureBody: true });
    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream,
          messages: [...TASK_MESSAGES, ...history],
          tools: profile === "native" ? NATIVE_RECOVERY_TOOLS : modelVisibleTools(),
        }),
        res: response.res,
      },
      recoveryDeps(
        (request) => gateway.chat(request),
        (request) => gateway.chatStream(request),
        createOpenCodeGatewayReadinessRegistry(profile),
      ),
    );
    return { sent, body: response.body(), result, sink };
  }

  function sentToolResults(body: string | undefined): readonly string[] {
    const { messages } = JSON.parse(body ?? "{}") as {
      readonly messages: readonly { readonly role: string; readonly content: string }[];
    };
    return messages.filter((message) => message.role === "tool").map((message) => message.content);
  }

  it.each(MISTAKE_CASES)(
    "tells the model what is offered after an unoffered call ($profile, stream $stream)",
    async (mistake) => {
      const first = await askAfterMistakes(mistake, mistakenRound("call-1"));
      const [corrected] = sentToolResults(first.sent[0]);

      expect(corrected?.startsWith(UNOFFERED_RESULT)).toBe(true);
      expect(corrected).toMatch(/not offered/u);
      expect(corrected).toContain(mistake.profile === "native" ? "shell" : "keiko_workspace_read");
      expect(corrected).not.toContain("PRIVATE_ARGUMENT");
      expect(
        lineOf(first.sink.events, "coding-sidecar.gateway.request-validated")?.extra,
      ).toMatchObject({ correctedToolCallCount: 1, mistakenToolRoundCount: 1 });
      expect(lineOf(first.sink.events, "coding-sidecar.gateway.turn-failed")).toBeUndefined();

      // The earlier round keeps its text, so a provider's prompt cache stays valid.
      const second = await askAfterMistakes(mistake, [
        ...mistakenRound("call-1"),
        ...mistakenRound("call-2"),
      ]);
      expect(sentToolResults(second.sent[0])[0]).toBe(corrected);
    },
  );

  it("counts the added text in the prompt it admits", async () => {
    const [native] = MISTAKE_CASES.filter((entry) => entry.profile === "native");
    if (native === undefined) throw new TypeError("missing case");
    const estimate = async (result: string): Promise<number> => {
      const { sink } = await askAfterMistakes(native, mistakenRound("c", "bash", "{}", result));
      const line = lineOf(sink.events, "coding-sidecar.gateway.request-validated");
      return line?.extra?.estimatedPromptTokens as number;
    };
    // The same bytes, once as a refusal and once as a tool's ordinary output.
    const plain = UNOFFERED_RESULT.replace('"error"', '"other"');
    expect(await estimate(UNOFFERED_RESULT)).toBeGreaterThan(await estimate(plain));
  });

  it.each(MISTAKE_CASES)(
    "ends a turn that only repeats its mistakes, and not one round earlier ($profile, stream $stream)",
    async (mistake) => {
      const rounds = (count: number): readonly Record<string, unknown>[] =>
        Array.from({ length: count }, (_, index) => mistakenRound(`call-${String(index)}`)).flat();
      const below = await askAfterMistakes(mistake, rounds(MODEL_MISTAKE_ROUND_BOUND - 1));
      expect(below.sent).toHaveLength(1);

      const reached = await askAfterMistakes(mistake, rounds(MODEL_MISTAKE_ROUND_BOUND));
      expect(reached.sent).toEqual([]);
      expect(
        lineOf(reached.sink.events, "coding-sidecar.gateway.turn-failed")?.extra,
      ).toMatchObject({ failureCode: "invalid-tool-call" });

      // A message of the person starts the count again, so the conversation goes on.
      const resumed = await askAfterMistakes(mistake, [
        ...rounds(MODEL_MISTAKE_ROUND_BOUND),
        { role: "user", content: "Please go on." },
      ]);
      expect(resumed.sent).toHaveLength(1);
    },
  );

  function mistakenProviderAnswer(stream: boolean, name: string, args: string): Response {
    const message = {
      content: "Let me look.",
      tool_calls: [
        { index: 0, id: "mistake", type: "function", function: { name, arguments: args } },
      ],
    };
    const usage = { prompt_tokens: 10, completion_tokens: 5 };
    if (!stream) {
      return Response.json({ choices: [{ message, finish_reason: "tool_calls" }], usage });
    }
    const chunks = [
      { choices: [{ delta: { content: message.content }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: message.tool_calls }, finish_reason: "tool_calls" }] },
      { choices: [], usage },
    ];
    return new Response(
      chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  }

  it.each(
    MISTAKE_CASES.flatMap((mistake) => [
      { ...mistake, name: "bash", args: '{"command":"ls"}' },
      { ...mistake, name: "UNREADABLE", args: '{"path": "a.txt' },
      { ...mistake, name: "INCOMPLETE", args: "{}" },
    ]),
  )(
    "hands the mistaken call $name to the runtime as the model wrote it ($profile, stream $stream)",
    async ({ profile, stream, name, args }) => {
      const offered = profile === "native" ? "read" : "keiko_workspace_read";
      const called = name === "bash" ? name : offered;
      const { result, body, sink } = await askAfterMistakes({ profile, stream }, [], () =>
        mistakenProviderAnswer(stream, called, args),
      );

      const answer = stream ? body : JSON.stringify(result);
      expect(answer).toContain(JSON.stringify({ name: called, arguments: args }));
      // The native transport forwards every readable call by name and has nothing to hand back.
      const forwarded = profile === "native" && name !== "UNREADABLE";
      expect(
        sink.events.filter((event) => event.op === "gateway.tool-catalog.handed-back"),
      ).toHaveLength(forwarded ? 0 : 1);
      expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")).toBeUndefined();
    },
  );

  function textualProviderAnswer(
    stream: boolean,
    content: string,
    usage: { readonly prompt_tokens?: number; readonly completion_tokens: number },
  ): Response {
    if (!stream) {
      return Response.json({
        choices: [{ message: { content }, finish_reason: "stop" }],
        usage,
      });
    }
    const chunks = [
      { choices: [{ delta: { content }, finish_reason: "stop" }] },
      { choices: [], usage },
    ];
    return new Response(
      chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  }

  it.each([
    { mode: "buffered", stream: false, promptTokens: undefined },
    { mode: "buffered", stream: false, promptTokens: 0 },
    { mode: "live", stream: true, promptTokens: undefined },
    { mode: "live", stream: true, promptTokens: 0 },
  ])(
    "distinguishes unobserved prompt usage from explicit zero in a $mode textual retry ($promptTokens)",
    async ({ stream, promptTokens }) => {
      const sink = captureServerLog("info");
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          textualProviderAnswer(stream, GEMMA_MARKUP, {
            completion_tokens: 7,
            ...(promptTokens === undefined ? {} : { prompt_tokens: promptTokens }),
          }),
        )
        .mockResolvedValueOnce(
          textualProviderAnswer(stream, "The file is ready.", {
            prompt_tokens: 120,
            completion_tokens: 10,
          }),
        );
      const gateway = new Gateway(
        configValue(provider({ maxRetries: 0 }), capability({ streaming: stream })),
        { fetchImpl },
      );
      await handleCodingSidecarGatewayChatCompletions(
        {
          ...authenticatedContext({
            model: "coding",
            stream,
            messages: TASK_MESSAGES,
            tools: NATIVE_RECOVERY_TOOLS,
          }),
          res: mockResponse({ captureBody: true }).res,
        },
        recoveryDeps(
          (request) => gateway.chat(request),
          (request) => gateway.chatStream(request),
        ),
      );

      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const usage = lineOf(sink.events, "coding-sidecar.gateway.usage-settled")?.extra;
      expect(usage).toMatchObject({
        discardedAttemptCount: 1,
        discardedPromptTokens: 0,
        discardedCompletionTokens: 7,
      });
      expect(usage?.discardedUnknownPromptCount).toBe(promptTokens === undefined ? 1 : undefined);
    },
  );

  const bodyText = (result: RouteResult | typeof STREAMING): string =>
    JSON.stringify((result as { readonly body?: unknown }).body);
  const liveText = (body: string): string =>
    frameDeltas(body)
      .map((delta) => (typeof delta.content === "string" ? delta.content : ""))
      .join("");

  function emittedNativeToolBytes(body: string): number {
    const toolPayload = frameDeltas(body).find((delta) => "tool_calls" in delta)?.tool_calls;
    if (!Array.isArray(toolPayload)) throw new Error("Missing native tool frame in control");
    return Buffer.byteLength(JSON.stringify(toolPayload));
  }

  it.each([
    ["Gemma-style element markup", GEMMA_MARKUP],
    ["Qwen-style tool_call wrapper", QWEN_MARKUP],
  ])(
    "re-requests a buffered turn that ended with %s and delivers the native call",
    async (_label, markup) => {
      const { result, seq, sink } = await buffered([textual(markup), nativeCall()]);

      expect(seq.requests).toHaveLength(2);
      expect(hasHint(seq.requests[0])).toBe(false);
      expect(hasHint(seq.requests[1])).toBe(true);
      expect(seq.requests[1]?.messages).toHaveLength(seq.requests[0]?.messages.length ?? -1);
      expect(seq.requests[1]?.messages.slice(0, -1)).toEqual(
        seq.requests[0]?.messages.slice(0, -1),
      );
      expect(result).toMatchObject({ status: 200 });
      expect(bodyText(result)).toContain("tool_calls");
      expect(bodyText(result)).not.toContain("<shell");
      expect(bodyText(result)).not.toContain("tool_call>");
      const outcome = lineOf(sink.events, "coding-sidecar.gateway.outcome");
      expect(outcome?.extra).toMatchObject({
        outcome: "accepted",
        textualToolCallRecovery: "retried-native",
        textualToolCallRetries: 1,
      });
      expect(JSON.stringify(sink.events)).not.toContain("npm test");
      expectActivityLogProof(
        "coding-sidecar.gateway.outcome.line",
        formatActivityLogProofLine(outcome ?? {}),
      );
    },
  );

  it.each([
    ["prose that mentions a div", "Use a <div> wrapper and a <span> inside it."],
    [
      "a code block with XML",
      "Example:\n```xml\n<div><span>x</span></div>\n```\nThat renders a box.",
    ],
    ["markup that names an unknown tool", `<launch_missiles target="moon" />`],
    ["a final answer", "All done: the tests pass and the fix is committed."],
  ])("does not re-request a buffered turn with %s", async (_label, content) => {
    const { result, seq, sink } = await buffered([textual(content)]);

    expect(seq.requests).toHaveLength(1);
    expect(result).toMatchObject({ status: 200 });
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).not.toHaveProperty(
      "textualToolCallRecovery",
    );
  });

  it("fails a buffered turn as an invalid tool call after two retries, never handing the markup on as an answer", async () => {
    const { result, seq, sink } = await buffered([textual(GEMMA_MARKUP)]);

    expect(seq.requests).toHaveLength(3);
    expect(hasHint(seq.requests[2])).toBe(true);
    // The run must not settle as a success on a call the model only wrote as text.
    expect(result).toMatchObject({ status: 400 });
    expect(bodyText(result)).not.toContain('"tool_calls"');
    expect(bodyText(result)).not.toContain("<shell");
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      textualToolCallRecovery: "retry-exhausted",
      textualToolCallRetries: 2,
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "invalid-tool-call",
      runtimeRetry: "refused",
    });
    expect(JSON.stringify(sink.events)).not.toContain("npm test");
  });

  // Three attempts the provider measured differently: the two discarded ones and the final one.
  const measuredMarkup = (promptTokens: number, completionTokens: number): NormalizedResponse => {
    const answer = textual(GEMMA_MARKUP);
    return { ...answer, usage: { ...answer.usage, promptTokens, completionTokens } };
  };
  const exhaustedAttempts = (): readonly NormalizedResponse[] => [
    measuredMarkup(101, 11),
    measuredMarkup(202, 22),
    measuredMarkup(303, 33),
  ];

  it.each([
    ["buffered", buffered],
    ["live", live],
  ] as const)(
    "accounts for known and ambiguous cache usage in discarded %s attempts",
    async (_path, run) => {
      const exclusive = measuredMarkup(100, 11);
      const ambiguous = measuredMarkup(200, 22);
      const final = nativeCall();
      const { sink } = await run([
        { ...exclusive, usage: { ...exclusive.usage, totalPromptTokens: 1_000 } },
        { ...ambiguous, usage: { ...ambiguous.usage, promptCacheLayoutAmbiguous: true } },
        { ...final, usage: { ...final.usage, promptTokens: 140, totalPromptTokens: 1_040 } },
      ]);

      expect(lineOf(sink.events, "coding-sidecar.gateway.usage-settled")?.extra).toMatchObject({
        promptTokens: 2_040,
        promptSource: "provider-reported",
        discardedAttemptCount: 2,
        discardedPromptTokens: 1_000,
        discardedCompletionTokens: 33,
        discardedUnknownPromptCount: 1,
      });
    },
  );

  it.each([
    [
      "buffered",
      (): Promise<{ readonly sink: BufferedServerLogSink }> => buffered(exhaustedAttempts()),
    ],
    ["live", (): Promise<{ readonly sink: BufferedServerLogSink }> => live(exhaustedAttempts())],
  ])(
    "settles a %s turn's final measured usage when its textual recovery is exhausted",
    async (_path, run) => {
      const { sink } = await run();
      const usage = lineOf(sink.events, "coding-sidecar.gateway.usage-settled");
      expect(usage?.extra).toMatchObject({
        completionTokens: 33,
        source: "provider-reported",
        discardedAttemptCount: 2,
        discardedPromptTokens: 303,
        discardedCompletionTokens: 33,
      });
      expect(usage?.extra?.promptTokens).toBe(303 + 303);
      expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
        failureCode: "invalid-tool-call",
      });
      expect(JSON.stringify(sink.events)).not.toContain("npm test");
    },
  );

  it("recovers a live turn without the runtime ever receiving the markup", async () => {
    const { body, seq, sink } = await live([textual(GEMMA_MARKUP), nativeCall()]);

    expect(seq.requests).toHaveLength(2);
    expect(hasHint(seq.requests[1])).toBe(true);
    expect(body).not.toContain("<shell");
    expect(body).not.toContain("<todo");
    expect(body).toContain('"tool_calls"');
    expect(body.trim().endsWith("data: [DONE]")).toBe(true);
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      textualToolCallRecovery: "retried-native",
      textualToolCallRetries: 1,
    });
  });

  it.each([
    ["prose with a div", "Use a <div> wrapper and a <span> inside it."],
    ["a final answer", "All done: the tests pass."],
  ])("delivers a live turn with %s whole and does not retry", async (_label, content) => {
    const { body, seq, sink } = await live([textual(content)]);

    expect(seq.requests).toHaveLength(1);
    expect(liveText(body)).toBe(content);
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).not.toHaveProperty(
      "textualToolCallRecovery",
    );
  });

  it("fails a live turn as an invalid tool call once the retries are spent, never streaming the markup", async () => {
    const { body, seq, sink } = await live([textual(GEMMA_MARKUP)]);

    expect(seq.requests).toHaveLength(3);
    expect(body).not.toContain('"tool_calls"');
    expect(body).not.toContain("<shell");
    expect(body).toContain('"message":"The model provider rejected this turn."');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      textualToolCallRecovery: "retry-exhausted",
      textualToolCallRetries: 2,
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "invalid-tool-call",
    });
  });

  it.each([
    [
      "a json-labelled fence showing a call",
      '```json\n{"name":"shell","arguments":{"command":"npm test"}}\n```',
    ],
    [
      "an xml-demo fence showing a read call",
      '```xml-demo\n{"name":"read","arguments":{"path":"a.ts"}}\n```',
    ],
    [
      "a fenced example labelled {.xml}",
      '```{.xml}\n{"name":"read","arguments":{"path":"a.ts"}}\n```',
    ],
    ["a read element shown inside a fence", 'The model writes:\n```xml\n<read path="a.ts" />\n```'],
    [
      "an explanation of a tool call",
      'To read a file the model writes <read path="a.ts" /> and the runtime answers it.',
    ],
    ["a prompt template", "<task>Summarise the repository and list the open risks.</task>"],
  ])("never re-requests a buffered or live answer that shows %s", async (_label, content) => {
    const bufferedRun = await buffered([textual(content)]);
    expect(bufferedRun.seq.requests).toHaveLength(1);
    expect(
      lineOf(bufferedRun.sink.events, "coding-sidecar.gateway.outcome")?.extra,
    ).not.toHaveProperty("textualToolCallRecovery");
    const liveRun = await live([textual(content)]);
    expect(liveRun.seq.requests).toHaveLength(1);
    expect(liveText(liveRun.body)).toBe(content);
  });

  it("fails the final live attempt as an invalid tool call when its prose already reached the runtime", async () => {
    const preface = "I will run the tests now, then report what they say. ".repeat(4);
    const last = `${preface}\n<shell command="${"npm test ".repeat(300)}" />`;
    const { body, seq, sink } = await live([
      textual(GEMMA_MARKUP),
      textual(GEMMA_MARKUP),
      textual(last),
    ]);

    expect(seq.requests).toHaveLength(3);
    // The prose already shown stays and is not repeated; the turn ends with an error, not an answer.
    expect(liveText(body).startsWith(preface)).toBe(true);
    expect(liveText(body).split(preface)).toHaveLength(2);
    // A long first line settles the attempt as prose, so its markup streamed and stays shown; the
    // turn still fails instead of settling as an answer.
    expect(liveText(body)).toContain("<shell");
    expect(body).not.toContain('"finish_reason":"stop"');
    expect(body).not.toContain('"tool_calls"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      textualToolCallRecovery: "retry-exhausted",
      textualToolCallRetries: 2,
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "invalid-tool-call",
    });
  });

  it("fails a live turn as an invalid tool call when a long first line already reached the runtime, so nothing is duplicated", async () => {
    const preface = "I will run the tests now, then report what they say. ".repeat(4);
    expect(preface.length).toBeGreaterThan(160);
    const markup = `${preface}\n<shell command="${"npm test ".repeat(300)}" />`;
    const { body, seq, sink } = await live([textual(markup), nativeCall()]);

    expect(seq.requests).toHaveLength(1);
    expect(liveText(body).startsWith(preface)).toBe(true);
    expect(liveText(body)).toContain("<shell");
    expect(body).not.toContain('"tool_calls"');
    expect(body).not.toContain('"finish_reason":"stop"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      textualToolCallRecovery: "retry-skipped",
      textualToolCallRetries: 0,
    });
    expect(lineOf(sink.events, "coding-sidecar.gateway.turn-failed")?.extra).toMatchObject({
      failureCode: "invalid-tool-call",
    });
  });

  it("delivers a preface and a fenced call once when the detector does not read it as a call", async () => {
    // The detector reads a fence among prose as an example, so the held answer is released whole.
    const markup = `Ok.\n\`\`\`\n{"name":"shell","arguments":{"command":"${"npm test ".repeat(30)}"}}\n\`\`\``;
    const { body, seq } = await live([textual(markup), nativeCall()]);

    expect(seq.requests).toHaveLength(1);
    expect(liveText(body)).toBe(markup);
  });

  it("streams the final corrective attempt's code sample before it finishes", async () => {
    const sink = captureServerLog("info");
    const opening = "```typescript\n";
    const rest = "const count = 1;\n```";
    const answer = textual(opening + rest);
    const seq = sequence([textual(GEMMA_MARKUP), textual(GEMMA_MARKUP), answer]);
    const response = mockResponse({ captureBody: true });
    let visibleBeforeCompletion = "";

    async function* stream(request: GatewayRequest): AsyncGenerator<GatewayStreamChunk> {
      const attempt = await seq.chat(request);
      if (seq.requests.length <= TEXTUAL_TOOL_CALL_MAX_RETRIES) {
        yield* streamedResponse(attempt);
        return;
      }
      yield { type: "delta", token: opening };
      visibleBeforeCompletion = liveText(response.body());
      yield { type: "delta", token: rest };
      yield { type: "done", response: attempt };
    }

    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: TASK_MESSAGES,
          tools: NATIVE_RECOVERY_TOOLS,
        }),
        res: response.res,
      },
      recoveryDeps(seq.chat, stream),
    );

    expect(result).toBe(STREAMING);
    expect(seq.requests).toHaveLength(3);
    expect(visibleBeforeCompletion).toBe(opening);
    expect(liveText(response.body())).toBe(answer.content);
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      textualToolCallRetries: 2,
    });
  });

  function mixedSampleCorrection(
    attempt: NormalizedResponse,
    fixture: "repeat" | "text-limit" | "provider-limit" | { readonly terminalToolBytes: number },
    sample: string,
    continuation: string,
    maxBytes: number,
  ): NormalizedResponse {
    if (fixture === "text-limit") {
      return textual(sample + "x".repeat(maxBytes - Buffer.byteLength(sample)));
    }
    if (fixture === "provider-limit") {
      return {
        ...attempt,
        content: sample + continuation,
        structuredOutput: { report: "x".repeat(maxBytes) },
      };
    }
    const content =
      fixture === "repeat"
        ? sample + continuation
        : "x".repeat(maxBytes - fixture.terminalToolBytes);
    return { ...attempt, content };
  }

  async function mixedSampleRecovery(
    fixture: "repeat" | "text-limit" | "provider-limit" | { readonly terminalToolBytes: number },
  ): Promise<{
    readonly result: RouteResult | typeof STREAMING;
    readonly sink: BufferedServerLogSink;
    readonly seq: Sequence;
    readonly body: string;
    readonly beforeRetry: string;
    readonly sample: string;
    readonly leading: string;
    readonly continuation: string;
  }> {
    const sink = captureServerLog("info");
    const leading = fixture === "text-limit" ? "  " : "";
    const opening = "```javascript\n";
    const body = "const count = 1;\n```\n";
    const sample = opening + body;
    const call = `<read path="${"folder/".repeat(32)}example.txt"/>`;
    const continuation = "Reading it now.";
    const first = textual(leading + sample + call);
    const seq = sequence([first, nativeCall()]);
    const response = mockResponse({ captureBody: true });
    let beforeRetry = "";

    async function* stream(request: GatewayRequest): AsyncGenerator<GatewayStreamChunk> {
      const attempt = await seq.chat(request);
      if (attempt !== first) {
        const maxBytes = outputByteBackstop(request.maxOutputTokens ?? 1);
        yield* streamedResponse(
          mixedSampleCorrection(attempt, fixture, sample, continuation, maxBytes),
        );
        return;
      }
      if (leading !== "") yield { type: "delta", token: leading };
      yield { type: "delta", token: opening };
      yield { type: "delta", token: body.slice(0, -2) };
      yield { type: "delta", token: body.slice(-2) + call };
      beforeRetry = liveText(response.body());
      yield { type: "done", response: attempt };
    }

    const result = await handleCodingSidecarGatewayChatCompletions(
      {
        ...authenticatedContext({
          model: "coding",
          stream: true,
          messages: TASK_MESSAGES,
          tools: NATIVE_RECOVERY_TOOLS,
        }),
        res: response.res,
      },
      recoveryDeps(seq.chat, stream),
    );

    return { result, sink, seq, body: response.body(), beforeRetry, sample, leading, continuation };
  }

  it("recovers a textual call after a streamed sample without repeating the sample", async () => {
    const { result, sink, seq, body, beforeRetry, sample, continuation } =
      await mixedSampleRecovery("repeat");
    expect(result).toBe(STREAMING);
    expect(beforeRetry).toBe(sample);
    expect(seq.requests).toHaveLength(2);
    expect(liveText(body)).toBe(sample + continuation);
    expect(body).toContain('"tool_calls"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      textualToolCallRecovery: "retried-native",
      textualToolCallRetries: 1,
    });
  });

  it("counts leading whitespace already sent against the recovered turn's byte bound", async () => {
    const { result, sink, seq, body, beforeRetry, sample, leading } =
      await mixedSampleRecovery("text-limit");
    expect(result).toBe(STREAMING);
    expect(seq.requests).toHaveLength(2);
    expect(beforeRetry).toBe(leading + sample);
    expect(Buffer.byteLength(liveText(body))).toBe(Buffer.byteLength(leading + sample));
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "output-limit",
    });
  });

  it("counts the emitted native tool payload with the sample and held continuation", async () => {
    const control = await live([nativeCall()]);
    const { result, sink, seq, body, beforeRetry, sample } = await mixedSampleRecovery({
      terminalToolBytes: emittedNativeToolBytes(control.body),
    });
    expect(result).toBe(STREAMING);
    expect(seq.requests).toHaveLength(2);
    expect(beforeRetry).toBe(sample);
    expect(Buffer.byteLength(liveText(body))).toBe(Buffer.byteLength(sample));
    expect(body).not.toContain('"tool_calls"');
    expect(body).toContain('"finish_reason":"length"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "output-limit",
      limit: "answer",
    });
  });

  it.each([
    [0, "accepted", "tool_calls"],
    [1, "output-limit", "length"],
  ] as const)(
    "admits held text and projected native tools as one recovered payload without a sample (%i excess bytes)",
    async (overflow, outcome, finishReason) => {
      const leading = "  ";
      const held = "Checking now.";
      // The control measures the actual nested JSON escaping of arguments from the emitted frame.
      const quoted = '"'.repeat(64);
      const control = await live([nativeCall(quoted)]);
      const bound = outputByteBackstop(control.seq.requests[0]?.maxOutputTokens ?? 1);
      const fill = bound - emittedNativeToolBytes(control.body) - Buffer.byteLength(leading + held);
      const correction = { ...nativeCall(quoted + "x".repeat(fill + overflow)), content: held };
      expect(
        Buffer.byteLength(held) + Buffer.byteLength(JSON.stringify(correction.toolCalls)),
      ).toBeLessThan(bound);
      const { body, seq, sink } = await live([textual(leading + GEMMA_MARKUP), correction]);

      expect(seq.requests).toHaveLength(2);
      expect(liveText(body)).toBe(overflow === 0 ? leading + held : leading);
      expect(body.includes('"tool_calls":')).toBe(overflow === 0);
      expect(body).toContain(`"finish_reason":"${finishReason}"`);
      expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
        outcome,
        outputBytes: bound + overflow,
        textualToolCallRecovery: "retried-native",
      });
    },
  );

  it("counts a corrective prose delta against the whitespace already delivered without a sample", async () => {
    const control = await live([textual("Done.")]);
    const bound = outputByteBackstop(control.seq.requests[0]?.maxOutputTokens ?? 1);
    const leading = " ";
    const { body, seq, sink } = await live([
      textual(leading + GEMMA_MARKUP),
      textual("x".repeat(bound)),
    ]);

    expect(seq.requests).toHaveLength(2);
    expect(Buffer.byteLength(liveText(body))).toBe(Buffer.byteLength(leading));
    expect(body).toContain('"finish_reason":"length"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "output-limit",
      limit: "answer",
      outputBytes: bound + 1,
    });
  });

  it("refuses a raw over-budget corrective response before releasing its projected continuation", async () => {
    const { result, sink, seq, body, beforeRetry, sample } =
      await mixedSampleRecovery("provider-limit");
    expect(result).toBe(STREAMING);
    expect(seq.requests).toHaveLength(2);
    expect(beforeRetry).toBe(sample);
    expect(liveText(body)).toBe(sample);
    expect(body).not.toContain('"tool_calls"');
    expect(body).toContain('"finish_reason":"length"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "output-limit",
      limit: "answer",
    });
  });

  it.each(["Done.", "Done.\n", "Ok.\n   \n"])(
    "forwards a short single-line live answer %j once when the attempt ends, without a retry",
    async (content) => {
      const { body, seq } = await live([textual(content)]);

      expect(seq.requests).toHaveLength(1);
      expect(liveText(body)).toBe(content);
    },
  );

  it("recovers a live tool call that follows a short preface, discarding both unseen", async () => {
    const markup = `Ok.\n<shell command="${"npm test ".repeat(30)}" />`;
    const { body, seq, sink } = await live([textual(markup), nativeCall()]);

    expect(seq.requests).toHaveLength(2);
    expect(liveText(body)).not.toContain("Ok.");
    expect(body).toContain('"tool_calls"');
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "accepted",
      textualToolCallRecovery: "retried-native",
      textualToolCallRetries: 1,
    });
  });

  it.each([
    [
      "a brace after prose on the same line",
      'Result: {"name":"shell","arguments":{"command":"ls"}}',
    ],
    [
      "a brace after prose at a line start",
      'Result:\n{"name":"shell","arguments":{"command":"ls"}}',
    ],
    ["a fence after prose on the same line", 'Sample: ```\n<shell command="ls" />\n```'],
  ])("delivers a live turn with %s once and does not retry", async (_label, content) => {
    const { body, seq } = await live([textual(content)]);

    expect(seq.requests).toHaveLength(1);
    expect(liveText(body)).toBe(content);
  });

  it("settles the spend of the discarded attempt when the buffered retry fails", async () => {
    settlements.mockClear();
    const { result, seq, sink } = await buffered([textual(GEMMA_MARKUP), new TransportError("x")]);

    expect(seq.requests).toHaveLength(2);
    expect(result).toMatchObject({ status: 503 });
    const outcome = lineOf(sink.events, "coding-sidecar.gateway.outcome");
    expect(outcome?.extra).toMatchObject({
      outcome: "failed",
      textualToolCallRecovery: "retry-interrupted",
      textualToolCallRetries: 1,
    });
    const [, reserved, settled] = settlements.mock.calls[0] as unknown as [string, number, number];
    expect(settled).toBe(reserved + 12);
    expect(lineOf(sink.events, "coding-sidecar.gateway.usage-settled")?.extra).toMatchObject({
      discardedAttemptCount: 1,
      discardedPromptTokens: 12,
      discardedCompletionTokens: 8,
    });
    expectActivityLogProof(
      "coding-sidecar.gateway.outcome.line",
      formatActivityLogProofLine(outcome ?? {}),
    );
  });

  it("settles the spend of the discarded attempt when the live retry fails", async () => {
    settlements.mockClear();
    const { body, seq, sink } = await live([textual(GEMMA_MARKUP), new TransportError("x")]);

    expect(seq.requests).toHaveLength(2);
    expect(body).not.toContain("<shell");
    expect(lineOf(sink.events, "coding-sidecar.gateway.outcome")?.extra).toMatchObject({
      outcome: "failed",
      textualToolCallRecovery: "retry-interrupted",
      textualToolCallRetries: 1,
    });
    const [, reserved, settled] = settlements.mock.calls[0] as unknown as [string, number, number];
    expect(settled).toBe(reserved + 12);
    expect(lineOf(sink.events, "coding-sidecar.gateway.usage-settled")?.extra).toMatchObject({
      discardedAttemptCount: 1,
      discardedPromptTokens: 12,
    });
  });
});
