// #3591 (1.1.7): the field customer's LiteLLM/vLLM gateway answers slowly at peak load. The
// automatic Workbench probes used to run with the setup default timeout (30 s) and a timed-out
// long-context probe held the six-hour re-probe cooldown, so one slow answer locked the Coding
// Workbench out with no operator remedy but a restart. These pin the repaired policy.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { TimeoutError, TransportError } from "@oscharko-dev/keiko-security/errors/gateway";
import type {
  GatewayConfig,
  ModelCapability,
  ModelProviderConfig,
} from "@oscharko-dev/keiko-model-gateway";
import type { GatewayReadinessProbeResult } from "@oscharko-dev/keiko-contracts/bff-wire";
import { GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS } from "@oscharko-dev/keiko-model-gateway/internal/resilience";
import {
  LONG_CONTEXT_PROBE_TIMEOUT_FLOOR_MS,
  PROBE_GATEWAY_BUSY_WARNING,
  WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS,
  WORKBENCH_PROBE_TIMEOUT_FLOOR_MS,
  codingWorkbenchProbesSettledForTests,
  ensureCodingWorkbenchContextWindows,
  isCodingWorkbenchProbePending,
  probeInconclusive,
  probeProvider,
  probeTimeoutEvidence,
  resetCodingWorkbenchContextWindowProbesForTests,
  withholdRunningWorkbenchProbesForLiveRun,
} from "./gateway-readiness.js";
import type { UiHandlerDeps, VerifiedModelCapabilityObservation } from "./deps.js";

function provider(timeoutMs: number): ModelProviderConfig {
  return {
    modelId: "hosted-chat",
    baseUrl: "https://siu.llm.intern/v1",
    apiKey: "k",
    timeoutMs,
    // The stored configuration names its timeout (an operator's choice), as every Setup-written one does.
    timeoutConfigured: true,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
}

describe("probeProvider — probe timeout floors", () => {
  it("raises the long-context probe to its floor regardless of purpose", () => {
    expect(probeProvider(provider(30_000), "long_context", undefined).timeoutMs).toBe(
      LONG_CONTEXT_PROBE_TIMEOUT_FLOOR_MS,
    );
    expect(
      probeProvider(provider(30_000), "long_context", { purpose: "coding-workbench-auto" })
        .timeoutMs,
    ).toBe(LONG_CONTEXT_PROBE_TIMEOUT_FLOOR_MS);
  });

  it("raises every automatic Workbench probe to the Workbench floor", () => {
    expect(
      probeProvider(provider(30_000), "tool_calling", { purpose: "coding-workbench-auto" })
        .timeoutMs,
    ).toBe(WORKBENCH_PROBE_TIMEOUT_FLOOR_MS);
  });

  // The on-demand chat probe gates chat create/send; a 30 s probe that gives up on a slow gateway
  // would refuse every chat until its cooldown ends (#3591 review).
  it("raises the on-demand chat probe to the Workbench floor", () => {
    expect(probeProvider(provider(30_000), "chat", { purpose: "on-demand" }).timeoutMs).toBe(
      WORKBENCH_PROBE_TIMEOUT_FLOOR_MS,
    );
  });

  it.each(["on-demand", "coding-workbench-auto"] as const)(
    "allows a three-minute response-start delay for %s readiness",
    (purpose) => {
      expect(probeProvider(provider(30_000), "chat", { purpose }).timeoutMs).toBeGreaterThan(
        180_000,
      );
    },
  );

  it("keeps a configured timeout that already clears the floor, and the same object", () => {
    const generous = provider(LONG_CONTEXT_PROBE_TIMEOUT_FLOOR_MS + 1);
    expect(probeProvider(generous, "long_context", undefined)).toBe(generous);
  });

  it("leaves an operator-started chat probe on the configured timeout", () => {
    expect(probeProvider(provider(30_000), "chat", undefined).timeoutMs).toBe(30_000);
  });
});

// The start line records the bound each probe of the run actually runs under — one per probe
// family, each against its own provider (#3591 review).
describe("probeTimeoutEvidence", () => {
  const chat = provider(30_000);
  const embedding: ModelProviderConfig = {
    ...provider(45_000),
    modelId: "hosted-embedding",
  };
  const config: GatewayConfig = {
    providers: [chat, embedding],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 1 },
    capabilities: [
      { ...embeddingCapability("hosted-chat"), kind: "chat" },
      embeddingCapability("hosted-embedding"),
    ],
    reranker: {
      modelId: "hosted-reranker",
      baseUrl: "https://siu.llm.intern/rerank",
      apiKey: "k",
      timeoutMs: 20_000,
    },
  };

  function embeddingCapability(id: string): ModelCapability {
    return {
      id,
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
      throughputHint: "synthetic",
      preferredUseCases: [],
      knownLimitations: [],
    };
  }

  it("records every probe family of the run under its own provider's applied bound", () => {
    expect(
      probeTimeoutEvidence(config, chat, ["chat", "long_context", "embedding", "reranker"], {
        purpose: "coding-workbench-auto",
      }),
    ).toEqual({
      chatProbeTimeoutMs: WORKBENCH_PROBE_TIMEOUT_FLOOR_MS,
      longContextProbeTimeoutMs: LONG_CONTEXT_PROBE_TIMEOUT_FLOOR_MS,
      embeddingProbeTimeoutMs: GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS,
      rerankerProbeTimeoutMs: GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS,
    });
  });

  it("keeps a configured retrieval timeout that clears the floor", () => {
    const generous: GatewayConfig = {
      ...config,
      providers: [chat, { ...embedding, timeoutMs: GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS + 1 }],
    };
    expect(probeTimeoutEvidence(generous, chat, ["chat", "embedding"], undefined)).toEqual({
      chatProbeTimeoutMs: 30_000,
      embeddingProbeTimeoutMs: GATEWAY_RETRIEVAL_TIMEOUT_FLOOR_MS + 1,
    });
  });

  it("omits the families the run does not probe or cannot reach a provider for", () => {
    expect(
      probeTimeoutEvidence(
        { ...config, reranker: undefined },
        chat,
        ["chat", "reranker"],
        undefined,
      ),
    ).toEqual({ chatProbeTimeoutMs: 30_000 });
  });
});

describe("probeInconclusive", () => {
  const failed = (warning?: string): GatewayReadinessProbeResult => ({
    name: "long_context",
    status: "failed",
    latencyMs: 1,
    evidence: "synthetic",
    ...(warning === undefined ? {} : { warning }),
  });

  it("recognises only the module's own timeout and unreachable sentences", () => {
    expect(probeInconclusive(failed("The probe timed out before the provider answered."))).toBe(
      true,
    );
    expect(probeInconclusive(failed("The provider could not be reached for this probe."))).toBe(
      true,
    );
    expect(probeInconclusive(failed(PROBE_GATEWAY_BUSY_WARNING))).toBe(true);
    expect(
      probeInconclusive(
        failed("The provider could not complete this probe. Chat configuration was not changed."),
      ),
    ).toBe(false);
    expect(probeInconclusive(failed())).toBe(false);
    expect(
      probeInconclusive({
        ...failed("The probe timed out before the provider answered."),
        status: "passed",
      }),
    ).toBe(false);
  });
});

// A deps shape with ONE configured chat model whose gateway declared no token limits (the 4,096
// placeholder), a verified tool-call proof (so only the long-context probe is needed) and a fake
// transport whose behaviour each test chooses. Generation is unique per call so the module-level
// probe map never collides across tests.
let nextGeneration = 500;
function workbenchDeps(
  answer: () => Promise<Response>,
  geometry: Partial<
    Pick<ModelCapability, "contextWindow" | "contextWindowAssumed" | "maxInputTokens">
  > = {},
): {
  readonly deps: UiHandlerDeps;
  readonly calls: () => number;
} {
  const generation = (nextGeneration += 1);
  let calls = 0;
  const providerConfig = provider(30_000);
  const capability = {
    id: "hosted-chat",
    kind: "chat",
    contextWindow: 4_096,
    contextWindowAssumed: true,
    ...geometry,
    maxOutputTokens: 0,
    toolCalling: true,
    toolCallingVerification: {
      status: "verified",
      checkedAt: new Date().toISOString(),
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: "synthetic",
    },
    structuredOutput: false,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "synthetic",
    preferredUseCases: ["Coding"],
    knownLimitations: [],
  };
  const config = { providers: [providerConfig], capabilities: [capability] };
  const gatewayConfig = {
    storagePath: "/dev/null",
    current: (): typeof config => config,
    present: (): boolean => true,
    set: (): undefined => undefined,
    generation: (): number => generation,
    verification: (): string => "verified",
    recordVerification: (): undefined => undefined,
    // Every model of this fixture was activated in Settings > Models: only an activated model is
    // verified automatically for the Workbench (ADR-0171 D2, amended 2026-11-16).
    verifiedCapability: (modelId: string): VerifiedModelCapabilityObservation => ({
      modelId,
      generation: gatewayConfig.generation(),
      checkedAt: new Date().toISOString(),
      fields: { conversationReady: true },
    }),
    recordVerifiedCapability: (): undefined => undefined,
    clearVerifiedCapability: (): boolean => false,
  };
  const deps = {
    env: {},
    gatewayConfig,
    redactor: (value: unknown): unknown => value,
    gatewayReadinessFetch: (): Promise<Response> => {
      calls += 1;
      return answer();
    },
  } as unknown as UiHandlerDeps;
  return { deps, calls: () => calls };
}

describe("automatic Workbench probes — a live run keeps the gateway", () => {
  // The long-context probe alone: an activated model gets no basic-chat check (FU-1221-03.1).
  const CALLS_PER_MODEL = 1;

  afterEach(() => {
    resetCodingWorkbenchContextWindowProbesForTests();
  });

  function twoModelDeps(): {
    readonly deps: UiHandlerDeps;
    readonly calls: () => number;
    readonly setLive: (live: boolean) => void;
    readonly events: ServerLogEvent[];
  } {
    let live = false;
    const events: ServerLogEvent[] = [];
    const { deps, calls } = workbenchDeps(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ choices: [{ message: { content: "OK KEIKO_LONG_CONTEXT_SENTINEL" } }] }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const config = deps.gatewayConfig?.current();
    if (config === undefined) throw new TypeError("Expected a gateway config");
    const [firstProvider] = config.providers;
    const [firstCapability] = config.capabilities ?? [];
    if (firstProvider === undefined || firstCapability === undefined) {
      throw new TypeError("Expected a configured model");
    }
    Object.assign(config, {
      providers: [
        { ...firstProvider, tokenCounter: "litellm" as const },
        { ...firstProvider, modelId: "other-chat", tokenCounter: "litellm" as const },
      ],
      capabilities: [firstCapability, { ...firstCapability, id: "other-chat" }],
    });
    Object.assign(deps, {
      codingRuntimeOrchestrator: { hasLiveRun: (): boolean => live },
      activityLog: {
        write: (event: ServerLogEvent): void => {
          events.push(event);
        },
      },
    });
    return {
      deps,
      calls,
      events,
      setLive: (next): void => {
        live = next;
      },
    };
  }

  // #4351: a proof is started only for a model a person uses. A model that is merely listed receives
  // no request at all, in or out of a run; the withholding below is what remains for the proof of
  // the model in use that startup renews while nobody has chosen anything yet.
  it("proves only the model asked for during a run and sends nothing for the other listed model", async () => {
    const { deps, calls, events, setLive } = twoModelDeps();
    setLive(true);
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(CALLS_PER_MODEL);
    expect(events.some((event) => event.op === "gateway.readiness.automatic.withheld")).toBe(false);
  });

  // Startup no longer renews any proof (ADR-0171 D2, amended 2026-11-16). A re-proof that a changed
  // configuration queues is the background work that remains: a live run keeps the gateway for it.
  it.each(["primary", "secondary"])(
    "withholds the re-proof a configuration change queued while a %s run is live",
    async (owner) => {
      const { deps, calls, events, setLive } = twoModelDeps();
      let secondaryLive = false;
      if (owner === "secondary") Object.assign(deps, { hasLiveCodingRun: () => secondaryLive });
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new TypeError("Missing gateway holder");
      let generation = holder.generation();
      holder.generation = (): number => generation;
      const originalFetch = deps.gatewayReadinessFetch;
      if (originalFetch === undefined) throw new TypeError("Missing readiness fetch");
      Object.assign(deps, {
        gatewayReadinessFetch: (...args: Parameters<typeof fetch>): Promise<Response> => {
          if (calls() === 0) {
            generation += 1;
            if (owner === "secondary") secondaryLive = true;
            else setLive(true);
          }
          return originalFetch(...args);
        },
      });
      await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", "corr-stale-live-run");
      await codingWorkbenchProbesSettledForTests();
      expect(calls()).toBe(CALLS_PER_MODEL);
      const withheld = events.filter(
        (event) => event.op === "gateway.readiness.automatic.withheld",
      );
      expect(withheld).toHaveLength(1);
      const [event] = withheld;
      if (event === undefined) throw new TypeError("Expected a withheld line");
      expect(
        expectActivityLogProof(
          "gateway.readiness.automatic.withheld.line",
          formatActivityLogProofLine(event),
        ),
      ).toMatchObject({ reason: "live-run" });
      expect(event.extra).not.toHaveProperty("modelId");
    },
  );

  // A single-slot model that a background proof of an unchosen model is loading must give the slot
  // to a run that starts: withholding only before a queued probe started left an in-flight probe
  // (300 s floor) holding the gateway.
  describe("a probe already in flight when a run starts", () => {
    function hangingModel(hungModelId: string): {
      readonly deps: UiHandlerDeps;
      readonly events: ServerLogEvent[];
      readonly started: Promise<void>;
      readonly aborted: () => boolean;
      readonly recorded: () => number;
    } {
      const { deps, events } = twoModelDeps();
      let aborted = false;
      let recorded = 0;
      let markStarted: () => void = (): void => undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new TypeError("Missing gateway holder");
      holder.recordVerification = (): void => {
        recorded += 1;
      };
      const ok = (): Response =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "OK KEIKO_LONG_CONTEXT_SENTINEL" } }] }),
          { headers: { "content-type": "application/json" } },
        );
      Object.assign(deps, {
        gatewayReadinessFetch: (_url: unknown, init?: RequestInit): Promise<Response> => {
          if (typeof init?.body !== "string" || !init.body.includes(hungModelId)) {
            return Promise.resolve(ok());
          }
          markStarted();
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        },
      });
      return { deps, events, started, aborted: () => aborted, recorded: () => recorded };
    }

    it("ends an in-flight re-proof a configuration change queued, records no verdict and logs why", async () => {
      const { deps, calls, events } = twoModelDeps();
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new TypeError("Missing gateway holder");
      let generation = holder.generation();
      holder.generation = (): number => generation;
      let aborted = false;
      let markStarted: () => void = (): void => undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const originalFetch = deps.gatewayReadinessFetch;
      if (originalFetch === undefined) throw new TypeError("Missing readiness fetch");
      Object.assign(deps, {
        gatewayReadinessFetch: (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (calls() === 0) generation += 1;
          if (calls() < CALLS_PER_MODEL) return originalFetch(url, init);
          markStarted();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        },
      });
      await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", "corr-stale-in-flight");
      await started;
      expect(withholdRunningWorkbenchProbesForLiveRun(deps)).toBe(1);
      await codingWorkbenchProbesSettledForTests();
      expect(aborted).toBe(true);
      const withheld = events.filter(
        (event) => event.op === "gateway.readiness.automatic.withheld",
      );
      expect(withheld).toHaveLength(1);
      expect(withheld[0]?.extra).toMatchObject({ reason: "live-run" });
      const config = deps.gatewayConfig?.current();
      if (config === undefined) throw new TypeError("Expected a gateway config");
      // No verdict and no cooldown: the next read proves the model again.
      expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(false);
    });

    it("leaves the probe of the elected model alone", async () => {
      const { deps, aborted, started } = hangingModel("other-chat");
      const waiting = ensureCodingWorkbenchContextWindows(deps, "other-chat");
      await started;
      expect(withholdRunningWorkbenchProbesForLiveRun(deps)).toBe(0);
      expect(aborted()).toBe(false);
      void waiting;
    });
  });

  it("proves only the model asked for when no run is live, never every listed model", async () => {
    const { deps, calls, events } = twoModelDeps();
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(CALLS_PER_MODEL);
    expect(events.some((event) => event.op === "gateway.readiness.automatic.withheld")).toBe(false);
  });

  it("still proves a model chosen during a run", async () => {
    const { deps, calls, setLive } = twoModelDeps();
    setLive(true);
    await ensureCodingWorkbenchContextWindows(deps, "other-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(CALLS_PER_MODEL);
    const config = deps.gatewayConfig?.current();
    if (config === undefined) throw new TypeError("Expected a gateway config");
    expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(false);
  });
});

describe("automatic Workbench probes — an unanswered run is retried when someone asks", () => {
  it.each([false, true])(
    "lifts a successful proof cooldown only for changed configuration: %s",
    async (changed) => {
      const { deps, calls } = workbenchDeps(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: "OK KEIKO_LONG_CONTEXT_SENTINEL" } }],
            }),
            { headers: { "content-type": "application/json" } },
          ),
        ),
      );
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new TypeError("Missing gateway holder");
      let generation = holder.generation();
      holder.generation = (): number => generation;
      const originalFetch = deps.gatewayReadinessFetch;
      if (originalFetch === undefined) throw new TypeError("Missing readiness fetch");
      Object.assign(deps, {
        gatewayReadinessFetch: (...args: Parameters<typeof fetch>): Promise<Response> => {
          if (changed && calls() === 0) generation += 1;
          return originalFetch(...args);
        },
      });
      await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
      await codingWorkbenchProbesSettledForTests();
      // A configuration that changed under a successful proof proves the model again at once and
      // once: the change is the trigger, not a later read or a timer (customer 1.3.4).
      expect(calls()).toBe(changed ? 2 : 1);
      const current = holder.current();
      if (current === undefined) throw new TypeError("Expected current gateway config");
      expect(isCodingWorkbenchProbePending(current, "hosted-chat")).toBe(false);
      await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
      await codingWorkbenchProbesSettledForTests();
      expect(calls()).toBe(changed ? 2 : 1);
    },
  );

  it.each([
    { contextWindow: 16_000, contextWindowAssumed: false },
    { contextWindow: 128_000, maxInputTokens: 16_000 },
  ])(
    "does not repeatedly probe a declared geometry that cannot meet the minimum: %j",
    async (geometry) => {
      const { deps, calls } = workbenchDeps(
        () =>
          Promise.resolve(
            new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] })),
          ),
        geometry,
      );
      await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
      await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
      await codingWorkbenchProbesSettledForTests();
      expect(calls()).toBe(0);
    },
  );

  afterEach(() => {
    vi.useRealTimers();
    resetCodingWorkbenchContextWindowProbesForTests();
  });

  // Customer 1.3.4: a Workbench that re-read its profile re-probed every unanswered model each
  // minute. A passive read never retries one; a read that asks (the Workbench opening, a model chosen
  // in its picker) does, after the quiet that absorbs a burst of such reads — not six hours later.
  it("retries a probe the gateway never answered only when asked, not on a passive read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { deps, calls } = workbenchDeps(() => Promise.reject(new TimeoutError("synthetic")));

    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(1);

    vi.advanceTimersByTime(WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS * 10);
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(1);

    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", undefined, true);
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(2);

    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", undefined, true);
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(2);
  });

  it("treats an unreachable gateway like a timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { deps, calls } = workbenchDeps(() =>
      Promise.reject(new TransportError("synthetic unreachable")),
    );
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    vi.advanceTimersByTime(WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS);
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", undefined, true);
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(2);
  });

  // Review of #3591: a gateway at peak load answers 429/503 for a while. That is no verdict on
  // the model; it used to be stored as one and held the six-hour cooldown.
  it.each([429, 503])("treats a gateway that answered HTTP %s like a timeout", async (status) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { deps, calls } = workbenchDeps(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "busy" } }), {
          status,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    vi.advanceTimersByTime(WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS);
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", undefined, true);
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(2);
  });

  it("keeps the long cooldown for a probe the gateway answered and refused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { deps, calls } = workbenchDeps(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "context length exceeded" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(2);
    vi.advanceTimersByTime(WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS * 10);
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", undefined, true);
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(2);
  });

  // Review of #3591 relocated (customer 1.3.4): an unanswered probe is still no verdict and keeps
  // its short cooldown, but the verification it opened is closed once nothing runs, so the Workbench
  // never shows a check that is not happening and never re-reads in a loop. Only a request that asks
  // opens it again, and only a verdict from the gateway concludes it.
  it("closes the verification once an unanswered probe settled and reopens it only on request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    let answers = 0;
    let releaseSecond: (() => void) | undefined;
    const { deps, calls } = workbenchDeps(() => {
      answers += 1;
      if (answers === 1) return Promise.reject(new TimeoutError("synthetic"));
      // The basic check that explains the refused second probe is answered at once.
      if (answers > 2) return Promise.resolve(new Response("{}", { status: 400 }));
      return new Promise<Response>((resolve) => {
        releaseSecond = (): void => {
          resolve(
            new Response(JSON.stringify({ error: { message: "refused" } }), {
              status: 400,
              headers: { "content-type": "application/json" },
            }),
          );
        };
      });
    });
    const config = deps.gatewayConfig?.current();
    if (config === undefined) throw new Error("config missing");

    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(1);
    expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(false);

    vi.advanceTimersByTime(WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS);
    const second = ensureCodingWorkbenchContextWindows(deps, "hosted-chat", undefined, true);
    await vi.waitFor(() => {
      expect(releaseSecond).toBeDefined();
    });
    expect(calls()).toBe(2);
    expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(true);
    releaseSecond?.();
    await second;
    await codingWorkbenchProbesSettledForTests();
    expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(false);
  });

  it("reports the probe as pending while it runs and settled afterwards", async () => {
    let release: (() => void) | undefined;
    let sent = 0;
    const { deps } = workbenchDeps(
      () =>
        new Promise<Response>((resolve) => {
          sent += 1;
          if (sent > 1) resolve(new Response("{}", { status: 400 }));
          release = (): void => {
            resolve(
              new Response(JSON.stringify({ error: { message: "refused" } }), {
                status: 400,
                headers: { "content-type": "application/json" },
              }),
            );
          };
        }),
    );
    const config = deps.gatewayConfig?.current();
    if (config === undefined) throw new Error("config missing");
    const read = ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await vi.waitFor(() => {
      expect(release).toBeDefined();
    });
    expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(true);
    release?.();
    await read;
    await codingWorkbenchProbesSettledForTests();
    expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(false);
    expect(isCodingWorkbenchProbePending(config, "never-probed")).toBe(false);
  });

  it("gives an operator who raised the timeout a fresh attempt at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const { deps, calls } = workbenchDeps(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "refused" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(2);
    const current = deps.gatewayConfig?.current();
    if (current === undefined) throw new Error("config missing");
    const raised: GatewayConfig = {
      ...current,
      providers: current.providers.map((entry) => ({ ...entry, timeoutMs: 120_000 })),
    };
    const holder = deps.gatewayConfig;
    if (holder === undefined) throw new Error("holder missing");
    holder.current = (): GatewayConfig => raised;
    await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
    await codingWorkbenchProbesSettledForTests();
    expect(calls()).toBe(4);
  });
});

it("does not mask a real tool refusal behind an inconclusive long-context result", async () => {
  let calls = 0;
  const { deps } = workbenchDeps(() => {
    calls += 1;
    // The tool-calling check asks twice of a model that calls no tool (offered, then forced), so the
    // long-context probe is the third request (#4351); the refusal is then followed by basic chat.
    return calls === 3
      ? Promise.reject(new TimeoutError("Synthetic long-context outage"))
      : Promise.resolve(
          Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }),
        );
  });
  const holder = deps.gatewayConfig;
  const original = holder?.current();
  const model = original?.capabilities?.[0];
  if (holder === undefined || original === undefined || model === undefined)
    throw new TypeError("Expected original Workbench fixture.");
  const config = {
    ...original,
    providers: original.providers.map((item) => ({ ...item, tokenCounter: "litellm" as const })),
    capabilities: [
      { ...model, maxOutputTokens: 2000, toolCalling: false, toolCallingVerification: undefined },
    ],
  };
  holder.current = (): GatewayConfig => config;
  await ensureCodingWorkbenchContextWindows(
    deps,
    undefined,
    "corr-tool-refuted-long-inconclusive",
    true,
  );
  expect(calls).toBe(4);
  expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(false);
  resetCodingWorkbenchContextWindowProbesForTests();
});

// FU-1221-03.1: a pick sends only the probes it needs, and a probe that fails is then explained by
// one basic check, so a failure is never recorded from the feature probe alone.
describe("a Workbench verification without its own basic-chat check", () => {
  afterEach(() => {
    resetCodingWorkbenchContextWindowProbesForTests();
  });

  const answered = (): Response =>
    Response.json({
      choices: [{ message: { content: "OK KEIKO_LONG_CONTEXT_SENTINEL" }, finish_reason: "stop" }],
    });

  const CHAT_PROVEN_AT = "2020-01-01T00:00:00.000Z";

  function observed(answer: (call: number) => Promise<Response>): {
    readonly run: () => Promise<void>;
    readonly calls: () => number;
    readonly verdicts: string[];
    readonly recorded: VerifiedModelCapabilityObservation["fields"][];
    readonly stamps: (string | undefined)[];
    readonly deps: UiHandlerDeps;
    held: VerifiedModelCapabilityObservation["fields"];
    ready: boolean;
  } {
    let sent = 0;
    const { deps, calls } = workbenchDeps(() => answer((sent += 1)));
    const holder = deps.gatewayConfig;
    if (holder === undefined) throw new TypeError("Missing gateway holder");
    const state = {
      calls,
      verdicts: [] as string[],
      recorded: [] as VerifiedModelCapabilityObservation["fields"][],
      stamps: [] as (string | undefined)[],
      deps,
      held: {} as VerifiedModelCapabilityObservation["fields"],
      ready: true,
      run: async (): Promise<void> => {
        await ensureCodingWorkbenchContextWindows(deps, "hosted-chat");
        await codingWorkbenchProbesSettledForTests();
      },
    };
    Object.assign(holder, {
      recordVerification: (verdict: string): void => {
        state.verdicts.push(verdict);
      },
      recordVerifiedCapability: (
        _modelId: string,
        fields: VerifiedModelCapabilityObservation["fields"],
        _checkedAt: string,
        _generation: number,
        conversationCheckedAt?: string,
      ): void => {
        state.recorded.push(fields);
        state.stamps.push(conversationCheckedAt);
      },
      verifiedCapability: (modelId: string): VerifiedModelCapabilityObservation => ({
        modelId,
        generation: holder.generation(),
        checkedAt: new Date().toISOString(),
        conversationCheckedAt: CHAT_PROVEN_AT,
        fields: { ...state.held, conversationReady: state.ready },
      }),
    });
    return state;
  }

  it("sends only the requested probe when it passes", async () => {
    const gateway = observed(() => Promise.resolve(answered()));
    await gateway.run();
    expect(gateway.calls()).toBe(1);
    expect(gateway.verdicts).toEqual(["verified"]);
  });

  it.each([401, 404, 503])(
    "reports a gateway that answers %i as failed, not as partly ready",
    async (status) => {
      const gateway = observed(() => Promise.resolve(new Response("{}", { status })));
      await gateway.run();
      expect(gateway.verdicts).not.toContain("partial");
      expect(gateway.verdicts).toContain("failed");
    },
  );

  it.each([401, 404])("explains a refusal with %i by exactly one basic check", async (status) => {
    const gateway = observed(() => Promise.resolve(new Response("{}", { status })));
    await gateway.run();
    expect(gateway.calls()).toBe(2);
    expect(gateway.verdicts.at(-1)).toBe("failed");
    expect(gateway.recorded.at(-1)).toMatchObject({ conversationReady: false });
  });

  it("does not bring back an activation that failed while the probe ran", async () => {
    const gateway = observed(() => {
      gateway.ready = false;
      return Promise.resolve(answered());
    });
    await gateway.run();
    expect(gateway.recorded.length).toBeGreaterThan(0);
    expect(gateway.recorded.some((fields) => fields.conversationReady === true)).toBe(false);
  });

  it("keeps the time basic chat was proven when no basic chat was sent", async () => {
    const gateway = observed(() => Promise.resolve(answered()));
    gateway.held = { toolCalling: true };
    await gateway.run();
    expect([...new Set(gateway.stamps)]).toEqual([CHAT_PROVEN_AT]);
  });

  it("asks no basic chat about a refusal beside a proof that passed", async () => {
    const gateway = observed(() => Promise.resolve(answered()));
    const holder = gateway.deps.gatewayConfig;
    const original = holder?.current();
    const model = original?.capabilities?.[0];
    if (holder === undefined || original === undefined || model === undefined)
      throw new TypeError("Expected original Workbench fixture.");
    const unproven = {
      ...original,
      providers: original.providers.map((item) => ({ ...item, tokenCounter: "litellm" as const })),
      capabilities: [
        { ...model, maxOutputTokens: 2000, toolCalling: false, toolCallingVerification: undefined },
      ],
    };
    holder.current = (): GatewayConfig => unproven;
    await gateway.run();
    // The tool check asks twice of a model that calls no tool, then the long-context probe passes.
    expect(gateway.calls()).toBe(3);
  });
});

// 2026-11-16: only a model the person activated in Settings > Models is verified automatically. A
// Workbench check of a model nobody activated in this process sends nothing to the gateway.
it("never probes a model that was not activated, even on an explicit Workbench check", async () => {
  const { deps, calls } = workbenchDeps(() =>
    Promise.resolve(
      Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }),
    ),
  );
  const holder = deps.gatewayConfig;
  if (holder === undefined) throw new TypeError("Expected Workbench fixture.");
  holder.verifiedCapability = (): undefined => undefined;
  await ensureCodingWorkbenchContextWindows(deps, "hosted-chat", "corr-inactive-model", true);
  await ensureCodingWorkbenchContextWindows(deps, undefined, "corr-inactive-default", true);
  await codingWorkbenchProbesSettledForTests();
  expect(calls()).toBe(0);
  const config = holder.current();
  if (config === undefined) throw new TypeError("Expected Workbench configuration.");
  expect(isCodingWorkbenchProbePending(config, "hosted-chat")).toBe(false);
  resetCodingWorkbenchContextWindowProbesForTests();
});
