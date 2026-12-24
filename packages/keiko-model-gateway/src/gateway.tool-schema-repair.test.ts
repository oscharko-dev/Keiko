import {
  CallerAttemptAdmissionError,
  ContextOverflowError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { activityLogLossCounters } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  deriveContextProfile,
  deriveContextProfileFromCapability,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { describe, expect, it, vi } from "vitest";
import {
  gatewayCatalogAdvertisement,
  openCodeGatewayCatalogAdvertisement,
} from "./__fixtures__/toolCatalog.js";
import { schemaMismatchGuidance } from "./toolSchemaCorrection.js";
import { Gateway, type GatewayCallRequest, type GatewaySpendReservation } from "./gateway.js";
import {
  transportAttemptAdmission,
  type TransportAttemptRequest,
} from "./gateway-attempt-admission.js";
import type { GatewaySendGate } from "./gateway-physical-send.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import { countGatewayPromptTokens } from "./prompt-token-accounting.js";
import { createGatewayToolCatalogBridge, GatewayToolCatalogError } from "./toolCatalogBridge.js";
import { OpenAiAdapter } from "./openai-adapter.js";
import type {
  Clock,
  GatewayConfig,
  ModelProviderConfig,
  NormalizedResponse,
  ProviderAdapter,
} from "./types.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const MODEL_ID = "fixture-model";
const NOW = Date.parse("2026-09-05T00:00:00.000Z");
const INVALID_ARGUMENT_SECRET = "private-invalid-argument-body";

it("keeps repaired catalog diagnostics correlated without unwired projection loss", async () => {
  const events: ModelGatewayLogEvent[] = [];
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(invalidArguments("call-repair-correlation"))
    .mockResolvedValueOnce(successfulResponse());
  const gateway = new Gateway(config(), {
    clock: clock(),
    random: (): number => 1,
    fetchImpl,
    log: {
      write: (event): void => {
        events.push(event);
      },
    },
  });
  const unwiredBefore = activityLogLossCounters()["port-unwired"];
  await gateway.chat(request());
  expect(activityLogLossCounters()["port-unwired"]).toBe(unwiredBefore);
  const projected = events.filter((event) => event.op === "gateway.tool-catalog.projected");
  expect(projected).toHaveLength(2);
  for (const event of projected) expect(event.correlationId).toBe("correlation-1");
});

class FixtureClock implements Clock {
  #current = NOW;

  now(): number {
    return this.#current;
  }

  sleep(ms: number): Promise<void> {
    this.#current += ms;
    return Promise.resolve();
  }
}

function clock(): Clock {
  return new FixtureClock();
}

function provider(overrides: Partial<ModelProviderConfig> = {}): ModelProviderConfig {
  return {
    modelId: MODEL_ID,
    baseUrl: "https://provider.example/v1",
    apiKey: "fixture-key",
    timeoutMs: 30_000,
    maxRetries: 2,
    retryBaseDelayMs: 1,
    ...overrides,
  };
}

function config(contextWindow = 64_000): GatewayConfig {
  return {
    capabilities: [
      {
        id: MODEL_ID,
        kind: "chat",
        contextWindow,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: true,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "fixture",
        preferredUseCases: [],
        knownLimitations: [],
      },
    ],
    providers: [provider()],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 1_000, halfOpenProbes: 1 },
  };
}

function request(): GatewayCallRequest {
  return {
    modelId: MODEL_ID,
    messages: [{ role: "user", content: "bounded fixture request" }],
    toolCatalog: openCodeGatewayCatalogAdvertisement(NOW),
    logContext: { correlationId: "correlation-1" },
  };
}

function expectOfferedToolCorrection(init: RequestInit | undefined): void {
  const { messages } = parsedProviderBody(init);
  expect(messages).toEqual([
    expect.objectContaining({ role: "user" }),
    expect.objectContaining({
      role: "system",
      content: expect.stringMatching(/tool.*not offered.*keiko_workspace_read/u) as string,
    }),
  ]);
  expect(JSON.stringify(messages)).not.toMatch(/PRIVATE|call-unoffered|bash/u);
}

function catalogPromptCosts(input: GatewayCallRequest): {
  readonly bare: number;
  readonly full: number;
} {
  const tools = createGatewayToolCatalogBridge(input, (): number => NOW).tools;
  return {
    bare: countGatewayPromptTokens(input),
    full: countGatewayPromptTokens({ ...input, tools }),
  };
}

function adapterWithTransportCount(promptTokens: number, fetchImpl: typeof fetch): ProviderAdapter {
  const adapter = new OpenAiAdapter({
    fetchImpl,
    requestId: "transport-count-proof",
    costClass: "medium",
    now: (): number => NOW,
  });
  return {
    attemptAdmissionBoundary: "transport",
    call: (input: TransportAttemptRequest, provider): Promise<NormalizedResponse> => {
      const admit = input[transportAttemptAdmission];
      if (admit === undefined) throw new Error("Missing message-aware transport admission");
      const intercepted: TransportAttemptRequest = {
        ...input,
        [transportAttemptAdmission]: (admission, messages): ReturnType<typeof admit> =>
          admit({ ...admission, promptTokens }, messages),
      };
      return adapter.call(intercepted, provider);
    },
  };
}

describe("bound catalog physical caller grant", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "refuses malformed transport prompt count %s before caller, spend or HTTP admission",
    async (promptTokens) => {
      const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(successfulResponse()));
      const settle = vi.fn();
      const admission = vi.fn(() => ({ settle }));
      const reserve = vi.fn(() => ({ settle }));
      const gateway = new Gateway(config(), {
        adapter: adapterWithTransportCount(promptTokens, fetchImpl),
        clock: clock(),
        spendBudget: { reserve },
      });
      await expect(
        gateway.chat({ ...request(), attemptAdmission: admission }),
      ).rejects.toBeInstanceOf(CallerAttemptAdmissionError);
      expect(admission).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(settle).not.toHaveBeenCalled();
      expect(gateway.circuitStatus(MODEL_ID).consecutiveFailures).toBe(0);
    },
  );

  it("accepts a zero transport count while retaining the existing local caller floor", async () => {
    const input: GatewayCallRequest = {
      modelId: MODEL_ID,
      messages: [{ role: "user", content: "bounded fixture request" }],
    };
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(successfulResponse()));
    const settle = vi.fn();
    const admission = vi.fn(() => ({ settle }));
    const gateway = new Gateway(config(), {
      adapter: adapterWithTransportCount(0, fetchImpl),
      clock: clock(),
    });
    await expect(gateway.chat({ ...input, attemptAdmission: admission })).resolves.toMatchObject({
      content: "corrected",
    });
    expect(admission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ promptTokens: countGatewayPromptTokens(input) }),
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledOnce();
  });

  it("refuses the full catalog prompt before HTTP when only its message text fits", async () => {
    const initial = request();
    const costs = catalogPromptCosts(initial);
    const grant = Math.floor((costs.bare + costs.full) / 2);
    expect(costs.bare).toBeLessThan(grant);
    expect(grant).toBeLessThan(costs.full);
    const seen: number[] = [];
    const settled: unknown[] = [];
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(successfulResponse()));
    const gateway = new Gateway(config(), { fetchImpl, clock: clock() });
    const failure: unknown = await gateway
      .chat({
        ...initial,
        attemptAdmission: (input) => {
          seen.push(input.promptTokens);
          return input.promptTokens > grant
            ? undefined
            : {
                settle: (usage): void => {
                  settled.push(usage);
                },
              };
        },
      })
      .catch((error: unknown) => error);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(CallerAttemptAdmissionError);
    expect(seen).toEqual([costs.full]);
    expect(settled).toEqual([]);
    expect(gateway.circuitStatus(MODEL_ID).consecutiveFailures).toBe(0);
  });

  it("charges the full canonical catalog prompt to a sufficient caller grant", async () => {
    const initial = request();
    const costs = catalogPromptCosts(initial);
    expect(costs.full).toBeGreaterThan(costs.bare);
    const seen: number[] = [];
    const settled: unknown[] = [];
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(successfulResponse()));
    const gateway = new Gateway(config(), { fetchImpl, clock: clock() });
    const answer = await gateway.chat({
      ...initial,
      attemptAdmission: (input) => {
        seen.push(input.promptTokens);
        return input.promptTokens > costs.full
          ? undefined
          : {
              settle: (usage): void => {
                settled.push(usage);
              },
            };
      },
    });
    expect(answer.content).toBe("corrected");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(seen).toEqual([costs.full]);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ promptTokens: 12, completionTokens: 1 });
  });
});

function providerResponse(toolCallId: string, name: string, args: unknown): Response {
  return new Response(
    JSON.stringify({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: "",
            tool_calls: [
              {
                id: toolCallId,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function successfulResponse(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: "corrected" } }],
      usage: { prompt_tokens: 12, completion_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function parsedProviderBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new TypeError("Expected provider JSON body");
  return JSON.parse(init.body) as Record<string, unknown>;
}

// #3873: the catalog's changeset is the replacement form with every member required, so the
// invalid call carries a schema-valid `edits` entry (and the empty `deletions`/`renames` the
// dialect demands) while `files` and `selectedFiles` stay the two invalid properties the pins count.
function invalidArguments(callId: string): Response {
  return providerResponse(callId, "keiko_changeset_edit", {
    changeset: {
      edits: [
        {
          file: "src/a.ts",
          oldString: INVALID_ARGUMENT_SECRET,
          newString: INVALID_ARGUMENT_SECRET,
          replaceAll: false,
        },
      ],
      deletions: [],
      renames: [],
      files: INVALID_ARGUMENT_SECRET,
      selectedFiles: [],
    },
  });
}

async function observedRepairPromptTokens(): Promise<number> {
  const events: ModelGatewayLogEvent[] = [];
  let calls = 0;
  await new Gateway(config(), {
    clock: clock(),
    random: (): number => 1,
    fetchImpl: (): Promise<Response> =>
      Promise.resolve(++calls === 1 ? invalidArguments("call-margin") : successfulResponse()),
    log: { write: (event): void => void events.push(event) },
  }).chat(request());
  const tokens = events.find((event) => event.op === "gateway.tool-catalog.repair")?.extra
    ?.promptTokens;
  if (typeof tokens !== "number") throw new TypeError("Expected measured repair token count");
  return tokens;
}

describe("Gateway bounded tool-schema repair", () => {
  it("retries an offered invalid-shape call with one body-free correction in the provider request", async () => {
    const bodies: Record<string, unknown>[] = [];
    const reserved: GatewayCallRequest[] = [];
    const settle = vi.fn();
    const events: ModelGatewayLogEvent[] = [];
    let providerCalls = 0;
    const fetchImpl: typeof fetch = (_url, init) => {
      bodies.push(parsedProviderBody(init));
      providerCalls += 1;
      return Promise.resolve(
        providerCalls === 1 ? invalidArguments("call-actual-1") : successfulResponse(),
      );
    };
    const gateway = new Gateway(config(), {
      fetchImpl,
      clock: clock(),
      random: (): number => 1,
      spendBudget: {
        reserve: (_capability, seen): GatewaySpendReservation => {
          reserved.push(seen);
          return { settle };
        },
      },
      log: { write: (event): void => void events.push(event) },
    });

    await expect(gateway.chat(request())).resolves.toMatchObject({
      content: "corrected",
      toolCalls: [],
    });

    expect(bodies).toHaveLength(2);
    expect(reserved).toHaveLength(2);
    expect(reserved[1]?.messages).toHaveLength(2);
    const serializedRepair = JSON.stringify(bodies[1]);
    expect(serializedRepair).toContain("call-actual-1");
    expect(serializedRepair).toContain("keiko_changeset_edit");
    expect(serializedRepair).toContain("rejected before execution");
    // Run 7 (2026-09-10): the correction names the declared properties that failed, in the
    // schema's vocabulary, so the model can fix the call instead of repeating it; the arguments
    // themselves are never quoted back.
    // (`files` is a string, `selectedFiles` is empty against minItems 1; the `edits` entry is
    // schema-valid, its strings bounded only by length, so the secret passes it.)
    expect(serializedRepair).toContain(
      "Properties whose value does not match the schema: changeset.files, changeset.selectedFiles.",
    );
    expect(serializedRepair).not.toContain(INVALID_ARGUMENT_SECRET);
    const repairEvent = events.find((event) => event.op === "gateway.tool-catalog.repair");
    expect(repairEvent).toMatchObject({
      correlationId: "correlation-1",
      extra: {
        state: "scheduled",
        reason: "invalid-shape",
        toolCallId: "call-actual-1",
        offeredAlias: "keiko_changeset_edit",
        missingRequiredCount: 0,
        invalidPathCount: 2,
        unexpectedPropertyCount: 0,
        correctionMessageCount: 1,
        effectStarted: false,
      },
    });
    expect(JSON.stringify(events)).not.toContain(INVALID_ARGUMENT_SECRET);
    const persisted = expectActivityLogProof(
      "gateway.tool-catalog.repair.emitted-line",
      formatActivityLogProofLine(repairEvent ?? {}),
    );
    expect(persisted).toMatchObject({
      state: "scheduled",
      reason: "invalid-shape",
      toolCallId: "call-actual-1",
      offeredAlias: "keiko_changeset_edit",
    });
  });

  it("returns the corrected tool call only after its arguments pass catalog binding", async () => {
    const events: ModelGatewayLogEvent[] = [];
    const args = {
      changeset: {
        edits: [{ file: "src/a.ts", oldString: "before", newString: "after", replaceAll: false }],
        deletions: [],
        renames: [],
        files: [{ file: "src/a.ts", expectedContentHash: sha256Hex("before") }],
        selectedFiles: ["src/a.ts"],
      },
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(invalidArguments("call-invalid"))
      .mockResolvedValueOnce(providerResponse("call-corrected", "keiko_changeset_edit", args));
    const result = await new Gateway(config(), {
      clock: clock(),
      random: (): number => 1,
      fetchImpl,
      log: { write: (event): void => void events.push(event) },
    }).chat(request());

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.toolCalls).toMatchObject([
      {
        id: "call-corrected",
        name: "keiko_changeset_edit",
        arguments: args,
        invocation: { kind: "bound", offerId: "offer-1", arguments: args },
      },
    ]);
    expect(events.filter((event) => event.op === "gateway.tool-catalog.call-bound")).toHaveLength(
      1,
    );
    expect(events.filter((event) => event.op === "gateway.tool-catalog.repair")).toHaveLength(1);
  });

  it("announces the schema correction to the caller admission on the corrected attempt only", async () => {
    const announced: (true | undefined)[] = [];
    let providerCalls = 0;
    const fetchImpl: typeof fetch = () => {
      providerCalls += 1;
      return Promise.resolve(
        providerCalls === 1 ? invalidArguments("call-actual-1") : successfulResponse(),
      );
    };
    await new Gateway(config(), { fetchImpl, clock: clock(), random: (): number => 1 }).chat({
      ...request(),
      attemptAdmission: (input) => {
        announced.push(input.correctsUnusableAttempt);
        return { settle: (): void => undefined };
      },
    });
    expect(announced).toEqual([undefined, true]);
  });

  it("logs a correction the caller refuses with its actual cause, not the rejected shape", async () => {
    const events: ModelGatewayLogEvent[] = [];
    const fetchImpl: typeof fetch = () => Promise.resolve(invalidArguments("call-actual-1"));
    const failure: unknown = await new Gateway(config(), {
      fetchImpl,
      clock: clock(),
      random: (): number => 1,
      log: { write: (event): void => void events.push(event) },
    })
      .chat({
        ...request(),
        attemptAdmission: (input) =>
          input.correctsUnusableAttempt === true ? undefined : { settle: (): void => undefined },
      })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "GATEWAY_ATTEMPT_ADMISSION_DENIED" });
    const repairStates = events
      .filter((event) => event.op === "gateway.tool-catalog.repair")
      .map((event) => ({ state: event.extra?.state, reason: event.extra?.reason }));
    expect(repairStates).toEqual([
      { state: "scheduled", reason: "invalid-shape" },
      { state: "denied", reason: "attempt-admission-denied" },
    ]);
  });

  it("hashes an oversized provider tool-call id before writing bounded repair evidence", async () => {
    const providerToolCallId = `call-${"provider-controlled".repeat(20)}`;
    const events: ModelGatewayLogEvent[] = [];
    const corrected: NormalizedResponse = {
      modelId: MODEL_ID,
      content: "corrected",
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: "provider-request",
        promptTokens: 12,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "medium",
      },
    };
    let providerCalls = 0;
    const gateway = new Gateway(config(), {
      clock: clock(),
      random: (): number => 1,
      adapter: {
        call: (): Promise<NormalizedResponse> => {
          providerCalls += 1;
          if (providerCalls > 1) return Promise.resolve(corrected);
          return Promise.reject(
            new GatewayToolCatalogError("invalid-arguments", undefined, true, {
              toolCallId: providerToolCallId,
              offeredAlias: "keiko_changeset_edit",
            }),
          );
        },
      },
      log: { write: (event): void => void events.push(event) },
    });

    await expect(gateway.chat(request())).resolves.toMatchObject({ content: "corrected" });

    expect(events.find((event) => event.op === "gateway.tool-catalog.repair")?.extra).toMatchObject(
      { toolCallId: `tool-call-${sha256Hex(providerToolCallId)}` },
    );
    expect(JSON.stringify(events)).not.toContain(providerToolCallId);
  });

  // Run 7 (2026-09-10): gpt-5.4 omitted the properties the managed-runtime dialect declares required
  // (`caseSensitive`, `includeGlobs`, `excludeGlobs`) three times in a row; a correction that only
  // said "match the schema" never told it which ones. The correction now lists them and states the
  // dialect's rule; the rejected line carries the same names for the operator.
  it("names the missing required properties and the dialect rule in the correction", async () => {
    const bodies: Record<string, unknown>[] = [];
    const events: ModelGatewayLogEvent[] = [];
    let providerCalls = 0;
    const gateway = new Gateway(config(), {
      clock: clock(),
      random: (): number => 1,
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(parsedProviderBody(init));
        providerCalls += 1;
        return Promise.resolve(
          providerCalls === 1
            ? providerResponse("call-search-1", "keiko_repository_search", {
                mode: "literal",
                query: INVALID_ARGUMENT_SECRET,
                maxResults: 5,
              })
            : successfulResponse(),
        );
      },
      log: { write: (event): void => void events.push(event) },
    });

    await expect(gateway.chat(request())).resolves.toMatchObject({ content: "corrected" });

    const serializedRepair = JSON.stringify(bodies[1]);
    expect(serializedRepair).toContain(
      "Missing required properties: caseSensitive, excludeGlobs, includeGlobs. Every property the schema declares is required; pass an explicit value such as false or [] when a property does not apply.",
    );
    expect(serializedRepair).not.toContain(INVALID_ARGUMENT_SECRET);
    expect(events.find((event) => event.op === "gateway.tool-catalog.rejected")).toMatchObject({
      extra: {
        catalogReason: "invalid-shape",
        canonicalToolId: "keiko.repo.search",
        missingRequired: ["caseSensitive", "excludeGlobs", "includeGlobs"],
        missingRequiredCount: 3,
        invalidPathCount: 0,
        unexpectedPropertyCount: 0,
        droppedPathCount: 0,
      },
    });
    expect(events.find((event) => event.op === "gateway.tool-catalog.repair")).toMatchObject({
      extra: {
        missingRequiredCount: 3,
        invalidPathCount: 0,
        unexpectedPropertyCount: 0,
        droppedPathCount: 0,
      },
    });
    expect(JSON.stringify(events)).not.toContain(INVALID_ARGUMENT_SECRET);
  });

  it("replaces the correction suffix across exhausted retries instead of growing the request", async () => {
    const bodies: Record<string, unknown>[] = [];
    const events: ModelGatewayLogEvent[] = [];
    let providerCalls = 0;
    const gateway = new Gateway(config(), {
      clock: clock(),
      random: (): number => 1,
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(parsedProviderBody(init));
        providerCalls += 1;
        return Promise.resolve(invalidArguments(`call-${String(providerCalls)}`));
      },
      log: { write: (event): void => void events.push(event) },
    });

    // The correction budget is spent: the last call goes to the runtime, which answers the model.
    const handed = await gateway.chat(request());
    expect(handed.toolCalls.map(({ id, name }) => ({ id, name }))).toEqual([
      { id: "call-3", name: "keiko_changeset_edit" },
    ]);
    expect(handed.toolCalls[0]?.invocation).toBeUndefined();

    expect(bodies).toHaveLength(3);
    expect(JSON.stringify(bodies)).not.toContain(INVALID_ARGUMENT_SECRET);
    expect(bodies.map((body) => (body.messages as unknown[]).length)).toEqual([1, 2, 2]);
    expect(JSON.stringify(bodies[1])).toContain("call-1");
    expect(JSON.stringify(bodies[2])).toContain("call-2");
    expect(JSON.stringify(bodies[2])).not.toContain("call-1");
    expect(events.filter((event) => event.op === "gateway.tool-catalog.repair")).toHaveLength(2);
  });

  it("retries an unoffered bash call with the actual tools and no rejected payload", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(providerResponse("call-unoffered", "bash", { command: "PRIVATE" }))
      .mockResolvedValueOnce(successfulResponse());
    const gateway = new Gateway(config(), { clock: clock(), random: (): number => 1, fetchImpl });

    const fixed = await gateway.chat(request());
    expect(fixed.toolCalls.every(({ name }) => name !== "bash")).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expectOfferedToolCorrection(fetchImpl.mock.calls[1]?.[1]);
  });

  // A chat turn corrects this itself in its next round; a second loop here would double the calls
  // and end in "try again later" instead of the true refusal (#4357).
  it("leaves an unoffered call of any other consumer to that consumer's own next round", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(providerResponse("call-unoffered", "not_an_offered_tool", {}));
    const gateway = new Gateway(config(), { clock: clock(), random: (): number => 1, fetchImpl });

    await expect(
      gateway.chat({ ...request(), toolCatalog: gatewayCatalogAdvertisement(NOW) }),
    ).rejects.toMatchObject({ code: "GATEWAY_MALFORMED_TOOL_CALL", retryable: false });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("rejects an overflowing explicit output reservation before even the first provider call", async () => {
    // Relocated to admission: the old repair-only guard allowed the first over-budget request.
    const base = { ...request(), maxOutputTokens: 4_096 };
    const tools = createGatewayToolCatalogBridge(base, (): number => NOW).tools;
    const basePromptTokens = countGatewayPromptTokens({ messages: base.messages, tools });
    const contextWindow = basePromptTokens + 2_048;
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(invalidArguments("call-context")));
    const events: ModelGatewayLogEvent[] = [];
    const gateway = new Gateway(config(contextWindow), {
      fetchImpl,
      clock: clock(),
      log: { write: (event): void => void events.push(event) },
    });
    await expect(gateway.chat(base)).rejects.toBeInstanceOf(ContextOverflowError);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(events.find((event) => event.op === "gateway.prompt.admission")).toMatchObject({
      extra: { state: "overflow", promptTokens: basePromptTokens, outputBudget: 4_096 },
    });
    expect(JSON.stringify(events)).not.toContain(INVALID_ARGUMENT_SECRET);
  });

  it("does not create repair metadata before a provider call is safely captured", () => {
    const bridge = createGatewayToolCatalogBridge(request(), (): number => NOW);
    const argumentsWithCycle: Record<string, unknown> = {};
    argumentsWithCycle.self = argumentsWithCycle;
    expect(() =>
      bridge.bind({
        id: "call-cycle",
        name: "keiko_changeset_edit",
        arguments: argumentsWithCycle,
      }),
    ).toThrow(expect.objectContaining({ repair: undefined, retryable: false }));
  });

  it("refuses the reserved safety margin before a provider or repair call", async () => {
    const promptTokens = await observedRepairPromptTokens();
    const boundedConfig = config(promptTokens + 4_096);
    const capability = boundedConfig.capabilities?.[0];
    if (capability === undefined) throw new TypeError("Expected fixture capability");
    const defaults = deriveContextProfileFromCapability(capability);
    const context = deriveContextProfile({
      maxInputTokens: defaults.maxInputTokens,
      reservedOutputTokens: 4_096,
      safetyMarginTokens: defaults.safetyMarginTokens,
    });
    expect(context.safetyMarginTokens).toBeGreaterThan(0);
    expect(promptTokens).toBe(context.maxInputTokens - context.reservedOutputTokens);
    expect(promptTokens).toBeGreaterThan(context.effectiveInputBudget);
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(invalidArguments("call-margin")));
    const events: ModelGatewayLogEvent[] = [];
    const gateway = new Gateway(boundedConfig, {
      fetchImpl,
      clock: clock(),
      random: (): number => 1,
      log: { write: (event): void => void events.push(event) },
    });

    await expect(gateway.chat({ ...request(), maxOutputTokens: 4_096 })).rejects.toBeInstanceOf(
      ContextOverflowError,
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(events.find((event) => event.op === "gateway.prompt.admission")).toMatchObject({
      extra: {
        state: "overflow",
        inputBudget: context.effectiveInputBudget,
        outputBudget: 4_096,
      },
    });
  });
});

// PR #3452 review: the account lists distinct paths, capped and sorted, and counts what the cap left
// out. No offered tool declares more than sixteen distinct schema paths, so the "not listed" sentence
// cannot be reached through a provider round trip and is pinned directly, for both branches.
describe("schemaMismatchGuidance", () => {
  const repair = (
    droppedPathCount: number,
  ): NonNullable<Parameters<typeof schemaMismatchGuidance>[0]> => ({
    toolCallId: "call-1",
    offeredAlias: "keiko_changeset_edit",
    shape: {
      missingRequired: [],
      invalidPaths: ["changeset.patch"],
      unexpectedPropertyCount: 0,
      droppedPathCount,
    },
  });

  it("names how many distinct mismatching properties the capped account left out", () => {
    expect(schemaMismatchGuidance(repair(3))).toBe(
      " Properties whose value does not match the schema: changeset.patch. 3 further mismatching properties are not listed; check every remaining property against the schema.",
    );
    expect(schemaMismatchGuidance(repair(1))).toContain(
      "1 further mismatching property is not listed",
    );
  });

  it("says nothing about unlisted properties while the account is complete", () => {
    expect(schemaMismatchGuidance(repair(0))).toBe(
      " Properties whose value does not match the schema: changeset.patch.",
    );
    expect(schemaMismatchGuidance(undefined)).toBe("");
  });
});

// A streamed answer of one SSE frame, then [DONE].
function streamedFrame(delta: Record<string, unknown>, finishReason: string): Response {
  const frame = { choices: [{ index: 0, delta, finish_reason: finishReason }] };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function streamedToolCall(callId: string, name: string, args: unknown): Response {
  return streamedFrame(
    {
      tool_calls: [
        {
          index: 0,
          id: callId,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    "tool_calls",
  );
}

async function drainStream(gateway: Gateway): Promise<NormalizedResponse | undefined> {
  let done: NormalizedResponse | undefined;
  for await (const chunk of gateway.chatStream(request())) {
    if (chunk.type === "done") done = chunk.response;
  }
  return done;
}

// #3873 review (PR #3876): coding turns stream by default, so the bounded tool-schema repair the
// buffered path has always run now runs on the stream too. Tool calls are delivered only with the
// terminal answer, so a rejected tool call was never handed to the caller: the next attempt sends
// the original request plus ONE schema correction — never the identical request — on the
// provider's attempt count, logged like the buffered repair.
describe("Gateway streamed tool-schema repair (#3873 review)", () => {
  it("sends one schema correction after a tool-call-only stream the catalog rejected", async () => {
    const bodies: Record<string, unknown>[] = [];
    const events: ModelGatewayLogEvent[] = [];
    let providerCalls = 0;
    const gateway = new Gateway(config(), {
      clock: clock(),
      random: (): number => 1,
      fetchImpl: (_url, init): Promise<Response> => {
        bodies.push(parsedProviderBody(init));
        providerCalls += 1;
        return Promise.resolve(
          providerCalls === 1
            ? streamedToolCall("call-stream-1", "keiko_changeset_edit", {
                changeset: {
                  edits: [],
                  deletions: [],
                  renames: [],
                  files: INVALID_ARGUMENT_SECRET,
                  selectedFiles: [],
                },
              })
            : streamedFrame({ content: "corrected" }, "stop"),
        );
      },
      log: { write: (event): void => void events.push(event) },
    });

    await expect(drainStream(gateway)).resolves.toMatchObject({ content: "corrected" });

    expect(bodies).toHaveLength(2);
    const [first, second] = bodies.map((body) => body.messages as unknown[]);
    expect(second).toEqual([
      ...(first ?? []),
      { role: "system", content: expect.stringContaining("changeset.files") as unknown },
    ]);
    expect(JSON.stringify(second)).not.toContain(INVALID_ARGUMENT_SECRET);
    expect(
      events
        .filter((event) => event.op === "gateway.tool-catalog.repair")
        .map((event) => event.extra?.state),
    ).toEqual(["scheduled"]);
    expect(
      events
        .filter((event) => event.op === "gateway.retry.scheduled")
        .map((event) => event.extra?.reason),
    ).toEqual(["retryable-error"]);
  });

  // Answer text the caller already received commits the stream: a preface sentence, then a
  // malformed call, is not repaired, because a repair would deliver the sentence a second time. The
  // runtime gets the call and answers the model instead.
  it("hands a rejected tool call that follows delivered answer text to the runtime", async () => {
    const events: ModelGatewayLogEvent[] = [];
    const preface = { content: "I will edit the file." };
    const call = {
      tool_calls: [
        {
          index: 0,
          id: "call-after-text",
          type: "function",
          function: {
            name: "keiko_changeset_edit",
            arguments: JSON.stringify({
              changeset: {
                edits: [],
                deletions: [],
                renames: [],
                files: INVALID_ARGUMENT_SECRET,
                selectedFiles: [],
              },
            }),
          },
        },
      ],
    };
    const frames = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: preface }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: call, finish_reason: "tool_calls" }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(frames, { headers: { "content-type": "text/event-stream" } })),
    );
    const gateway = new Gateway(config(), {
      clock: clock(),
      fetchImpl,
      log: { write: (event): void => void events.push(event) },
    });

    const handed = await drainStream(gateway);
    expect(handed?.content).toBe("I will edit the file.");
    expect(handed?.toolCalls).toMatchObject([
      { id: "call-after-text", name: "keiko_changeset_edit" },
    ]);
    expect(handed?.toolCalls[0]?.invocation).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.op === "gateway.tool-catalog.repair")).toEqual([]);
  });

  it("repairs an unoffered bash call before delivering a streamed answer", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(streamedToolCall("call-unoffered", "bash", { command: "PRIVATE" }))
      .mockResolvedValueOnce(streamedFrame({ content: "corrected" }, "stop"));
    const gateway = new Gateway(config(), { clock: clock(), random: (): number => 1, fetchImpl });

    await expect(drainStream(gateway)).resolves.toMatchObject({
      content: "corrected",
      toolCalls: [],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expectOfferedToolCorrection(fetchImpl.mock.calls[1]?.[1]);
  });
});

it("refuses a complete schema-bearing repair that overflows only after the first call", async () => {
  const cfg = config(128_000);
  const capability = cfg.capabilities?.[0];
  if (capability === undefined) throw new Error("Missing capability");
  const profile = deriveContextProfileFromCapability(capability);
  const base = { ...request(), maxOutputTokens: profile.reservedOutputTokens };
  const tools = createGatewayToolCatalogBridge(base, (): number => NOW).tools;
  const build = (length: number): GatewayCallRequest => ({
    ...base,
    responseFormat: {
      type: "json_schema",
      name: "fixture",
      schema: { description: "x".repeat(length) },
    },
  });
  let low = 0;
  let high = 500_000;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (countGatewayPromptTokens({ ...build(middle), tools }) <= profile.effectiveInputBudget - 5)
      low = middle;
    else high = middle - 1;
  }
  const input = build(low);
  const initialTokens = countGatewayPromptTokens({ ...input, tools });
  expect(initialTokens).toBeLessThanOrEqual(profile.effectiveInputBudget);
  expect(initialTokens).toBeGreaterThan(profile.effectiveInputBudget - 10);
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(invalidArguments("call-margin")));
  const events: ModelGatewayLogEvent[] = [];
  const gateway = new Gateway(cfg, {
    fetchImpl,
    clock: clock(),
    random: (): number => 1,
    log: {
      write: (event): void => {
        events.push(event);
      },
    },
  });
  await expect(gateway.chat(input)).rejects.toBeInstanceOf(ContextOverflowError);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(
    events
      .filter((event) => event.op === "gateway.prompt.admission")
      .map((event) => event.extra?.state),
  ).toEqual(["admitted", "overflow"]);
});

it.each([false, true])(
  "joins catalog admission to one call lifecycle, expired=%s",
  async (expired) => {
    const events: ModelGatewayLogEvent[] = [];
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(successfulResponse()));
    const gateway = new Gateway(config(), {
      clock: clock(),
      fetchImpl,
      log: {
        write: (event): void => {
          events.push(event);
        },
      },
    });
    const input = {
      ...request(),
      toolCatalog: openCodeGatewayCatalogAdvertisement(expired ? NOW - 600_000 : NOW),
    };
    if (expired) {
      await expect(gateway.chat(input)).rejects.toBeInstanceOf(GatewayToolCatalogError);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(events.filter((event) => event.op === "gateway.tool-catalog.rejected")).toMatchObject([
        { correlationId: "correlation-1", errorKind: "validation-failed" },
      ]);
      expect(events.find((event) => event.op === "gateway.chat.failed")?.correlationId).toBe(
        "correlation-1",
      );
    } else {
      await gateway.chat(input);
      expect(events.filter((event) => event.op === "gateway.tool-catalog.projected")).toMatchObject(
        [{ correlationId: "correlation-1" }],
      );
    }
  },
);

// #4698 review: a schema correction announced, reserved and logged as scheduled lives on the
// attempt, so a caller's send gate held at ANY read (before an admission or before a send) leaves the
// correction announced on the corrected attempt's send only and logged as scheduled once.
describe("Gateway tool-schema repair under a held send gate (#4698 review)", () => {
  const invalidStreamedCall = (): Response =>
    streamedToolCall("call-stream-held", "keiko_changeset_edit", {
      changeset: {
        edits: [],
        deletions: [],
        renames: [],
        files: INVALID_ARGUMENT_SECRET,
        selectedFiles: [],
      },
    });

  async function correctedHeldAt(
    stream: boolean,
    holdAt: number | undefined,
  ): Promise<{
    readonly announced: (true | undefined)[];
    readonly states: unknown[];
    readonly sent: number;
    readonly reads: number;
  }> {
    const events: ModelGatewayLogEvent[] = [];
    let sent = 0;
    let reads = 0;
    let held = false;
    const gate: GatewaySendGate = {
      held: (): boolean => {
        reads += 1;
        if (reads === holdAt) held = true;
        return held;
      },
      released: (): Promise<void> => {
        held = false;
        return Promise.resolve();
      },
    };
    const fetchImpl: typeof fetch = () => {
      sent += 1;
      if (sent > 1)
        return Promise.resolve(
          stream ? streamedFrame({ content: "corrected" }, "stop") : successfulResponse(),
        );
      return Promise.resolve(stream ? invalidStreamedCall() : invalidArguments("call-held-1"));
    };
    const gateway = new Gateway(config(), {
      fetchImpl,
      clock: clock(),
      random: (): number => 1,
      log: { write: (event): void => void events.push(event) },
    });
    const announced: (true | undefined)[] = [];
    const call: GatewayCallRequest = {
      ...request(),
      sendGate: gate,
      attemptAdmission: (input) => {
        announced.push(input.correctsUnusableAttempt);
        return { settle: (): void => undefined };
      },
    };
    if (stream) {
      let content = "";
      for await (const chunk of gateway.chatStream({ ...call, stream: true })) {
        if (chunk.type === "done") content = chunk.response.content;
      }
      expect(content).toBe("corrected");
    } else {
      await expect(gateway.chat(call)).resolves.toMatchObject({ content: "corrected" });
    }
    const states = events
      .filter((event) => event.op === "gateway.tool-catalog.repair")
      .map((event) => event.extra?.state);
    return { announced, states, sent, reads };
  }

  it.each([
    ["buffered", false],
    ["streamed", true],
  ])("announces and logs a %s correction once wherever the gate holds", async (_case, stream) => {
    const unheld = await correctedHeldAt(stream, undefined);
    expect(unheld.announced).toEqual([undefined, true]);
    expect(unheld.states.filter((state) => state === "scheduled")).toHaveLength(1);
    expect(unheld.sent).toBe(2);
    for (let read = 1; read <= unheld.reads; read += 1) {
      const held = await correctedHeldAt(stream, read);
      expect(held.reads, `hold at read ${String(read)}`).toBeGreaterThan(unheld.reads);
      expect(held.announced, `hold at read ${String(read)}`).toEqual([undefined, true]);
      expect(held.states, `hold at read ${String(read)}`).toEqual(unheld.states);
      expect(held.sent, `hold at read ${String(read)}`).toBe(2);
    }
  });
});

// #4698 review: a tool offer lives on the call's own clock, which leaves out the time a caller held
// the call's sends, so a call held far past its offer's lifetime binds its tool calls after Resume.
describe("tool offers of a call held past their lifetime (#4698 review)", () => {
  const validSearch = {
    mode: "literal",
    query: "formatter",
    maxResults: 5,
    caseSensitive: false,
    excludeGlobs: [],
    includeGlobs: [],
  };

  async function heldPastOffer(
    stream: boolean,
    holdAt: number,
  ): Promise<{ readonly calls: number; readonly rejected: number }> {
    let current = NOW;
    const advancing: Clock = {
      now: (): number => current,
      sleep: (ms): Promise<void> => {
        current += ms;
        return Promise.resolve();
      },
    };
    let reads = 0;
    let held = false;
    const gate: GatewaySendGate = {
      held: (): boolean => {
        reads += 1;
        if (reads === holdAt) held = true;
        return held;
      },
      released: (): Promise<void> => {
        current += 2 * 60 * 60 * 1000;
        held = false;
        return Promise.resolve();
      },
    };
    const events: ModelGatewayLogEvent[] = [];
    const gateway = new Gateway(config(), {
      clock: advancing,
      random: (): number => 1,
      fetchImpl: (): Promise<Response> =>
        Promise.resolve(
          stream
            ? streamedToolCall("call-held-search", "keiko_repository_search", validSearch)
            : providerResponse("call-held-search", "keiko_repository_search", validSearch),
        ),
      log: { write: (event): void => void events.push(event) },
    });
    const call: GatewayCallRequest = { ...request(), sendGate: gate };
    let response: NormalizedResponse | undefined;
    if (stream) {
      for await (const chunk of gateway.chatStream({ ...call, stream: true }))
        if (chunk.type === "done") response = chunk.response;
    } else {
      response = await gateway.chat(call);
    }
    expect(reads).toBeGreaterThan(holdAt);
    return {
      calls: response?.toolCalls.length ?? 0,
      rejected: events.filter((event) => event.op === "gateway.tool-catalog.rejected").length,
    };
  }

  it.each([
    ["buffered", 1, false],
    ["buffered", 2, false],
    ["streamed", 1, true],
    ["streamed", 2, true],
  ] as const)(
    "binds a %s call's tool call after a two-hour hold at gate read %i",
    async (_case, holdAt, stream) => {
      await expect(heldPastOffer(stream, holdAt)).resolves.toEqual({ calls: 1, rejected: 0 });
    },
  );
});
