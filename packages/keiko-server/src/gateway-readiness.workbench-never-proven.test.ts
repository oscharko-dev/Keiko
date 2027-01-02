// #3578 (last residual): a configured chat model nobody had proven tool calling for stayed
// `no-tool-calling` behind every gateway that is not a recognised LiteLLM, because only the LiteLLM
// startup probe ever asked such a model for its forced tool-call proof. ADR-0171
// owner amendment 2026-11-05: passive profile reads are metadata-only. The explicit
// check=1 action alone may request the existing bounded tool/context verification;
// no read, model selection or diagnostic age starts a basic-chat health probe.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultChatCapability,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
} from "@oscharko-dev/keiko-model-gateway";
import { codingWorkbenchModelEligibility } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { handleCodingSidecarGatewayProfile } from "./coding-sidecar-gateway.js";
import {
  codingWorkbenchProbesSettledForTests,
  WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS,
  ensureCodingWorkbenchContextWindows,
  resetCodingWorkbenchContextWindowProbesForTests,
  runGatewayReadiness,
} from "./gateway-readiness.js";
import { modelIdEvidence } from "./observability/model-id-evidence.js";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";
import type { RouteContext } from "./routes.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";

const CHAT = "plain-chat";
const EMBEDDING = "plain-embedding";
const PROFILE_CORRELATION = "profile-read-3578";

const compositions: UiHandlerDeps[] = [];
const directories: string[] = [];
afterEach(async (): Promise<void> => {
  for (const deps of compositions.splice(0)) await deps.dispose?.();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  resetCodingWorkbenchContextWindowProbesForTests();
  resetServerLogger();
});

function provider(modelId: string): Record<string, unknown> {
  // No `tokenCounter: "litellm"`: a plain OpenAI-compatible endpoint, the shape of the residual.
  return {
    modelId,
    baseUrl: "https://gateway.example.invalid/v1",
    apiKey: "throwaway-key",
    timeoutMs: 1000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
}

function embeddingCapability(): ModelCapability {
  return {
    id: EMBEDDING,
    kind: "embedding",
    contextWindow: 8191,
    maxOutputTokens: 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "runtime-configured embedding endpoint",
    preferredUseCases: ["Embeddings"],
    knownLimitations: [],
  };
}

// A never-proven chat model: the default chat capability carries `toolCalling: false` and no
// proof. Its window is declared and large, so only the tool-calling proof is missing.
function neverProvenChat(): ModelCapability {
  return { ...createDefaultChatCapability(CHAT), contextWindow: 64_000, maxOutputTokens: 2000 };
}

function plainConfig(
  capabilities: readonly ModelCapability[],
): ReturnType<typeof parseGatewayConfig> {
  return parseGatewayConfig({
    providers: capabilities.map((capability) => provider(capability.id)),
    capabilities,
  });
}

interface Observed {
  readonly deps: UiHandlerDeps;
  readonly events: ServerLogEvent[];
}

async function observedDeps(config: ReturnType<typeof parseGatewayConfig>): Promise<Observed> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-never-proven-"));
  directories.push(dir);
  const events: ServerLogEvent[] = [];
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    env: {},
    uiDbPath: join(dir, "ui.db"),
    evidenceDir: join(dir, "evidence"),
    activityLog: {
      write: (event: ServerLogEvent): void => {
        events.push(event);
      },
    },
  });
  compositions.push(deps);
  deps.gatewayConfig?.set(config, true);
  // Startup checks no model: the person activates the chat model in Settings > Models before the
  // Workbench is opened (ADR-0171 D2, amended 2026-11-16).
  const holder = deps.gatewayConfig;
  if (holder !== undefined && config.providers.some((candidate) => candidate.modelId === CHAT)) {
    await runGatewayReadiness(
      { modelId: CHAT, options: { probes: ["chat"] } },
      deps,
      "corr-settings-activation",
      "settings",
    );
    expect(holder.verifiedCapability(CHAT)?.fields.conversationReady).toBe(true);
  }
  return { deps, events };
}

interface GatewayCall {
  readonly model: string;
  readonly tools: boolean;
}

type ToolAnswer = "calls" | "refuses" | "unauthorized" | "forced-refused";

interface StubbedGateway {
  readonly calls: GatewayCall[];
  readonly toolCalls: () => number;
  // Flipped after the startup chat check: every later request is answered 503, as a gateway at
  // peak load does. The probe then ends without a verdict.
  busy: boolean;
}

function chatReply(message: Record<string, unknown>): Response {
  return Response.json({ choices: [{ message, finish_reason: "stop" }] });
}

function toolReply(answer: ToolAnswer, raw: string): Response {
  if (answer === "refuses") return new Response("", { status: 400 });
  if (answer === "unauthorized") return new Response("", { status: 401 });
  if (answer === "forced-refused") {
    const choice = (JSON.parse(raw) as { tool_choice?: unknown }).tool_choice;
    if (choice !== undefined && choice !== "auto") return new Response("", { status: 400 });
    return chatReply({ content: "OK" });
  }
  return chatReply({
    content: "OK",
    tool_calls: [{ function: { name: "report_readiness", arguments: '{"status":"ok"}' } }],
  });
}

// The fake gateway answers a plain chat request normally and answers the forced tool-call request
// as the test chooses. No real network: the global fetch is the only egress the probes use.
function stubGateway(toolAnswer: ToolAnswer, gate?: Promise<void>): StubbedGateway {
  const calls: GatewayCall[] = [];
  const gateway: StubbedGateway = {
    calls,
    toolCalls: (): number => calls.filter((call) => call.tools).length,
    busy: false,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init: RequestInit) => {
      const raw = typeof init.body === "string" ? init.body : "{}";
      const tools = raw.includes("report_readiness");
      calls.push({ model: (JSON.parse(raw) as { model?: string }).model ?? "absent", tools });
      if (gateway.busy) return new Response("", { status: 503 });
      if (tools) await gate;
      return tools ? toolReply(toolAnswer, raw) : chatReply({ content: "OK" });
    }),
  );
  return gateway;
}

function profileContext(correlationId = PROFILE_CORRELATION, check = false): RouteContext {
  return {
    correlationId,
    url: new URL(`http://127.0.0.1/api/coding-sidecar/gateway/profile${check ? "?check=1" : ""}`),
  } as RouteContext;
}

function storedChat(deps: UiHandlerDeps): ModelCapability {
  const model = deps.gatewayConfig
    ?.current()
    ?.capabilities?.find((capability) => capability.id === CHAT);
  if (model === undefined) throw new TypeError("Expected the configured chat model.");
  return model;
}

function workbenchRuns(events: readonly ServerLogEvent[]): readonly ServerLogEvent[] {
  return events.filter(
    (event) =>
      event.op === "gateway.readiness.automatic.started" &&
      event.extra?.probeTrigger === "profile-read",
  );
}

describe("a never-proven chat model behind a plain gateway", () => {
  it("is probed only by an explicit check and admitted once the probe proves tool calling", async () => {
    const gateway = stubGateway("calls");
    const { deps } = await observedDeps(plainConfig([neverProvenChat()]));
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("ineligible");
    expect(gateway.toolCalls()).toBe(0);
    const callsBeforePassive = gateway.calls.length;
    await handleCodingSidecarGatewayProfile(profileContext("profile-passive-read"), deps);
    await codingWorkbenchProbesSettledForTests();
    expect(gateway.calls).toHaveLength(callsBeforePassive);
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("ineligible");

    const profile = await handleCodingSidecarGatewayProfile(
      profileContext("profile-explicit-check", true),
      deps,
    );

    expect(gateway.toolCalls()).toBe(1);
    expect(profile.body).toMatchObject({ status: "available", modelAlias: CHAT });
    expect(storedChat(deps)).toMatchObject({
      toolCalling: true,
      toolCallingVerification: { status: "verified" },
    });
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("eligible");
  });

  it("stays ineligible with the truthful reason when the probe refutes tool calling, and is not probed again", async () => {
    const gateway = stubGateway("refuses");
    const { deps, events } = await observedDeps(plainConfig([neverProvenChat()]));

    const first = await handleCodingSidecarGatewayProfile(
      profileContext(PROFILE_CORRELATION, true),
      deps,
    );
    await codingWorkbenchProbesSettledForTests();
    // A refused forced tool call may be retried in another request shape within the one probe.
    const requestsOfTheProbe = gateway.toolCalls();
    const second = await handleCodingSidecarGatewayProfile(
      profileContext("profile-read-again"),
      deps,
    );
    await codingWorkbenchProbesSettledForTests();

    expect(requestsOfTheProbe).toBeGreaterThan(0);
    expect(gateway.toolCalls()).toBe(requestsOfTheProbe);
    expect(workbenchRuns(events)).toHaveLength(1);
    expect(first.body).toEqual({ status: "unavailable", reason: "no-tool-calling" });
    expect(second.body).toEqual({ status: "unavailable", reason: "no-tool-calling" });
    expect(storedChat(deps)).toMatchObject({
      toolCalling: false,
      toolCallingVerification: { status: "unsupported" },
    });
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("ineligible");
  });

  // FU-1221-02.1 (#4931): another model's unanswered probe says nothing about the asked one.
  it("keeps a refuted model's verdict while another model's probe went unanswered", async () => {
    const other = "other-chat";
    const gateway = stubGateway("refuses");
    const { deps } = await observedDeps(
      plainConfig([neverProvenChat(), { ...neverProvenChat(), id: other }]),
    );
    await handleCodingSidecarGatewayProfile(profileContext(PROFILE_CORRELATION, true), deps);
    await codingWorkbenchProbesSettledForTests();
    await runGatewayReadiness(
      { modelId: other, options: { probes: ["chat"] } },
      deps,
      "corr-other-activation",
      "settings",
    );
    gateway.busy = true;
    await ensureCodingWorkbenchContextWindows(deps, other, "corr-other-probe", true);
    await codingWorkbenchProbesSettledForTests();

    const asked = await handleCodingSidecarGatewayProfile(
      {
        correlationId: "profile-asked-model",
        url: new URL(`http://127.0.0.1/api/coding-sidecar/gateway/profile?modelId=${CHAT}`),
      } as RouteContext,
      deps,
    );

    expect(asked.body).toEqual({ status: "unavailable", reason: "no-tool-calling" });
  });

  it("is probed once however many profile reads arrive while the probe runs", async () => {
    let release: () => void = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway = stubGateway("calls", gate);
    const { deps, events } = await observedDeps(plainConfig([neverProvenChat()]));
    const callsBeforePassive = gateway.calls.length;
    await Promise.all(
      [1, 2, 3].map((index) =>
        handleCodingSidecarGatewayProfile(profileContext(`passive-${String(index)}`), deps),
      ),
    );
    expect(gateway.calls).toHaveLength(callsBeforePassive);
    expect(workbenchRuns(events)).toHaveLength(0);

    const reads = [1, 2, 3].map((index) =>
      handleCodingSidecarGatewayProfile(
        profileContext(`profile-read-${String(index)}`, true),
        deps,
      ),
    );
    await vi.waitFor(() => {
      expect(gateway.toolCalls()).toBe(1);
    });
    release();
    await Promise.all(reads);
    await codingWorkbenchProbesSettledForTests();
    await handleCodingSidecarGatewayProfile(profileContext("profile-read-after"), deps);

    expect(gateway.toolCalls()).toBe(1);
    expect(workbenchRuns(events)).toHaveLength(1);
  });

  // Customer 1.3.4: an unanswered probe is no verdict, and nothing runs until someone asks again. The
  // Workbench neither claims a running check nor calls the model unable to use tools.
  it("is not probed again by a passive read after a probe the gateway never answered", async () => {
    const gateway = stubGateway("calls");
    const { deps, events } = await observedDeps(plainConfig([neverProvenChat()]));
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    gateway.busy = true;

    const first = await handleCodingSidecarGatewayProfile(
      profileContext(PROFILE_CORRELATION, true),
      deps,
    );
    await codingWorkbenchProbesSettledForTests();
    const callsOfTheProbe = gateway.calls.length;
    const second = await handleCodingSidecarGatewayProfile(
      profileContext("profile-read-again"),
      deps,
    );
    await codingWorkbenchProbesSettledForTests();

    expect(callsOfTheProbe).toBeGreaterThan(0);
    expect(gateway.calls).toHaveLength(callsOfTheProbe);
    expect(workbenchRuns(events)).toHaveLength(1);
    // No verdict: the model is neither admitted nor called unable, and no check is claimed.
    expect(first.body).toEqual({ status: "unavailable", reason: "tool-calling-unverified" });
    expect(second.body).toEqual({ status: "unavailable", reason: "tool-calling-unverified" });
    expect(storedChat(deps).toolCallingVerification).toBeUndefined();
    // The stored state already says "not checked", so no stored verdict was rewritten.
    const shortfalls = sink.events.filter(
      (event) =>
        event.op === "coding-sidecar.gateway.readiness-insufficient" &&
        event.correlationId === "profile-read-again",
    );
    expect(shortfalls.map((event) => event.extra)).toEqual([
      expect.objectContaining({
        reason: "tool-calling-unverified",
        probeMode: "passive",
      }),
    ]);
  });

  it("retries an unanswered tool proof only after another explicit check", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const gateway = stubGateway("calls");
      const { deps, events } = await observedDeps(plainConfig([neverProvenChat()]));
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      gateway.busy = true;
      const retry = profileContext("profile-read-early", true);
      retry.url.searchParams.set("modelId", CHAT);
      const first = await handleCodingSidecarGatewayProfile(retry, deps);
      expect(first.body).toHaveProperty("retryAfterMs", WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS);
      await codingWorkbenchProbesSettledForTests();
      expect(workbenchRuns(events)).toHaveLength(1);
      const earlyRead = profileContext("profile-read-withheld", true);
      earlyRead.url.searchParams.set("modelId", CHAT);
      vi.advanceTimersByTime(12_345);
      const early = await handleCodingSidecarGatewayProfile(earlyRead, deps);
      expect(early.body).toMatchObject({
        reason: "tool-calling-unverified",
        retryAfterMs: WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS - 12_345,
      });
      expect(workbenchRuns(events)).toHaveLength(1);
      const line = sink.events.find(
        (event) =>
          event.op === "coding-sidecar.gateway.readiness-insufficient" &&
          event.correlationId === "profile-read-withheld",
      );
      expect(line?.extra).toMatchObject({ probeMode: "cooldown" });
      gateway.busy = false;
      vi.advanceTimersByTime(WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS - 12_345);
      retry.url.searchParams.delete("check");
      const passive = await handleCodingSidecarGatewayProfile(retry, deps);
      expect(passive.body).not.toHaveProperty("retryAfterMs");
      await codingWorkbenchProbesSettledForTests();
      expect(workbenchRuns(events)).toHaveLength(1);

      retry.url.searchParams.set("check", "1");
      await handleCodingSidecarGatewayProfile(retry, deps);
      await codingWorkbenchProbesSettledForTests();
      expect(workbenchRuns(events)).toHaveLength(2);
      expect(storedChat(deps).toolCallingVerification?.status).toBe("verified");
    } finally {
      vi.useRealTimers();
    }
  });

  // A check that ran without a verdict must leave "Check tool calling" working.
  it.each(["unauthorized", "forced-refused"] as const)(
    "checks again on request after an answer that is no verdict: %s",
    async (answer) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const gateway = stubGateway(answer);
        const { deps } = await observedDeps(plainConfig([neverProvenChat()]));
        await handleCodingSidecarGatewayProfile(profileContext(PROFILE_CORRELATION, true), deps);
        await codingWorkbenchProbesSettledForTests();
        const asked = gateway.toolCalls();
        expect(asked).toBeGreaterThan(0);
        expect(storedChat(deps).toolCallingVerification).toBeUndefined();

        vi.advanceTimersByTime(WORKBENCH_INCONCLUSIVE_REPROBE_COOLDOWN_MS);
        await handleCodingSidecarGatewayProfile(profileContext("profile-read-check", true), deps);
        await codingWorkbenchProbesSettledForTests();
        expect(gateway.toolCalls()).toBeGreaterThan(asked);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("never probes a model that is not a chat model, and probes the chat model next to it", async () => {
    const gateway = stubGateway("calls");
    const { deps } = await observedDeps(plainConfig([neverProvenChat(), embeddingCapability()]));
    const callsBefore = gateway.calls.length;

    await handleCodingSidecarGatewayProfile(profileContext(PROFILE_CORRELATION, true), deps);
    await codingWorkbenchProbesSettledForTests();

    expect(gateway.toolCalls()).toBe(1);
    expect(gateway.calls.slice(callsBefore).map((call) => call.model)).not.toContain(EMBEDDING);
    // Configuration owns the embedding startup proof. This Workbench action never adds one.
    expect(gateway.calls.filter((call) => call.model === EMBEDDING)).toHaveLength(
      gateway.calls.slice(0, callsBefore).filter((call) => call.model === EMBEDDING).length,
    );
  });

  it("asks nothing of a gateway that serves no chat model at all", async () => {
    const gateway = stubGateway("calls");
    const { deps } = await observedDeps(plainConfig([embeddingCapability()]));

    await ensureCodingWorkbenchContextWindows(deps, undefined, PROFILE_CORRELATION);
    await codingWorkbenchProbesSettledForTests();

    expect(gateway.calls).toEqual([]);
  });

  it("records the request on the existing automatic run, body-free and under the read's correlation", async () => {
    stubGateway("calls");
    const { deps, events } = await observedDeps(plainConfig([neverProvenChat()]));

    await handleCodingSidecarGatewayProfile(profileContext(PROFILE_CORRELATION, true), deps);

    const [started] = workbenchRuns(events);
    expect(started).toMatchObject({
      op: "gateway.readiness.automatic.started",
      correlationId: PROFILE_CORRELATION,
      extra: {
        modelIdDigest: modelIdEvidence(CHAT).modelIdDigest,
        probeCount: 1,
        probeBasis: "never-proven",
        probeTrigger: "profile-read",
      },
    });
    const startedLine = expectActivityLogProof(
      "gateway.readiness.automatic.started.line",
      formatActivityLogProofLine(started ?? {}),
    );
    expect(startedLine).toMatchObject({
      correlationId: PROFILE_CORRELATION,
      probeBasis: "never-proven",
      probeTrigger: "profile-read",
    });
    const completed = events.find(
      (event) =>
        event.op === "gateway.readiness.automatic.completed" &&
        event.correlationId === PROFILE_CORRELATION,
    );
    expect(completed?.extra).toMatchObject({ overallStatus: "ready", probeCount: 1 });
    expect(JSON.stringify([started, completed])).not.toContain(CHAT);
  });
});

// The same rule serves the file-configured gateway of the issue: the loader strips a proof that
// aged out, and the stripped model is a verification target, not a model that cannot call tools.
describe("a file-configured chat model whose tool-calling proof aged out", () => {
  const AGE_MS = 25 * 60 * 60 * 1_000;

  function agedProofConfig(): ReturnType<typeof parseGatewayConfig> {
    const configProvider = provider(CHAT);
    const raw = parseGatewayConfig({ providers: [configProvider], capabilities: [] });
    const [loadedProvider] = raw.providers;
    if (loadedProvider === undefined) throw new TypeError("Expected the configured provider.");
    return parseGatewayConfig({
      providers: [configProvider],
      capabilities: [
        {
          ...neverProvenChat(),
          toolCalling: true,
          toolCallingVerification: {
            status: "verified",
            checkedAt: new Date(Date.now() - AGE_MS).toISOString(),
            probe: "gateway-tool-calling-v1",
            configurationFingerprint: toolCallingConfigurationFingerprint(loadedProvider),
          },
        },
      ],
    });
  }

  it("is renewed only by an explicit tool check after a passive read leaves it unchanged", async () => {
    const gateway = stubGateway("calls");
    const { deps } = await observedDeps(agedProofConfig());
    // The loader refuses tools on the aged proof; only a renewed proof may admit them.
    expect(storedChat(deps).toolCalling).toBe(false);
    expect(gateway.toolCalls()).toBe(0);
    const callsBeforePassive = gateway.calls.length;
    await handleCodingSidecarGatewayProfile(profileContext("profile-passive-read"), deps);
    await codingWorkbenchProbesSettledForTests();
    expect(gateway.calls).toHaveLength(callsBeforePassive);
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("tool-calling-unverified");

    const profile = await handleCodingSidecarGatewayProfile(
      profileContext("profile-explicit-check", true),
      deps,
    );

    expect(gateway.toolCalls()).toBe(1);
    expect(profile.body).toMatchObject({ status: "available", modelAlias: CHAT });
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("eligible");
  });
});

// Walk of 1.5.3: Gateway Setup activates the default model and stores the tool-calling step that
// ended without a verdict as `unverified`. The Workbench lists that model for one explicit tool
// check; opening a window (`check=use`) or reading passively sends it nothing, and the explicit
// check (`check=1`) proves it.
describe("a chat model Gateway Setup kept with an unconfirmed tool proof", () => {
  function unconfirmedByGatewaySetup(): ReturnType<typeof parseGatewayConfig> {
    const configProvider = provider(CHAT);
    const raw = parseGatewayConfig({ providers: [configProvider], capabilities: [] });
    const [loadedProvider] = raw.providers;
    if (loadedProvider === undefined) throw new TypeError("Expected the configured provider.");
    return parseGatewayConfig({
      providers: [configProvider],
      capabilities: [
        {
          ...neverProvenChat(),
          toolCalling: false,
          toolCallingVerification: {
            status: "unverified",
            checkedAt: new Date().toISOString(),
            probe: "gateway-tool-calling-v1",
            configurationFingerprint: toolCallingConfigurationFingerprint(loadedProvider),
          },
        },
      ],
    });
  }

  it("is checked only by the explicit action, never by a window opening", async () => {
    const gateway = stubGateway("calls");
    const { deps, events } = await observedDeps(unconfirmedByGatewaySetup());
    expect(deps.gatewayConfig?.verifiedCapability(CHAT)?.fields.conversationReady).toBe(true);
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("ineligible");
    const callsBefore = gateway.calls.length;

    const opening = await handleCodingSidecarGatewayProfile(
      {
        correlationId: "profile-window-opening",
        url: new URL("http://127.0.0.1/api/coding-sidecar/gateway/profile?check=use"),
      } as RouteContext,
      deps,
    );
    await codingWorkbenchProbesSettledForTests();

    expect(gateway.calls).toHaveLength(callsBefore);
    expect(workbenchRuns(events)).toHaveLength(0);
    expect(opening.body).toMatchObject({ status: "unavailable" });

    const explicit = await handleCodingSidecarGatewayProfile(
      profileContext("profile-explicit-tool-check", true),
      deps,
    );

    expect(gateway.toolCalls()).toBe(1);
    expect(workbenchRuns(events)).toHaveLength(1);
    expect(explicit.body).toMatchObject({ status: "available", modelAlias: CHAT });
    expect(codingWorkbenchModelEligibility(storedChat(deps))).toBe("eligible");
  });
});

describe("the subscription and policy guard", () => {
  it.each([
    {
      label: "a subscription model source",
      override: (deps: UiHandlerDeps): UiHandlerDeps => ({
        ...deps,
        codingSidecarGatewayModelSourceResolver: (): "chatgpt-codex-subscription-profile" =>
          "chatgpt-codex-subscription-profile",
      }),
      reason: "subscription-source",
    },
    {
      label: "a deployment policy that disables the sidecar",
      override: (deps: UiHandlerDeps): UiHandlerDeps => ({
        ...deps,
        env: { ...deps.env, KEIKO_CODING_SIDECAR_DISABLED: "true" },
      }),
      reason: "deployment-policy-disabled",
    },
  ])("probes nothing under $label", async ({ override, reason }) => {
    const gateway = stubGateway("calls");
    const { deps } = await observedDeps(plainConfig([neverProvenChat()]));
    const callsBefore = gateway.calls.length;

    const profile = await handleCodingSidecarGatewayProfile(profileContext(), override(deps));
    await codingWorkbenchProbesSettledForTests();

    expect(profile.body).toEqual({ status: "unavailable", reason });
    expect(gateway.calls).toHaveLength(callsBefore);
  });
});
