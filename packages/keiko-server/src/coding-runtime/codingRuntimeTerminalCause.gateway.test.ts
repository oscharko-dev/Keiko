import { privateWorkspaceId } from "./runtimeIdentifiers.js";
// F9 (#3873) end to end through the real coding sidecar gateway route: the route's own refusal or
// failure of a model call feeds the facts a failed run's settlement names its cause from — the
// runtime authority's time limit and the event hub's last failed-call cause — composed exactly
// as production composes them. Keiko does not limit tokens (#4346): no cumulative prompt allowance
// refuses a call any more. No OpenCode error text is read anywhere on this path.
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ReadinessSnapshot } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import {
  resolveCodingSafeSidecarGatewayProfile,
  type GatewayConfig,
  type GatewayStreamChunk,
  type ModelCapability,
  type ModelProviderConfig,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import {
  AuthenticationError,
  CircuitOpenError,
  ConfigInvalidError,
  ERROR_CODES,
  GatewayEgressError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  TransportError,
  UnknownModelError,
} from "@oscharko-dev/keiko-security/errors/gateway";

import { mockRequest, mockResponse } from "../_support.js";
import {
  handleCodingSidecarGatewayChatCompletions,
  outputByteBackstop,
} from "../coding-sidecar-gateway.js";
import {
  buildRedactor,
  codingSidecarGatewayEvidenceRecorder,
  type UiHandlerDeps,
} from "../deps.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import { _resetRoutePromptCalibrationForTests } from "../coding-sidecar-prompt-estimate.js";
import { resetGatewayInstanceCacheForTests } from "../gateway-instance-cache.js";
import { resetCodingWorkbenchContextWindowProbesForTests } from "../gateway-readiness.js";
import type { RouteContext } from "../routes.js";
import { createRunRegistry } from "../runs.js";
import { createInMemoryUiStore } from "../store/index.js";
import {
  AT,
  REMOTE_DIGEST,
  createDraftRun,
  readySnapshot,
} from "../gitDelivery/ciObservationTest/_support.js";
import { admitModelCallWithCiRepair } from "./ciRepairModelCallAdmission.js";
import { createCodingRuntimeCiReadinessStore } from "./codingRuntimeCiReadinessStore.js";
import { createCodingRuntimeCiRepairBudgetStore } from "./codingRuntimeCiRepairBudgetStore.js";
import type {
  CiRepairBudgetBlockReason,
  CiRepairBudgetContext,
} from "./codingRuntimeCiRepairBudgetTypes.js";
import {
  CodingRuntimeCiRepairController,
  type CiRepairExecutionBudget,
} from "./codingRuntimeCiRepairController.js";
import { codingRuntimeTerminalFacts } from "./codingRuntimeControlPlane.js";
import { CodingRuntimeEventHub } from "./codingRuntimeEventHub.js";
import type { CodingWorkbenchRuntimeControl } from "./codingRunHost.js";
import { classifyTerminalFailure } from "./codingRuntimeTerminalCause.js";
import { codingRuntimeIdleSnapshot } from "./codingRuntimeOrchestratorState.js";
import { createInMemoryRuntimeCapabilityStore } from "./runtimeCapabilityStore.js";
import {
  CodingRuntimeAuthorityService,
  type CodingRuntimeTrustedContext,
} from "./runtimeAuthorityService.js";

// The orchestrator's run-id shape; the Authority Envelope admits only evidence-safe identifiers.
const RUN_ID = "run-38730001";
const NOW = new Date();
const ROOT = "/managed/project/task-f9";
const DIGEST = "a".repeat(64);

const ledgers: DatabaseSync[] = [];

afterEach(() => {
  _resetRoutePromptCalibrationForTests();
  resetGatewayInstanceCacheForTests();
  resetCodingWorkbenchContextWindowProbesForTests();
  for (const ledger of ledgers.splice(0)) ledger.close();
});

/**
 * The real CI-repair controller over a real ledger, with a repair under way and a clock the test
 * moves: the budget a repair that ran past its runtime limit refuses a model call with, as
 * production composes it, not a budget that answers what the test wants.
 */
function realRepairBudget(maxRuntimeMs: number): {
  readonly controller: CodingRuntimeCiRepairController;
  readonly clock: { now: number };
} {
  const db = new DatabaseSync(":memory:");
  ledgers.push(db);
  const snapshots = createDraftRun(db);
  const readiness = createCodingRuntimeCiReadinessStore(db, snapshots);
  const failed: ReadinessSnapshot = {
    ...readySnapshot(),
    state: "failed",
    failureSignatureDigest: "b".repeat(64),
    reason: "required-checks-failed",
    requiredChecks: { total: 1, passed: 0, failed: 1, pending: 0, blocked: 0, unknown: 0 },
  };
  expect(readiness.complete(readiness.begin("run-1"), failed)).toBe(true);
  const clock = { now: Date.parse(AT) };
  const context: CiRepairBudgetContext = {
    runId: "run-1",
    remoteDigest: REMOTE_DIGEST,
    prNumber: 17,
    correlationId: "correlation-1",
    stillAuthorized: () => true,
    limits: { maxRuntimeMs, maxToolCalls: 20 },
  };
  const controller = new CodingRuntimeCiRepairController({
    store: createCodingRuntimeCiRepairBudgetStore({
      db,
      snapshots,
      now: () => clock.now,
      activityLog: { write: (): void => undefined },
    }),
    readiness,
    context: (): CiRepairBudgetContext => context,
    now: (): number => clock.now,
  });
  // The first governed verification of the failed head begins the repair, whose clock then runs.
  expect(
    controller
      .admitTool({
        action: "verification",
        verifierId: "test",
        actionId: "verify-1",
        idempotencyKey: "verify-1",
      })
      ?.check(),
  ).toBe(true);
  return { controller, clock };
}

function trustedContext(): CodingRuntimeTrustedContext {
  return {
    operatorId: "operator-1",
    taskId: "task-f9",
    projectId: "project-1",
    projectDigest: DIGEST,
    workspaceId: privateWorkspaceId("workspace-1"),
    workspaceRoot: ROOT,
    branchRef: "issue-3873",
    branchHeadDigest: DIGEST,
    branch: {
      baseRef: "dev",
      headRef: "issue-3873",
      allowDetachedHead: false,
      allowedPrefixes: ["issue-"],
    },
    deploymentCeiling: "autonomous-delivery",
    runtimeSource: "keiko-sidecar",
    actionClasses: ["workspace-read", "workspace-write", "command-execution", "verification"],
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-1",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 60_000,
      requirePerCommandApproval: false,
    },
    networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    gates: ["human-approval"],
    budget: { maxRuntimeMs: 600_000, maxToolCalls: 10, maxPatchBytes: 65_536 },
    expiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
  };
}

/** A real runtime authority with one minted run. */
function mintedAuthority(): {
  readonly authority: CodingRuntimeAuthorityService;
  readonly capability: string;
} {
  const authority = new CodingRuntimeAuthorityService(
    new EditorAgentAuthorityRegistry(),
    () => RUN_ID,
    () => "nonce-1",
    undefined,
    createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.now() }),
  );
  const context = trustedContext();
  const intent = {
    schemaVersion: "1",
    requestId: "request-1",
    command: "start",
    taskIntent: "Fix the month bucketing",
    requestedMode: "supervised-coding",
    modelSource: "keiko-model-gateway",
  } as const;
  const nowIso = new Date().toISOString();
  const confirmation = authority.confirmStart(intent, context.taskId, context.operatorId, nowIso);
  const minted = authority.mintStart(intent, context, confirmation, nowIso);
  if (!minted.ok) throw new Error(`expected a minted run: ${minted.reason}`);
  return { authority, capability: minted.modelGatewayCapability };
}

function provider(): ModelProviderConfig {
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
  };
}

function capability(): ModelCapability {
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
  };
}

function answer(): NormalizedResponse {
  return {
    modelId: "azure-coding-model",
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

type ChatOutcome = () => Promise<NormalizedResponse>;

function answered(): ChatOutcome {
  return () => Promise.resolve(answer());
}

function failing(error: Error): ChatOutcome {
  return () => Promise.reject(error);
}

// A stream that fails on its first pull, as one that cannot reach or is refused by the provider does.
function failingStream(error: Error): () => AsyncIterable<GatewayStreamChunk> {
  return () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }) });
}

type ModelCallAdmission = (capability: string, estimatedPromptTokens: number) => unknown;

/**
 * The sidecar route's dependencies around one minted run: the real authority admits its model
 * calls, the real hub receives its failed-call causes, and the evidence recorder production
 * composes clears a recovered failure. Each model call answers with the next scripted outcome.
 */
// The output allowance the coding profile admits for this file's provider and capability.
function profileMaxOutputTokens(): number {
  const profile = resolveCodingSafeSidecarGatewayProfile({
    providers: [provider()],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [capability()],
  });
  if (profile.status !== "available") throw new Error("expected an available coding profile");
  return profile.runMetadata.maxOutputTokens;
}

function gatewayDeps(
  minted: ReturnType<typeof mintedAuthority>,
  hub: CodingRuntimeEventHub,
  outcomes: readonly ChatOutcome[],
  options: {
    readonly reserve?: ModelCallAdmission | undefined;
    /** Receives the provider-reported prompt tokens of every settled call. */
    readonly settled?: number[] | undefined;
    readonly stream?: (() => AsyncIterable<GatewayStreamChunk>) | undefined;
    /** Settings of the one provider, such as a required reasoning continuation. */
    readonly providerSettings?: Partial<ModelProviderConfig> | undefined;
  } = {},
): UiHandlerDeps {
  const config: GatewayConfig = {
    providers: [{ ...provider(), ...options.providerSettings }],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [capability()],
  };
  let call = 0;
  const projection: Pick<CodingWorkbenchRuntimeControl, "getSnapshot"> = {
    getSnapshot: (runId) =>
      runId === RUN_ID
        ? { ...codingRuntimeIdleSnapshot(NOW), runId, state: "running", revision: 5 }
        : undefined,
  };
  const orchestrator = projection as CodingWorkbenchRuntimeControl;
  return {
    config,
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    codingSidecarGatewayChatFactory: () => () => {
      const next = outcomes[Math.min(call, outcomes.length - 1)];
      call += 1;
      return next === undefined ? Promise.reject(new Error("no scripted outcome")) : next();
    },
    ...(options.stream === undefined
      ? {}
      : {
          codingSidecarGatewayChatStreamFactory: () =>
            options.stream as () => AsyncIterable<GatewayStreamChunk>,
        }),
    runtimeCapabilityAuthenticator: {
      authenticate: (value: string, audience: "model-gateway" | "tool-facade") =>
        value === minted.capability && audience === "model-gateway"
          ? { ok: true, binding: { runId: RUN_ID } }
          : { ok: false },
      admitModelCall: (value: string, estimatedPromptTokens: number) =>
        options.reserve === undefined
          ? minted.authority.admitModelCall(value)
          : options.reserve(value, estimatedPromptTokens),
      ...(options.settled === undefined
        ? {}
        : {
            settlePromptTokens: (
              _value: string,
              _reserved: number,
              actual: number,
            ): { readonly ok: true } => {
              options.settled?.push(actual);
              return { ok: true };
            },
          }),
    },
    resolveCodingRun: (runId) =>
      runId === RUN_ID
        ? { orchestrator, host: { operations: orchestrator, events: hub } }
        : undefined,
    codingRuntimeEventHub: hub,
    codingSidecarGatewayEvidenceAggregator: codingSidecarGatewayEvidenceRecorder(
      { observe: () => undefined },
      hub,
    ),
  };
}

function chatRequest(capabilityValue: string, content: string, stream = false): RouteContext {
  const body = JSON.stringify({
    ...(stream ? { stream: true } : {}),
    messages: [{ role: "user", content }],
  });
  return {
    correlationId: undefined,
    req: mockRequest({
      method: "POST",
      url: "/api/coding-sidecar/gateway/chat/completions",
      body,
      headers: { authorization: `Bearer ${capabilityValue}` },
    }),
    res: mockResponse().res,
    params: {},
    url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/chat/completions"),
  };
}

async function callGateway(
  minted: ReturnType<typeof mintedAuthority>,
  hub: CodingRuntimeEventHub,
  outcomes: readonly ChatOutcome[],
  content = "synthetic",
  reserve?: ModelCallAdmission,
): Promise<unknown> {
  return handleCodingSidecarGatewayChatCompletions(
    chatRequest(minted.capability, content),
    gatewayDeps(minted, hub, outcomes, { reserve }),
  );
}

// The same turn asked to stream: the route reads the provider's answer chunk by chunk, and a failure
// of the stream is classified by the streamed path's own rules.
async function callGatewayStreamed(
  minted: ReturnType<typeof mintedAuthority>,
  hub: CodingRuntimeEventHub,
  stream: () => AsyncIterable<GatewayStreamChunk>,
): Promise<unknown> {
  return handleCodingSidecarGatewayChatCompletions(
    chatRequest(minted.capability, "synthetic", true),
    gatewayDeps(minted, hub, [answered()], { stream }),
  );
}

function terminalFailure(
  minted: ReturnType<typeof mintedAuthority>,
  hub: CodingRuntimeEventHub,
): ReturnType<typeof classifyTerminalFailure> {
  const facts = codingRuntimeTerminalFacts(hub, {
    envelopeDurationExhausted: (runId) => minted.authority.envelopeDurationExhausted(runId),
  });
  return classifyTerminalFailure(facts, RUN_ID);
}

function turnFailureFrames(hub: CodingRuntimeEventHub): readonly unknown[] {
  const replay = hub.replay(RUN_ID);
  if (!replay.ok) throw new Error("expected a replay");
  return replay.events.filter(
    (event) => event.kind === "runtime-event" && event.eventKind === "failure-redacted",
  );
}

describe("terminal model-call cause through the coding sidecar gateway route (F9)", () => {
  it("resolves only the run that owns the gateway capability", () => {
    const deps = gatewayDeps(mintedAuthority(), new CodingRuntimeEventHub(), [answered()]);
    expect(deps.resolveCodingRun?.(RUN_ID)?.orchestrator?.getSnapshot(RUN_ID)).toMatchObject({
      runId: RUN_ID,
      state: "running",
      revision: 5,
    });
    expect(deps.resolveCodingRun?.("run-foreign")).toBeUndefined();
    expect(
      deps.resolveCodingRun?.(RUN_ID)?.orchestrator?.getSnapshot("run-foreign"),
    ).toBeUndefined();
  });

  // Keiko does not limit tokens (#4346). The run's cumulative prompt allowance (2,000,000 tokens by
  // default) used to refuse the call that crossed it with a 403; the route now answers every call of
  // a live run, however many prompt tokens the provider reports for the run as a whole.
  it("never refuses a call because the run's cumulative prompt tokens exceed 2,000,000", async () => {
    const minted = mintedAuthority();
    const hub = new CodingRuntimeEventHub();
    const settled: number[] = [];
    const heavy = (): Promise<NormalizedResponse> =>
      Promise.resolve({ ...answer(), usage: { ...answer().usage, promptTokens: 200_000 } });

    // The calls run one after another, as a run's model turns do, so each sees the earlier usage.
    const callInTurn = async (remaining: number): Promise<void> => {
      if (remaining === 0) return;
      await expect(
        handleCodingSidecarGatewayChatCompletions(
          chatRequest(minted.capability, `synthetic call ${String(remaining)}`),
          gatewayDeps(minted, hub, [heavy], { settled }),
        ),
      ).resolves.toMatchObject({ status: 200 });
      await callInTurn(remaining - 1);
    };
    await callInTurn(12);

    expect(settled).toHaveLength(12);
    expect(settled.reduce((sum, tokens) => sum + tokens, 0)).toBeGreaterThan(2_000_000);
    expect(hub.lastModelCallFailure(RUN_ID)).toBeUndefined();
    expect(terminalFailure(minted, hub)).toEqual({
      failureCode: "runtime-failed",
      basis: "no-model-call-failure",
    });
  });

  it("names a provider the route could not reach as unavailable", async () => {
    const minted = mintedAuthority();
    const hub = new CodingRuntimeEventHub();

    await expect(
      callGateway(minted, hub, [failing(new TransportError("synthetic reset"))]),
    ).resolves.toMatchObject({ status: 503 });

    expect(terminalFailure(minted, hub)).toEqual({
      failureCode: "provider-unavailable",
      basis: "model-call-failure",
      modelCallFailure: "stream-incomplete",
    });
  });

  it("forgets a failed call once a later call of the run is answered", async () => {
    const minted = mintedAuthority();
    const hub = new CodingRuntimeEventHub();

    await callGateway(minted, hub, [failing(new TransportError("synthetic reset"))]);
    expect(hub.lastModelCallFailure(RUN_ID)).toBe("stream-incomplete");
    await expect(callGateway(minted, hub, [answered()])).resolves.toMatchObject({ status: 200 });

    expect(hub.lastModelCallFailure(RUN_ID)).toBeUndefined();
    expect(terminalFailure(minted, hub)).toEqual({
      failureCode: "runtime-failed",
      basis: "no-model-call-failure",
    });
  });

  // F10 (#3873 review, PR #3876): the route reports an unavailable provider (a 5xx, 408 or 429 past
  // the outage window, a rate limit, an open breaker) as `provider-failed`, the same code as a 4xx
  // rejection — and states beside it that the provider could not serve the call. A run that ends on
  // such a call is named for the outage; one that ends on a rejection keeps the cause its failed turn
  // names. Before the gateway stated the fact, this table pinned every row as `model-turn-failed`
  // ("so its arrival is a deliberate change"); its arrival is the change below.
  it.each([
    ["a 5xx past the outage window", new ProviderError("synthetic unavailable", 503)],
    ["a 502", new ProviderError("synthetic bad gateway", 502)],
    ["a request timeout status", new ProviderError("synthetic request timeout", 408)],
    ["a 429 the retries did not outlast", new ProviderError("synthetic throttled", 429)],
    ["a rate limit", new RateLimitError("synthetic rate limit")],
    ["an open breaker", new CircuitOpenError("synthetic circuit open")],
  ])("names %s as the provider being unavailable, not as a rejection", async (_label, error) => {
    const minted = mintedAuthority();
    const hub = new CodingRuntimeEventHub();

    await callGateway(minted, hub, [failing(error)]);

    expect(hub.lastModelCallFailure(RUN_ID)).toBe("provider-failed");
    expect(hub.lastModelCallProviderUnavailable(RUN_ID)).toBe(true);
    expect(terminalFailure(minted, hub)).toEqual({
      failureCode: "provider-unavailable",
      basis: "model-call-failure",
      modelCallFailure: "provider-failed",
    });
  });

  it.each([
    ["a 4xx rejection", new ProviderError("synthetic rejection", 400)],
    ["a refused credential", new AuthenticationError("synthetic credential refused")],
    ["a conflict", new ProviderError("synthetic conflict", 409)],
    ["a configuration error", new ConfigInvalidError("synthetic invalid configuration")],
  ])("defers %s to the cause the failed turn names", async (_label, error) => {
    const minted = mintedAuthority();
    const hub = new CodingRuntimeEventHub();

    await callGateway(minted, hub, [failing(error)]);

    expect(hub.lastModelCallProviderUnavailable(RUN_ID)).toBe(false);
    expect(terminalFailure(minted, hub)).toEqual({
      failureCode: "model-turn-failed",
      basis: "model-call-failure",
      modelCallFailure: "provider-failed",
    });
  });

  it("lets a later rejection replace an earlier outage, and a recovered call forget both", async () => {
    const minted = mintedAuthority();
    const hub = new CodingRuntimeEventHub();

    await callGateway(minted, hub, [failing(new ProviderError("synthetic unavailable", 503))]);
    expect(terminalFailure(minted, hub).failureCode).toBe("provider-unavailable");
    await callGateway(minted, hub, [failing(new ProviderError("synthetic rejection", 400))]);
    expect(terminalFailure(minted, hub).failureCode).toBe("model-turn-failed");

    await callGateway(minted, hub, [failing(new ProviderError("synthetic unavailable", 503))]);
    await expect(callGateway(minted, hub, [answered()])).resolves.toMatchObject({ status: 200 });
    expect(hub.lastModelCallProviderUnavailable(RUN_ID)).toBe(false);
    expect(terminalFailure(minted, hub)).toEqual({
      failureCode: "runtime-failed",
      basis: "no-model-call-failure",
    });
  });

  // The streamed path's default bucket was `stream-incomplete`, which settles a run
  // `provider-unavailable`: "nothing was rejected, check that the gateway is running". A
  // configuration or egress refusal that reached the stream was filed there. It is now what the
  // buffered path always called it, a failed model step the operator can read the cause of.
  describe("on the streamed path", () => {
    it.each([
      ["a configuration error", new ConfigInvalidError("synthetic invalid configuration")],
      ["an unknown model", new UnknownModelError("synthetic unknown model")],
      [
        "an egress refusal",
        new GatewayEgressError(ERROR_CODES.PROXY_BLOCKED_BY_POLICY, "synthetic egress block"),
      ],
      ["a refused credential", new AuthenticationError("synthetic credential refused")],
    ])("never names %s the provider being unavailable", async (_label, error) => {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();

      await callGatewayStreamed(minted, hub, failingStream(error));

      expect(hub.lastModelCallFailure(RUN_ID)).toBe("provider-failed");
      expect(hub.lastModelCallProviderUnavailable(RUN_ID)).toBe(false);
      expect(terminalFailure(minted, hub)).toEqual({
        failureCode: "model-turn-failed",
        basis: "model-call-failure",
        modelCallFailure: "provider-failed",
      });
    });

    it.each([
      ["a connection the provider reset", new TransportError("synthetic reset")],
      ["a stalled stream", new TimeoutError("synthetic stall")],
      ["a stream that ended without its answer", new ProviderError("synthetic empty stream", 200)],
      ["a fault inside the stream", new Error("synthetic decoder fault")],
    ])("still names %s the provider being unavailable", async (_label, error) => {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();

      await callGatewayStreamed(minted, hub, failingStream(error));

      expect(hub.lastModelCallFailure(RUN_ID)).toBe("stream-incomplete");
      expect(terminalFailure(minted, hub)).toEqual({
        failureCode: "provider-unavailable",
        basis: "model-call-failure",
        modelCallFailure: "stream-incomplete",
      });
    });

    it.each([
      ["a 5xx", new ProviderError("synthetic unavailable", 503)],
      ["a rate limit", new RateLimitError("synthetic rate limit")],
      ["an open breaker", new CircuitOpenError("synthetic circuit open")],
    ])("names %s the provider being unavailable too", async (_label, error) => {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();

      await callGatewayStreamed(minted, hub, failingStream(error));

      expect(terminalFailure(minted, hub)).toEqual({
        failureCode: "provider-unavailable",
        basis: "model-call-failure",
        modelCallFailure: "provider-failed",
      });
    });
  });

  // A call the gateway itself ended at its output bound (a reasoning or answer stream past its byte
  // bound, or a finished answer past the budget) is a failed model call, not an answered one: the run
  // that then fails names the output bound instead of settling as an internal error.
  describe("a call the gateway cut at its output bound", () => {
    const OVER_BOUND = "x".repeat(40_000);
    const cutOutcomes: readonly (readonly [string, () => AsyncIterable<GatewayStreamChunk>])[] = [
      [
        "a reasoning stream",
        (): AsyncIterable<GatewayStreamChunk> =>
          (async function* (): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            yield { type: "reasoning", token: OVER_BOUND };
            yield { type: "reasoning", token: OVER_BOUND };
          })(),
      ],
      [
        "an answer stream",
        (): AsyncIterable<GatewayStreamChunk> =>
          (async function* (): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            yield { type: "delta", token: OVER_BOUND };
          })(),
      ],
    ];
    const OUTPUT_LIMIT_SETTLEMENT = {
      failureCode: "output-limit-reached",
      basis: "model-call-failure",
      modelCallFailure: "output-exhausted",
    } as const;

    it.each(cutOutcomes)(
      "keeps %s as the run's output-bound failure instead of an answer",
      async (_label, stream) => {
        const minted = mintedAuthority();
        const hub = new CodingRuntimeEventHub();

        await callGatewayStreamed(minted, hub, stream);

        expect(hub.lastModelCallFailure(RUN_ID)).toBe("output-exhausted");
        expect(hub.lastModelCallGatewayCut(RUN_ID)).toBe(true);
        expect(terminalFailure(minted, hub)).toEqual(OUTPUT_LIMIT_SETTLEMENT);
        const [frame] = turnFailureFrames(hub);
        expect(frame).toMatchObject({ failureCode: "output-exhausted" });
      },
    );

    it("publishes exactly one turn-failure frame for one cut", async () => {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();

      await callGatewayStreamed(
        minted,
        hub,
        cutOutcomes[0]?.[1] as () => AsyncIterable<GatewayStreamChunk>,
      );

      const frames = turnFailureFrames(hub);
      expect(frames).toHaveLength(1);
    });

    it("keeps the cut over an earlier provider failure, and a real answer still supersedes it", async () => {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();
      await callGateway(minted, hub, [failing(new TransportError("synthetic reset"))]);
      expect(hub.lastModelCallFailure(RUN_ID)).toBe("stream-incomplete");

      await callGatewayStreamed(
        minted,
        hub,
        cutOutcomes[1]?.[1] as () => AsyncIterable<GatewayStreamChunk>,
      );
      expect(terminalFailure(minted, hub)).toEqual(OUTPUT_LIMIT_SETTLEMENT);

      await expect(callGateway(minted, hub, [answered()])).resolves.toMatchObject({ status: 200 });
      expect(hub.lastModelCallFailure(RUN_ID)).toBeUndefined();
      expect(hub.lastModelCallGatewayCut(RUN_ID)).toBe(false);
    });

    // A finished answer that still exceeds the budget is the gateway's cut only when no steered
    // repair preceded it; after a repair ran, the model exhausted its output again.
    function overBudgetFinished(
      outputRepair: NormalizedResponse["outputRepair"],
    ): () => AsyncIterable<GatewayStreamChunk> {
      return (): AsyncIterable<GatewayStreamChunk> =>
        (async function* (): AsyncGenerator<GatewayStreamChunk> {
          await Promise.resolve();
          const base = answer();
          yield {
            type: "done",
            response: {
              ...base,
              usage: { ...base.usage, completionTokens: 5_000 },
              ...(outputRepair === undefined ? {} : { outputRepair }),
            },
          };
        })();
    }

    it.each([
      [undefined, "output-limit-reached", true],
      ["recovered", "output-exhausted-repeated", false],
    ] as const)(
      "settles a finished over-budget answer after repair %s as %s",
      async (repair, failureCode, gatewayCut) => {
        const minted = mintedAuthority();
        const hub = new CodingRuntimeEventHub();

        await callGatewayStreamed(minted, hub, overBudgetFinished(repair));

        expect(hub.lastModelCallGatewayCut(RUN_ID)).toBe(gatewayCut);
        expect(terminalFailure(minted, hub)).toEqual({
          failureCode,
          basis: "model-call-failure",
          modelCallFailure: "output-exhausted",
        });
        expect(turnFailureFrames(hub)).toHaveLength(1);
      },
    );

    // The buffered delivery's two output-bound refusals: a finished answer past the budget, and the
    // reasoning a provider with a required continuation returned past its bound. Each is one failed
    // call the gateway cut, published once and settled as the output bound.
    // Owner decision 2026-11-24: the fixture sits one byte past the gateway's own reasoning bound at
    // the profile's output allowance rather than at a restated size or ratio.
    const BUFFERED_REASONING_BOUND = "r".repeat(outputByteBackstop(profileMaxOutputTokens()) + 1);
    const bufferedCuts: readonly (readonly [string, NormalizedResponse, boolean])[] = [
      [
        "a finished answer past the budget",
        { ...answer(), usage: { ...answer().usage, completionTokens: 5_000 } },
        false,
      ],
      [
        "the reasoning of a required continuation past its bound",
        { ...answer(), reasoning: BUFFERED_REASONING_BOUND },
        true,
      ],
    ];

    it.each(bufferedCuts)(
      "settles a buffered call cut as %s with one output-exhausted frame",
      async (_label, response, requiredContinuation) => {
        const minted = mintedAuthority();
        const hub = new CodingRuntimeEventHub();

        await handleCodingSidecarGatewayChatCompletions(
          chatRequest(minted.capability, "synthetic"),
          gatewayDeps(minted, hub, [(): Promise<NormalizedResponse> => Promise.resolve(response)], {
            providerSettings: requiredContinuation
              ? { reasoningContinuation: "required-with-tools" }
              : undefined,
          }),
        );

        expect(turnFailureFrames(hub)).toEqual([
          expect.objectContaining({ failureCode: "output-exhausted" }),
        ]);
        expect(terminalFailure(minted, hub)).toEqual(OUTPUT_LIMIT_SETTLEMENT);
      },
    );

    it("lets a later provider failure replace the cut's evidence", async () => {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();
      await callGatewayStreamed(
        minted,
        hub,
        cutOutcomes[1]?.[1] as () => AsyncIterable<GatewayStreamChunk>,
      );

      await callGateway(minted, hub, [failing(new TransportError("synthetic reset"))]);

      expect(hub.lastModelCallGatewayCut(RUN_ID)).toBe(false);
      expect(terminalFailure(minted, hub).failureCode).toBe("provider-unavailable");
    });
  });

  // The CI-repair run's own budget refused the call before the authority was asked, so the authority
  // never recorded a refusal and the run named no limit (F9's own cause). The budget's closed reason
  // then decides which limit it names (#3873 review): only a repair that ran past its runtime limit
  // names the time limit, and every other refusal names no limit of the run.
  describe("a call the run's CI-repair budget refused", () => {
    async function refusedBy(reason: CiRepairBudgetBlockReason): Promise<{
      readonly minted: ReturnType<typeof mintedAuthority>;
      readonly hub: CodingRuntimeEventHub;
    }> {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();
      const refusingBudget: CiRepairExecutionBudget = {
        admitTool: () => undefined,
        admitModelCall: () => ({ accepted: false, reason }),
        observed: () => undefined,
      };

      await expect(
        callGateway(minted, hub, [answered()], "synthetic", (capability) =>
          admitModelCallWithCiRepair(minted.authority, () => refusingBudget, capability),
        ),
      ).resolves.toMatchObject({ status: 403 });
      expect(hub.lastModelCallFailure(RUN_ID)).toBe("turn-rejected");
      return { minted, hub };
    }

    it("names the time limit a repair that ran past its runtime limit refused the call with", async () => {
      const { minted, hub } = await refusedBy("deadline-exhausted");

      expect(terminalFailure(minted, hub)).toEqual({
        failureCode: "envelope-duration-exhausted",
        basis: "envelope-duration",
        modelCallFailure: "turn-rejected",
      });
    });

    // The reviewer's failure scenario, with no scripted answer anywhere on the path: a CI repair that
    // runs past its runtime limit has its next model call refused by the real controller, through the
    // real reservation and the real authority, and the run settles on what that limit is.
    it("settles the time limit for a repair that really ran past its runtime limit", async () => {
      const minted = mintedAuthority();
      const hub = new CodingRuntimeEventHub();
      const { controller, clock } = realRepairBudget(100);

      // Inside its limit the repair admits the call, so the route answers it.
      await expect(
        callGateway(minted, hub, [answered()], "synthetic", (capability) =>
          admitModelCallWithCiRepair(minted.authority, () => controller, capability),
        ),
      ).resolves.toMatchObject({ status: 200 });
      clock.now += 100;
      await expect(
        callGateway(minted, hub, [answered()], "synthetic", (capability) =>
          admitModelCallWithCiRepair(minted.authority, () => controller, capability),
        ),
      ).resolves.toMatchObject({ status: 403 });

      expect(terminalFailure(minted, hub)).toEqual({
        failureCode: "envelope-duration-exhausted",
        basis: "envelope-duration",
        modelCallFailure: "turn-rejected",
      });
    });

    it.each([
      "attempt-budget-exhausted",
      "authority-denied",
      "storage-unavailable",
      "storage-capacity",
      "clock-drift",
    ] as const)(
      "names neither limit for a refusal for %s: the run settles on the failed model step it is",
      async (reason) => {
        const { minted, hub } = await refusedBy(reason);

        expect(terminalFailure(minted, hub)).toEqual({
          failureCode: "model-turn-failed",
          basis: "model-call-failure",
          modelCallFailure: "turn-rejected",
        });
      },
    );
  });
});
