import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import { createDefaultChatCapability, type GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import { maxUtf8BytesForTokenBudget } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { buildUiHandlerDeps, modelUsedByPerson } from "./deps.js";
import { chatModelToolReadiness } from "./chat-tool-turn.js";
import { captureConversationReadinessAdmission } from "./conversation-readiness-admission.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  EMBEDDING_EVIDENCE_PATTERN,
  EXPLICIT_CHECK_TIMEOUT_FLOOR_MS,
  TESTED_CONTEXT_TOKENS_PATTERN,
  WORKBENCH_PROBE_TIMEOUT_FLOOR_MS,
  handleGatewayReadiness,
  initializeConfiguredEmbeddingReadiness,
  longContextTokens,
  probeProvider,
  probeInconclusive,
  runGatewayReadiness,
} from "./gateway-readiness.js";
import type { RouteContext } from "./routes.js";
import type { ServerDiagnosticRecord, ServerDiagnosticSink } from "./diagnostics-log.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { modelIdEvidence } from "./observability/model-id-evidence.js";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";

// A model id reaches a readiness line only as its digest (#3557 review), from the producer itself.
const CODING_CHAT_DIGEST = modelIdEvidence("coding-chat").modelIdDigest;
const TEST_CHAT_MODEL_DIGEST = modelIdEvidence("test-chat-model").modelIdDigest;
import {
  QUALIFICATION_SPEND_BUDGET_USD_ENV,
  QUALIFICATION_SPEND_LEDGER_PATH_ENV,
} from "./gateway-spend-budget.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));

function gatewayConfig(modelId = "test-chat-model"): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl: "https://llm-gateway.internal/v1",
        apiKey: "secret-token",
        timeoutMs: 30_000,
        // The stored configuration names its timeout, as every configuration Setup wrote does.
        timeoutConfigured: true,
        maxRetries: 0,
        retryBaseDelayMs: 0,
      },
      {
        modelId: "text-embedding-3-small",
        baseUrl: "https://llm-gateway.internal/v1",
        apiKey: "secret-token",
        timeoutMs: 30_000,
        // The stored configuration names its timeout, as every configuration Setup wrote does.
        timeoutConfigured: true,
        maxRetries: 0,
        retryBaseDelayMs: 0,
      },
    ],
    capabilities: [
      createDefaultChatCapability(modelId),
      embeddingCapability("text-embedding-3-small"),
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
  };
}

function embeddingCapability(modelId: string): NonNullable<GatewayConfig["capabilities"]>[number] {
  return {
    id: modelId,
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
    knownLimitations: ["Runtime-configured capability; validate before production use"],
  };
}

function cancelledRetrievalFetch(
  name: "embedding" | "reranker",
  caller: AbortController,
): typeof fetch {
  return vi
    .fn()
    .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
    .mockImplementation(() => {
      const deadline = new DOMException("Caller deadline", "TimeoutError");
      caller.abort(deadline);
      // The physical embedding probe belongs to all waiters. Only the cancelling wait ends.
      return name === "embedding"
        ? Promise.resolve(jsonResponse(embeddingPayload()))
        : Promise.reject(deadline);
    }) as typeof fetch;
}

function depsWith(
  config: GatewayConfig | undefined,
  fetchImpl: typeof fetch = vi.fn(),
  diagnostics?: ServerDiagnosticSink,
  env: Readonly<Record<string, string | undefined>> = {},
): UiHandlerDeps {
  return {
    config,
    configPresent: config !== undefined,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env,
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    gatewayReadinessFetch: fetchImpl,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  };
}

// Capturing operator-diagnostic sink (never the default stderr sink) for the observability pins.
function capturingDiagnostics(): {
  readonly sink: ServerDiagnosticSink;
  readonly records: ServerDiagnosticRecord[];
} {
  const records: ServerDiagnosticRecord[] = [];
  return {
    records,
    sink: {
      record: (entry: ServerDiagnosticRecord): void => {
        records.push(entry);
      },
    },
  };
}

function ctx(body: unknown): RouteContext {
  return rawCtx(JSON.stringify(body));
}

function rawCtx(body: string): RouteContext {
  return {
    correlationId: undefined,
    req: Readable.from([Buffer.from(body, "utf8")]) as IncomingMessage,
    res: {} as RouteContext["res"],
    params: {},
    url: new URL("http://127.0.0.1/api/gateway/readiness"),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function chatPayload(content: string): unknown {
  return { choices: [{ message: { role: "assistant", content } }] };
}

function embeddingPayload(vector: readonly number[] = [3, 4]): unknown {
  return { data: [{ embedding: vector }], model: "text-embedding-3-small" };
}

function requestBodyAt(fetchImpl: typeof fetch, index: number): Record<string, unknown> {
  const call = vi.mocked(fetchImpl).mock.calls[index];
  const init = call?.[1];
  const body = init?.body;
  expect(typeof body).toBe("string");
  if (typeof body !== "string") return {};
  return JSON.parse(body) as Record<string, unknown>;
}

function fetchForDefaultSuccess(): typeof fetch {
  return vi
    .fn()
    .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
    .mockResolvedValueOnce(sseResponse("stream-ok"))
    .mockResolvedValueOnce(
      jsonResponse({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "report_readiness", arguments: '{"status":"ok"}' },
                },
              ],
            },
          },
        ],
      }),
    )
    .mockResolvedValueOnce(jsonResponse(chatPayload('{"status":"json-ok"}')))
    .mockResolvedValueOnce(jsonResponse(embeddingPayload()))
    .mockImplementation(() => Promise.resolve(jsonResponse(embeddingPayload()))) as typeof fetch;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("gateway readiness route", () => {
  it("automatically targets the structurally eligible Coding Workbench model and logs the run", async () => {
    const generalChat = {
      ...createDefaultChatCapability("general-chat"),
      preferredUseCases: ["Chat"],
      workflowEligible: true,
    };
    const codingChat = {
      ...createDefaultChatCapability("coding-chat"),
      preferredUseCases: ["Coding"],
      workflowEligible: true,
    };
    const config: GatewayConfig = {
      ...gatewayConfig("general-chat"),
      providers: [
        ...gatewayConfig("general-chat").providers,
        {
          modelId: "coding-chat",
          baseUrl: "https://llm-gateway.internal/v1",
          apiKey: "secret-token",
          timeoutMs: 30_000,
          maxRetries: 0,
          retryBaseDelayMs: 0,
        },
      ],
      capabilities: [generalChat, codingChat, embeddingCapability("text-embedding-3-small")],
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "report_readiness", arguments: '{"status":"ok"}' },
                  },
                ],
              },
            },
          ],
        }),
      ) as typeof fetch;
    const events: ServerLogEvent[] = [];
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      activityLog: { write: (event): void => void events.push(event) },
    };

    const result = await handleGatewayReadiness(
      {
        ...ctx({
          options: { probes: ["tool_calling"], purpose: "coding-workbench-auto" },
        }),
        correlationId: "coding-readiness-0001",
      },
      deps,
    );

    expect(result).toMatchObject({ status: 200, body: { modelId: "coding-chat" } });
    // Exactly one start and one completion of the run; its provider attempts (PR #3625 review) are
    // recorded under the same correlation id, so the whole run joins on it.
    const runEvents = events.filter((event) => event.op.startsWith("gateway.readiness.automatic."));
    expect(runEvents).toHaveLength(2);
    expect(events.length).toBeGreaterThan(runEvents.length);
    expect(events.every((event) => event.correlationId === "coding-readiness-0001")).toBe(true);
    expect(runEvents[0]).toMatchObject({
      op: "gateway.readiness.automatic.started",
      correlationId: "coding-readiness-0001",
      // #3591: the bound the automatic probes ran under — the Workbench floor, not the 30 s configured.
      extra: {
        modelIdDigest: CODING_CHAT_DIGEST,
        probeCount: 2,
        chatProbeTimeoutMs: WORKBENCH_PROBE_TIMEOUT_FLOOR_MS,
      },
    });
    expect(runEvents[0]?.extra).not.toHaveProperty("longContextProbeTimeoutMs");
    expect(runEvents[1]).toMatchObject({
      op: "gateway.readiness.automatic.completed",
      correlationId: "coding-readiness-0001",
      extra: {
        modelIdDigest: CODING_CHAT_DIGEST,
        overallStatus: "ready",
        probeCount: 2,
        inconclusiveProbeCount: 0,
      },
    });
    const startedProof = expectActivityLogProof(
      "gateway.readiness.automatic.started.line",
      formatActivityLogProofLine(runEvents[0] ?? {}),
    );
    expect(startedProof).toMatchObject({
      correlationId: "coding-readiness-0001",
      modelIdDigest: CODING_CHAT_DIGEST,
      probeCount: 2,
    });
    const completedProof = expectActivityLogProof(
      "gateway.readiness.automatic.completed.line",
      formatActivityLogProofLine(runEvents[1] ?? {}),
    );
    expect(completedProof).toMatchObject({
      correlationId: "coding-readiness-0001",
      modelIdDigest: CODING_CHAT_DIGEST,
      overallStatus: "ready",
      probeCount: 2,
    });
    deps.store.close();
  });

  // #3557: only the automatic run used to leave a line. A settings check now does too, under the
  // request's correlation id, with its outcome, so a later refusal can name what the check found.
  // The completed line also counts probes that ended without a verdict (a 503 is transient, #3591
  // review), so the short re-probe cooldown a Workbench run applies is reconstructable.
  it.each([
    ["passes", chatPayload("OK"), 200, "ready", 0],
    ["fails", { error: { message: "upstream unavailable" } }, 503, "failed", 1],
  ] as const)(
    "logs a settings check that %s under the request's correlation id",
    async (_label, payload, status, overallStatus, inconclusiveProbeCount) => {
      const events: ServerLogEvent[] = [];
      const deps: UiHandlerDeps = {
        ...depsWith(
          gatewayConfig(),
          vi.fn(() => Promise.resolve(jsonResponse(payload, status))),
        ),
        activityLog: { write: (event): void => void events.push(event) },
      };

      await runGatewayReadiness(
        { modelId: "test-chat-model", options: { probes: [] } },
        deps,
        "corr-settings-readiness-0001",
        "settings",
      );

      const readiness = events.filter((event) => event.op.startsWith("gateway.readiness."));
      expect(readiness.map((event) => [event.op, event.correlationId])).toEqual([
        ["gateway.readiness.started", "corr-settings-readiness-0001"],
        ["gateway.readiness.completed", "corr-settings-readiness-0001"],
      ]);
      expect(
        expectActivityLogProof(
          "gateway.readiness.started.line",
          formatActivityLogProofLine(readiness[0] ?? {}),
        ),
      ).toMatchObject({
        modelIdDigest: TEST_CHAT_MODEL_DIGEST,
        trigger: "settings",
        probeCount: 1,
        // A settings check runs its chat probe on the configured timeout; no floor applies.
        chatProbeTimeoutMs: 30_000,
      });
      expect(
        expectActivityLogProof(
          "gateway.readiness.completed.line",
          formatActivityLogProofLine(readiness[1] ?? {}),
        ),
      ).toMatchObject({
        modelIdDigest: TEST_CHAT_MODEL_DIGEST,
        trigger: "settings",
        overallStatus,
        probeCount: 1,
        inconclusiveProbeCount,
      });
      expect(JSON.stringify(readiness)).not.toContain("upstream unavailable");
      deps.store.close();
    },
  );

  // The settings dialog reaches readiness through this route, so the route names the settings
  // trigger; the on-demand probe records its lifecycle with the automatic lines instead (#3559).
  it("logs a check the settings dialog runs through the route as a settings check", async () => {
    const events: ServerLogEvent[] = [];
    const deps: UiHandlerDeps = {
      ...depsWith(
        gatewayConfig(),
        vi.fn(() => Promise.resolve(jsonResponse(chatPayload("OK"), 200))),
      ),
      activityLog: { write: (event): void => void events.push(event) },
    };

    await handleGatewayReadiness(
      {
        ...ctx({ modelId: "test-chat-model", options: { probes: [] } }),
        correlationId: "corr-settings-route-0001",
      },
      deps,
    );

    const readiness = events.filter((event) => event.op.startsWith("gateway.readiness."));
    expect(readiness.map((event) => [event.op, event.correlationId, event.extra?.trigger])).toEqual(
      [
        ["gateway.readiness.started", "corr-settings-route-0001", "settings"],
        ["gateway.readiness.completed", "corr-settings-route-0001", "settings"],
      ],
    );
  });

  // U-12 (#4491): the same explicit activation can be started from the Workbench; the log says where
  // from through one closed value, and a value outside the closed set is dropped, not logged.
  it.each([
    [undefined, "settings"],
    ["coding-workbench", "coding-workbench"],
    ["chat", "chat"],
    ["somewhere-else", "settings"],
  ] as const)(
    "records the surface %s of an activation as %s on both lines of the check",
    async (requested, recorded) => {
      const events: ServerLogEvent[] = [];
      const deps: UiHandlerDeps = {
        ...depsWith(
          gatewayConfig(),
          vi.fn(() => Promise.resolve(jsonResponse(chatPayload("OK"), 200))),
        ),
        activityLog: { write: (event): void => void events.push(event) },
      };

      await handleGatewayReadiness(
        {
          ...ctx({
            modelId: "test-chat-model",
            options: { probes: [], ...(requested === undefined ? {} : { surface: requested }) },
          }),
          correlationId: "corr-surface-route-0001",
        },
        deps,
      );

      const readiness = events.filter((event) => event.op.startsWith("gateway.readiness."));
      expect(readiness.map((event) => [event.op, event.extra?.surface])).toEqual([
        ["gateway.readiness.started", recorded],
        ["gateway.readiness.completed", recorded],
      ]);
      expect(
        expectActivityLogProof(
          "gateway.readiness.started.line",
          formatActivityLogProofLine(readiness[0] ?? {}),
        ),
      ).toMatchObject({ trigger: "settings", surface: recorded });
      deps.store.close();
    },
  );

  // The full id serves provider selection and the response; the log carries only the digest of the
  // whole id, never a truncated prefix that two long ids could share (#3557 review).
  it("logs a long configured model id only as a whole-id digest", async () => {
    const modelId = `coding-${"x".repeat(250)}`;
    const config: GatewayConfig = {
      ...gatewayConfig(modelId),
      capabilities: [
        {
          ...createDefaultChatCapability(modelId),
          preferredUseCases: ["Coding"],
          workflowEligible: true,
        },
        embeddingCapability("text-embedding-3-small"),
      ],
    };
    const events: ServerLogEvent[] = [];
    const deps: UiHandlerDeps = {
      ...depsWith(
        config,
        vi.fn().mockResolvedValue(jsonResponse(chatPayload("OK"))) as typeof fetch,
      ),
      activityLog: { write: (event): void => void events.push(event) },
    };

    const result = await runGatewayReadiness(
      { options: { probes: [], purpose: "coding-workbench-auto" } },
      deps,
      "coding-readiness-long-model",
    );

    expect("status" in result).toBe(false);
    if ("status" in result) return;
    expect(result.modelId).toBe(modelId);
    const runEvents = events.filter((event) => event.op.startsWith("gateway.readiness.automatic."));
    expect(runEvents).toHaveLength(2);
    expect(runEvents.map((event) => event.extra?.modelId)).toEqual([undefined, undefined]);
    const digests = runEvents.map((event) => event.extra?.modelIdDigest);
    expect(digests[0]).toMatch(/^[a-f0-9]{16}$/u);
    expect(digests[1]).toBe(digests[0]);
    expect(JSON.stringify(events)).not.toContain("xxxxxxxxxx");
    deps.store.close();
  });

  // Every chat model is a Workbench candidate since 1.1.1, so the non-candidate is a non-chat model.
  it("rejects an automatic probe for a non-chat model without dispatching or logging", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const events: ServerLogEvent[] = [];
    const deps: UiHandlerDeps = {
      ...depsWith(gatewayConfig("general-chat"), fetchImpl),
      activityLog: { write: (event): void => void events.push(event) },
    };

    const result = await handleGatewayReadiness(
      {
        ...ctx({
          modelId: "text-embedding-3-small",
          options: { probes: ["tool_calling"], purpose: "coding-workbench-auto" },
        }),
        correlationId: "coding-readiness-0002",
      },
      deps,
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "NO_MODEL" } } });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    deps.store.close();
  });

  it("reserves the shared spend ceiling before chat probe dispatch", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-readiness-budget-"));
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const base = gatewayConfig();
    const config: GatewayConfig = {
      ...base,
      capabilities: base.capabilities?.map((capability) => ({
        ...capability,
        ...(capability.kind === "chat" ? { maxOutputTokens: 20 } : {}),
        pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
      })),
    };
    const deps = depsWith(config, fetchImpl, undefined, {
      [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "0",
      [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(stateDir, "spend.json"),
    });
    try {
      const report = await runGatewayReadiness({ options: { probes: ["chat"] } }, deps);
      if ("status" in report) throw new Error("expected readiness report");
      expect(report.probes.map(({ name, status }) => [name, status])).toEqual([["chat", "failed"]]);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      deps.store.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("reserves the shared spend ceiling before embedding probe dispatch", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-embedding-probe-budget-"));
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      ),
    ) as typeof fetch;
    const base = gatewayConfig();
    const config: GatewayConfig = {
      ...base,
      capabilities: base.capabilities?.map((capability) => ({
        ...capability,
        ...(capability.kind === "chat" ? { maxOutputTokens: 20 } : {}),
        pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
      })),
    };
    const deps = depsWith(config, fetchImpl, undefined, {
      [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "0.008",
      [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(stateDir, "spend.json"),
    });
    try {
      const report = await runGatewayReadiness(
        { options: { probes: ["chat", "embedding"] } },
        deps,
      );
      if ("status" in report) throw new Error("expected readiness report");
      expect(report.probes.map(({ name, status }) => [name, status])).toEqual([
        ["chat", "passed"],
        ["embedding", "failed"],
      ]);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(requestBodyAt(fetchImpl, 0).max_tokens).toBe(20);
    } finally {
      deps.store.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("records a failed tool probe when the preceding chat consumes the remaining ceiling", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-tool-runner-budget-"));
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK"))) as typeof fetch;
    const base = gatewayConfig();
    const config: GatewayConfig = {
      ...base,
      capabilities: base.capabilities?.map((capability) =>
        capability.kind === "chat"
          ? {
              ...capability,
              contextWindow: 100,
              maxOutputTokens: 20,
              pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
            }
          : capability,
      ),
    };
    const recordVerification = vi.fn();
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl, undefined, {
        [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "0.00012",
        [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(stateDir, "spend.json"),
      }),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 3,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification,
        verifiedCapability: () => undefined,
        recordVerifiedCapability: () => undefined,
        clearVerifiedCapability: () => false,
      },
    };
    try {
      const report = await runGatewayReadiness(
        { options: { probes: ["chat", "tool_calling"] } },
        deps,
      );
      if ("status" in report) throw new Error("expected readiness report");
      expect(report.probes.map(({ name, status }) => [name, status])).toEqual([
        ["chat", "passed"],
        ["tool_calling", "failed"],
      ]);
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(recordVerification).toHaveBeenCalledWith("partial", 3);
    } finally {
      deps.store.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("does not dispatch a reranker probe after chat consumes the remaining ceiling", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-reranker-runner-budget-"));
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK"))) as typeof fetch;
    const base = gatewayConfig();
    const pricedCapability = {
      ...createDefaultChatCapability("test-chat-model"),
      contextWindow: 100,
      maxOutputTokens: 20,
      pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
    };
    const config: GatewayConfig = {
      ...base,
      capabilities: [
        pricedCapability,
        embeddingCapability("text-embedding-3-small"),
        { ...pricedCapability, id: "qwen3-reranker" },
      ],
      reranker: {
        modelId: "qwen3-reranker",
        baseUrl: "https://reranker.internal/v1",
        apiKey: "reranker-secret",
        timeoutMs: 10_000,
      },
    };
    const deps = depsWith(config, fetchImpl, undefined, {
      [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "0.00012",
      [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(stateDir, "spend.json"),
    });
    try {
      const report = await runGatewayReadiness({ options: { probes: ["chat", "reranker"] } }, deps);
      if ("status" in report) throw new Error("expected readiness report");
      expect(report.probes.map(({ name, status }) => [name, status])).toEqual([
        ["chat", "passed"],
        ["reranker", "failed"],
      ]);
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      deps.store.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps credentialed chat completion transport inside the model gateway package", () => {
    const source = readFileSync(join(CURRENT_DIR, "gateway-readiness.ts"), "utf8");

    expect(source).not.toContain("gatewayFetch(");
    expect(source).not.toContain("/chat/completions");
    expect(source).not.toContain("apiKeyHeaderValue");
    expect(source).toContain("requestGatewayReadinessChatCompletion");
  });

  it("returns a clean NO_MODEL problem when no runtime gateway config exists", async () => {
    const deps = depsWith(undefined);
    const result = await handleGatewayReadiness(ctx({}), deps);

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      error: { code: "NO_MODEL", message: "Configure a gateway before running readiness checks." },
    });
    deps.store.close();
  });

  it("rejects oversized readiness request bodies before probing the provider", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const result = await handleGatewayReadiness(ctx({ modelId: "x".repeat(70_000) }), deps);

    expect(result.status).toBe(413);
    expect(result.body).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Readiness request body exceeds the size limit.",
      },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    deps.store.close();
  });

  it("rejects invalid readiness request bodies before probing the provider", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);

    await expect(handleGatewayReadiness(rawCtx("{"), deps)).resolves.toEqual({
      status: 400,
      body: {
        error: { code: "BAD_REQUEST", message: "The readiness request body must be valid JSON." },
      },
    });
    await expect(handleGatewayReadiness(rawCtx("[]"), deps)).resolves.toEqual({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "The readiness request body must be a JSON object.",
        },
      },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    deps.store.close();
  });

  it("rejects missing or non-conversation model selections without mutating config", async () => {
    const config = gatewayConfig("chat-model");
    const deps = depsWith(config, vi.fn());

    await expect(runGatewayReadiness({ modelId: "missing-model" }, deps)).resolves.toEqual({
      status: 400,
      body: {
        error: {
          code: "NO_MODEL",
          message: "Select a configured chat model before running readiness checks.",
        },
      },
    });

    const embeddingConfig: GatewayConfig = {
      ...gatewayConfig("text-embedding-3-large"),
      capabilities: [embeddingCapability("text-embedding-3-large")],
    };
    const embeddingDeps = depsWith(embeddingConfig, vi.fn());
    await expect(
      runGatewayReadiness({ modelId: "text-embedding-3-large" }, embeddingDeps),
    ).resolves.toEqual({
      status: 400,
      body: {
        error: {
          code: "NO_MODEL",
          message: "Select a conversation-capable model before running readiness checks.",
        },
      },
    });

    deps.store.close();
    embeddingDeps.store.close();
  });

  it("runs the default non-blocking probes without exposing gateway secrets", async () => {
    const fetchImpl = fetchForDefaultSuccess();
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const report = await runGatewayReadiness({ modelId: "test-chat-model" }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("ready");
    expect(report.verifiedCapabilities).toMatchObject({
      streaming: true,
      toolCalling: true,
      structuredOutput: true,
      embedding: true,
      embeddingDimensions: 2,
      embeddingNorm: 1,
    });
    expect(report.probes.map((probe) => [probe.name, probe.status])).toEqual([
      ["chat", "passed"],
      ["streaming", "passed"],
      ["tool_calling", "passed"],
      ["json_schema", "passed"],
      ["embedding", "passed"],
    ]);
    expect(requestBodyAt(fetchImpl, 3)).toMatchObject({
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "keiko_readiness_probe",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: { status: { type: "string", enum: ["json-ok"] } },
            required: ["status"],
          },
        },
      },
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("llm-gateway.internal");
    for (let index = 0; index < 5; index += 1) {
      const body = requestBodyAt(fetchImpl, index);
      expect(body).not.toHaveProperty("temperature");
      expect(body).not.toHaveProperty("max_tokens");
    }
    deps.store.close();
  });

  it("probes the embedding model every binder would bind, not the first one listed", async () => {
    // Pod creation, re-embedding, repository search and memory all bind the CHEAPEST embedding
    // model (the configured order breaks ties). The readiness probe used to take the first one
    // listed, so a gateway with two engines was "verified" on a model nothing would ever use.
    const base = gatewayConfig();
    const config: GatewayConfig = {
      ...base,
      providers: [
        ...base.providers,
        { ...base.providers[1], modelId: "text-embedding-3-large" } as (typeof base.providers)[0],
      ],
      capabilities: [
        ...(base.capabilities ?? []).filter((capability) => capability.kind !== "embedding"),
        { ...embeddingCapability("text-embedding-3-small"), costClass: "medium" },
        embeddingCapability("text-embedding-3-large"),
      ],
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse(embeddingPayload()))
      .mockImplementation(() => Promise.resolve(jsonResponse(embeddingPayload()))) as typeof fetch;
    const deps = depsWith(config, fetchImpl);

    const report = await runGatewayReadiness({ options: { probes: ["embedding"] } }, deps);

    expect("status" in report).toBe(false);
    expect(requestBodyAt(fetchImpl, 1)).toMatchObject({ model: "text-embedding-3-large" });
    if ("status" in report) throw new TypeError("Expected a readiness report.");
    expect(report.modelId).toBe("test-chat-model");
    expect(report.verifiedCapabilities).toMatchObject({
      embedding: true,
      embeddingModelId: "text-embedding-3-large",
      embeddingDimensions: 2,
    });
    const embeddingProbe = report.probes.find((probe) => probe.name === "embedding");
    expect(embeddingProbe?.modelId).toBe("text-embedding-3-large");
    expect(embeddingProbe?.evidence).toContain("Configured retrieval embedding endpoint");
    deps.store.close();
  });

  it("records independent embedding identity and normalized dimensions without raw model ids", async () => {
    const events: ServerLogEvent[] = [];
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse(embeddingPayload()))
      .mockImplementation(() => Promise.resolve(jsonResponse(embeddingPayload()))) as typeof fetch;
    const deps: UiHandlerDeps = {
      ...depsWith(gatewayConfig(), fetchImpl),
      activityLog: { write: (event): void => void events.push(event) },
    };
    try {
      await runGatewayReadiness(
        { options: { probes: ["embedding"] } },
        deps,
        "embedding-proof",
        "settings",
      );
      const completed = events.find((event) => event.op === "gateway.readiness.completed");
      expect(completed?.extra).toMatchObject({
        embeddingModelIdDigest: modelIdEvidence("text-embedding-3-small").modelIdDigest,
        embeddingDimensions: 2,
      });
      expect(JSON.stringify(completed)).not.toContain("text-embedding-3-small");
      expect(JSON.stringify(completed)).not.toContain("secret-token");
    } finally {
      deps.store.close();
    }
  });

  it.each(["embedding", "reranker"] as const)(
    "keeps a cancelled %s retrieval probe inconclusive",
    async (name) => {
      const caller = new AbortController();
      const captured = capturingDiagnostics();
      const events: ServerLogEvent[] = [];
      const config: GatewayConfig = {
        ...gatewayConfig(),
        reranker: {
          modelId: "test-reranker",
          baseUrl: "https://reranker.example.invalid/v1",
          apiKey: "test-placeholder",
          timeoutMs: 10_000,
        },
      };
      const base = depsWith(config, cancelledRetrievalFetch(name, caller), captured.sink);
      const deps: UiHandlerDeps = {
        ...base,
        gatewayReadinessSignal: caller.signal,
        activityLog: { write: (event): void => void events.push(event) },
      };
      try {
        const report = await runGatewayReadiness(
          { options: { probes: [name] } },
          deps,
          "retrieval-probe-001",
          "settings",
        );
        if ("status" in report) throw new Error("expected readiness report");
        const probe = report.probes.find((item) => item.name === name);
        expect(probe?.status).toBe("failed");
        expect(report.probes.filter(probeInconclusive)).toEqual([probe]);
        expect(captured.records).toMatchObject([
          {
            correlationId: "retrieval-probe-001",
            diagnosticOutcome: "request-cancelled",
            errorClass: "AbortError",
          },
        ]);
        expect(
          events.find((entry) => entry.op === "gateway.readiness.completed")?.extra,
        ).toMatchObject({ inconclusiveProbeCount: 1 });
        expect(JSON.stringify(captured.records)).not.toContain("Caller deadline");
      } finally {
        if (name === "embedding") await initializeConfiguredEmbeddingReadiness(base);
        deps.store.close();
      }
    },
  );

  it("checks the optional reranker when requested", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      // Index 1 is the probe's matching document: it sits second, so only a real ranking gets it
      // to the top.
      .mockResolvedValueOnce(
        jsonResponse({
          results: [
            { index: 1, relevance_score: 0.99 },
            { index: 0, relevance_score: 0.09 },
          ],
        }),
      ) as typeof fetch;
    const config: GatewayConfig = {
      ...gatewayConfig(),
      reranker: {
        modelId: "qwen3-reranker",
        baseUrl: "https://reranker.internal/v1",
        apiKey: "reranker-secret",
        timeoutMs: 10_000,
      },
    };
    const deps = depsWith(config, fetchImpl);
    const report = await runGatewayReadiness({ options: { probes: ["reranker"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("ready");
    expect(report.verifiedCapabilities.reranker).toBe(true);
    expect(report.probes).toEqual([
      expect.objectContaining({ name: "chat", status: "passed" }),
      expect.objectContaining({ name: "reranker", status: "passed" }),
    ]);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("reranker-secret");
    expect(serialized).not.toContain("reranker.internal");
    deps.store.close();
  });

  it.each([
    {
      title: "returns the first document only",
      results: [{ index: 0, relevance_score: 0.8 }],
      expectedStatus: "unsupported",
    },
    {
      title: "returns every document in input order with no scores",
      results: [{ index: 0 }, { index: 1 }],
      expectedStatus: "failed",
    },
    {
      title: "only returns the matching document",
      results: [{ index: 1, relevance_score: 0.8 }],
      expectedStatus: "unsupported",
    },
    {
      title: "has tied scores in the expected order",
      results: [
        { index: 1, relevance_score: 0.7 },
        { index: 0, relevance_score: 0.7 },
      ],
      expectedStatus: "unsupported",
    },
    {
      title: "has only near-zero scores in the expected order",
      results: [
        { index: 1, relevance_score: 4e-9 },
        { index: 0, relevance_score: -2e-9 },
      ],
      expectedStatus: "unsupported",
    },
    {
      title: "puts the match first but scores it below the unrelated document",
      results: [
        { index: 1, relevance_score: -3 },
        { index: 0, relevance_score: -2 },
      ],
      expectedStatus: "unsupported",
    },
  ])("does not pass a reranker that $title", async ({ results, expectedStatus }) => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse({ results })) as typeof fetch;
    const config: GatewayConfig = {
      ...gatewayConfig(),
      reranker: {
        modelId: "qwen3-reranker",
        baseUrl: "https://reranker.internal/v1",
        apiKey: "reranker-secret",
        timeoutMs: 10_000,
      },
    };
    const deps = depsWith(config, fetchImpl);
    const report = await runGatewayReadiness({ options: { probes: ["reranker"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.probes).toEqual([
      expect.objectContaining({ name: "chat", status: "passed" }),
      expect.objectContaining({ name: "reranker", status: expectedStatus }),
    ]);
    expect(report.verifiedCapabilities.reranker).not.toBe(true);
    deps.store.close();
  });

  it("probes the reranker of the config generation the run started with", async () => {
    // The gateway-setup save route can replace the runtime config while a readiness run is in
    // flight, and feature probes execute concurrently after the awaited chat probe. Every probe in
    // one report must describe the generation `chooseProvider` selected, so a save that lands
    // mid-run must not redirect the reranker probe at a different endpoint.
    const rerankerFor = (host: string): NonNullable<GatewayConfig["reranker"]> => ({
      modelId: "qwen3-reranker",
      baseUrl: `https://${host}/v1`,
      apiKey: "reranker-secret",
      timeoutMs: 10_000,
    });
    const pinned: GatewayConfig = { ...gatewayConfig(), reranker: rerankerFor("pinned.internal") };
    const saved: GatewayConfig = { ...gatewayConfig(), reranker: rerankerFor("saved.internal") };

    let current: GatewayConfig = pinned;
    const rerankUrls: string[] = [];
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("rerank")) {
        rerankUrls.push(url);
        return Promise.resolve(
          jsonResponse({
            results: [
              { index: 1, relevance_score: 0.99 },
              { index: 0, relevance_score: 0.09 },
            ],
          }),
        );
      }
      // Simulate a concurrent gateway-setup save landing while the chat probe is awaited.
      current = saved;
      return Promise.resolve(jsonResponse(chatPayload("OK")));
    }) as unknown as typeof fetch;

    const deps: UiHandlerDeps = {
      ...depsWith(pinned, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => current,
        present: () => true,
        set: (next) => {
          current = next ?? pinned;
        },
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability: () => undefined,
        clearVerifiedCapability: () => false,
      },
    };

    const report = await runGatewayReadiness({ options: { probes: ["reranker"] } }, deps);

    expect("status" in report).toBe(false);
    expect(rerankUrls).toHaveLength(1);
    expect(rerankUrls[0]).toContain("pinned.internal");
    expect(rerankUrls[0]).not.toContain("saved.internal");
    deps.store.close();
  });

  it("skips requested feature probes when basic chat is not verified", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse({ choices: [] })) as typeof fetch;
    const config = gatewayConfig();
    const clearVerifiedCapability = vi.fn(() => true);
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability: () => undefined,
        clearVerifiedCapability,
      },
    };
    const report = await runGatewayReadiness(
      { options: { probes: ["streaming", "json_schema", "tool_calling"] } },
      deps,
    );

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("failed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(report.probes).toEqual([
      expect.objectContaining({ name: "chat", status: "failed" }),
      expect.objectContaining({ name: "streaming", status: "skipped" }),
      expect.objectContaining({ name: "json_schema", status: "skipped" }),
      expect.objectContaining({ name: "tool_calling", status: "skipped" }),
    ]);
    // The failure that invalidated the observation also removes the durable activation record.
    expect(clearVerifiedCapability).toHaveBeenCalledWith("test-chat-model", 0, {
      cause: "invalidated",
      correlationId: expect.any(String) as string,
    });
    deps.store.close();
  });

  it("does not preserve a previous tool observation when the forced tool probe executes and fails", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockRejectedValueOnce(new Error("tool probe transport failure")) as typeof fetch;
    const config = gatewayConfig();
    const clearVerifiedCapability = vi.fn(() => true);
    const recordVerifiedCapability = vi.fn();
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => ({
          modelId: "test-chat-model",
          generation: 0,
          checkedAt: "2026-08-28T10:00:00.000Z",
          fields: { toolCalling: true },
        }),
        recordVerifiedCapability,
        clearVerifiedCapability,
      },
    };

    const report = await runGatewayReadiness({ options: { probes: ["tool_calling"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.probes).toContainEqual(
      expect.objectContaining({ name: "tool_calling", status: "failed" }),
    );
    expect(clearVerifiedCapability).not.toHaveBeenCalled();
    expect(recordVerifiedCapability).toHaveBeenCalledWith(
      "test-chat-model",
      { conversationReady: true },
      expect.any(String),
      0,
      undefined,
      undefined,
      { correlationId: expect.any(String) as string },
    );
    deps.store.close();
  });

  it("classifies streaming and JSON schema provider rejections without blocking chat", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse({ error: { message: "stream unsupported" } }, 501))
      .mockResolvedValueOnce(
        jsonResponse({ error: { message: "schema failed" } }, 500),
      ) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const report = await runGatewayReadiness(
      { options: { probes: ["streaming", "json_schema"] } },
      deps,
    );

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("partial");
    expect(report.probes).toEqual([
      expect.objectContaining({ name: "chat", status: "passed" }),
      expect.objectContaining({ name: "streaming", status: "unsupported" }),
      expect.objectContaining({ name: "json_schema", status: "failed" }),
    ]);
    deps.store.close();
  });

  it("reports provider timeouts as failed probes with an actionable warning", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("timeout", "TimeoutError")) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const report = await runGatewayReadiness({ options: { probes: ["streaming"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("failed");
    expect(report.probes[0]).toMatchObject({
      name: "chat",
      status: "failed",
      warning: "The probe timed out before the provider answered.",
    });
    expect(report.probes[1]).toMatchObject({ name: "streaming", status: "skipped" });
    deps.store.close();
  });

  // 0.3.0 audit: a readiness run is the product's ONLY live evidence about the gateway, and every
  // probe's `catch` collapsed the cause into the same two operator-facing sentences with nothing
  // recorded anywhere. An auth rejection, a DNS failure and a missing model were indistinguishable.
  it("records the discarded probe cause on the diagnostic sink, keyed by the run's correlation id", async () => {
    const captured = capturingDiagnostics();
    const fetchImpl = vi.fn().mockRejectedValue(
      Object.assign(
        new TypeError("fetch failed for https://llm-gateway.internal/v1 key=secret-token"),
        {
          code: "ENOTFOUND",
        },
      ),
    ) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl, captured.sink);

    const report = await runGatewayReadiness(
      { options: { probes: [] } },
      deps,
      "readiness-corr-001",
    );

    expect("status" in report).toBe(false);
    expect(captured.records).toHaveLength(1);
    const record = captured.records[0];
    expect(record?.correlationId).toBe("readiness-corr-001");
    expect(record?.operation).toBe("gateway.readiness");
    // `source` names WHICH probe failed — the fact the collapsed evidence string cannot carry.
    expect(record?.source).toBe("gateway-readiness.chat");
    expect(record?.errorClass).toBe("TypeError");
    expect(record?.code).toBe("ENOTFOUND");
    // Body-free: neither the endpoint nor the apiKey in the transport message reaches the record.
    expect(JSON.stringify(record)).not.toContain("llm-gateway.internal");
    expect(JSON.stringify(record)).not.toContain("secret-token");
    deps.store.close();
  });

  it("names every failing deep probe separately in its own diagnostic record", async () => {
    const captured = capturingDiagnostics();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockRejectedValue(new Error("upstream gone")) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl, captured.sink);

    await runGatewayReadiness(
      { options: { probes: ["streaming", "json_schema"] } },
      deps,
      "readiness-corr-002",
    );

    expect(captured.records.map((entry) => entry.source).sort()).toEqual([
      "gateway-readiness.json_schema",
      "gateway-readiness.streaming",
    ]);
    expect(captured.records.every((entry) => entry.correlationId === "readiness-corr-002")).toBe(
      true,
    );
    deps.store.close();
  });

  it("mints a correlation id when the readiness run has no request context", async () => {
    const captured = capturingDiagnostics();
    const fetchImpl = vi.fn().mockRejectedValue(new Error("upstream gone")) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl, captured.sink);

    await runGatewayReadiness({ options: { probes: [] } }, deps);

    expect(captured.records).toHaveLength(1);
    expect(captured.records[0]?.correlationId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    deps.store.close();
  });

  it("threads the request correlation id from the route into the probe diagnostics", async () => {
    const captured = capturingDiagnostics();
    const fetchImpl = vi.fn().mockRejectedValue(new Error("upstream gone")) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl, captured.sink);

    await handleGatewayReadiness(
      { ...ctx({ options: { probes: [] } }), correlationId: "route-corr-0001" },
      deps,
    );

    expect(captured.records[0]?.correlationId).toBe("route-corr-0001");
    deps.store.close();
  });

  it("marks a single unsupported feature as partial without mutating the model config", async () => {
    const config = gatewayConfig("qwen3-coder-test");
    let observedToolCalling: boolean | undefined;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(sseResponse("stream-ok"))
      .mockResolvedValueOnce(jsonResponse({ error: { message: "tools unavailable" } }, 400))
      .mockResolvedValueOnce(jsonResponse(chatPayload('{"status":"json-ok"}')))
      .mockResolvedValueOnce(jsonResponse(embeddingPayload()))
      // The streaming tool probe retries a strict rejection without stream_options once.
      .mockResolvedValueOnce(
        jsonResponse({ error: { message: "tools unavailable" } }, 400),
      ) as typeof fetch;
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability: (_modelId, fields) => {
          observedToolCalling = fields.toolCalling;
        },
        clearVerifiedCapability: () => false,
      },
    };
    const report = await runGatewayReadiness({ modelId: "qwen3-coder-test" }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("partial");
    const toolProbe = report.probes.find((probe) => probe.name === "tool_calling");
    expect(toolProbe?.status).toBe("unsupported");
    expect(config.capabilities?.[0]?.toolCalling).toBe(false);
    expect(observedToolCalling).toBe(false);
    deps.store.close();
  });

  // #4351 (owner decision 2): a provider that refuses the forced call (a thinking mode answers 400 to
  // tool_choice) never gets the model marked unable to call tools, and the report says so plainly.
  it("reports a refused forced call as not a verdict and leaves the durable capability alone", async () => {
    const config = gatewayConfig("reasoning-test");
    let observedToolCalling: boolean | undefined;
    const fetchImpl = vi.fn((_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        tool_choice?: unknown;
      };
      return Promise.resolve(
        body.tool_choice === undefined
          ? jsonResponse(chatPayload("I would answer in words."))
          : jsonResponse({ error: { message: "tool_choice not allowed" } }, 400),
      );
    }) as unknown as typeof fetch;
    const logged: { readonly op: string; readonly extra?: Record<string, unknown> }[] = [];
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      activityLog: {
        write: (event): void => {
          logged.push(event as unknown as (typeof logged)[number]);
        },
      },
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability: (_modelId, fields) => {
          observedToolCalling = fields.toolCalling;
        },
        clearVerifiedCapability: () => false,
      },
    };
    const report = await runGatewayReadiness(
      { modelId: "reasoning-test", options: { probes: ["tool_calling"] } },
      deps,
      "corr-forced-refused",
      "settings",
    );
    // The closed outcome is on the existing completion line, body-free.
    expect(logged.find((event) => event.op === "gateway.readiness.completed")?.extra).toMatchObject(
      { toolCallingOutcome: "forced-refused" },
    );
    expect("status" in report).toBe(false);
    if ("status" in report) return;
    const probe = report.probes.find((entry) => entry.name === "tool_calling");
    expect(probe).toMatchObject({ status: "failed", toolCallingOutcome: "forced-refused" });
    expect(probe?.evidence).toContain("not a verdict");
    expect(observedToolCalling).toBeUndefined();
    deps.store.close();
  });

  function holderDeps(config: GatewayConfig, fetchImpl: typeof fetch): UiHandlerDeps {
    return {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability: () => undefined,
        clearVerifiedCapability: () => false,
      },
    };
  }

  // A model that calls a tool only when the call is forced is admitted, with a closed note.
  it("admits a model that called a tool only when forced, with its closed outcome", async () => {
    const fetchImpl = vi.fn((_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        tool_choice?: unknown;
        tools?: unknown;
      };
      if (body.tools === undefined) return Promise.resolve(jsonResponse(chatPayload("OK")));
      return Promise.resolve(
        body.tool_choice === undefined
          ? jsonResponse(chatPayload("I would answer in words."))
          : jsonResponse({
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "report_readiness", arguments: '{"status":"ok"}' },
                      },
                    ],
                  },
                },
              ],
            }),
      );
    }) as unknown as typeof fetch;
    const deps = holderDeps(gatewayConfig("forced-only-test"), fetchImpl);
    const report = await runGatewayReadiness(
      { modelId: "forced-only-test", options: { probes: ["tool_calling"] } },
      deps,
      "corr-forced-only",
      "settings",
    );
    expect("status" in report).toBe(false);
    if ("status" in report) return;
    const probe = report.probes.find((entry) => entry.name === "tool_calling");
    expect(probe).toMatchObject({
      status: "passed",
      toolCallingOutcome: "called-only-forced",
    });
    expect(report.verifiedCapabilities.toolCalling).toBe(true);
    // A model that called its tool on its own carries no note.
    const plain = vi.fn((_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        tools?: unknown;
      };
      return Promise.resolve(
        body.tools === undefined
          ? jsonResponse(chatPayload("OK"))
          : jsonResponse({
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "report_readiness", arguments: '{"status":"ok"}' },
                      },
                    ],
                  },
                },
              ],
            }),
      );
    }) as unknown as typeof fetch;
    const plainReport = await runGatewayReadiness(
      { modelId: "forced-only-test", options: { probes: ["tool_calling"] } },
      holderDeps(gatewayConfig("forced-only-test"), plain),
      "corr-plain",
      "settings",
    );
    if ("status" in plainReport) return;
    const plainProbe = plainReport.probes.find((entry) => entry.name === "tool_calling");
    expect(plainProbe).toMatchObject({ status: "passed", toolCallingOutcome: "called-unforced" });
    deps.store.close();
  });

  // A model whose forced call is refused is not marked unable to call tools (owner decision 2): the
  // conversation stays admitted, and tool turns stay UNVERIFIED (never "unsupported"), so the person
  // is told to verify again and is never told to choose another model. The state is read from the
  // configuration the real probe result populated, with a model that really cannot call tools as the
  // positive control: that one IS recorded as unsupported, so the assertion can tell the two apart.
  describe("what a tool-calling check leaves in the current configuration", () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    function realHolderDeps(modelId: string, fetchImpl: typeof fetch): UiHandlerDeps {
      const root = mkdtempSync(join(tmpdir(), "keiko-forced-refused-"));
      roots.push(root);
      const deps: UiHandlerDeps = {
        ...buildUiHandlerDeps({
          configPath: undefined,
          evidenceDir: join(root, "evidence"),
          uiDbPath: join(root, "ui.db"),
          env: {},
        }),
        gatewayReadinessFetch: fetchImpl,
      };
      const holder = deps.gatewayConfig;
      if (holder === undefined) throw new TypeError("expected a runtime gateway config");
      holder.set(gatewayConfig(modelId), true);
      return deps;
    }

    // A chat that answers, and a tool request answered per `forced`.
    function gatewayFetch(forced: "refuses" | "answers-in-words"): typeof fetch {
      return vi.fn((_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
          string,
          unknown
        >;
        if (!("tools" in body)) return Promise.resolve(jsonResponse(chatPayload("OK")));
        if (!("tool_choice" in body) || forced === "answers-in-words")
          return Promise.resolve(jsonResponse(chatPayload("I would answer in words.")));
        return Promise.resolve(
          jsonResponse({ error: { message: "tool_choice not allowed" } }, 400),
        );
      });
    }

    async function check(deps: UiHandlerDeps, modelId: string): Promise<void> {
      await runGatewayReadiness(
        { modelId, options: { probes: ["chat", "tool_calling"] } },
        deps,
        "corr-tool-check",
        "settings",
      );
    }

    it("keeps a forced-refused model's conversation admitted and its tool turns unverified", async () => {
      const deps = realHolderDeps("refused-model", gatewayFetch("refuses"));
      await check(deps, "refused-model");
      expect(captureConversationReadinessAdmission(deps, "refused-model")).toMatchObject({
        modelId: "refused-model",
      });
      expect(chatModelToolReadiness(deps, "refused-model")).toBe("unverified");
      deps.store.close();
    });

    it("records a model that never calls a tool as unsupported, which the forced-refused case is not", async () => {
      const deps = realHolderDeps("silent-model", gatewayFetch("answers-in-words"));
      await check(deps, "silent-model");
      // Positive control: a recorded verdict does change what the state reads.
      expect(chatModelToolReadiness(deps, "silent-model")).toBe("unsupported");
      deps.store.close();
    });
  });

  // An explicit Settings verification that answered is use; any other run is not.
  it("counts only a passed explicit Settings check as use of the model", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(jsonResponse(chatPayload("OK"))),
    ) as unknown as typeof fetch;
    let generation = 0;
    const config = gatewayConfig("used-test");
    const deps: UiHandlerDeps = {
      ...holderDeps(config, fetchImpl),
    };
    const holder = deps.gatewayConfig;
    if (holder === undefined) throw new TypeError("expected a holder");
    const live = { ...holder, generation: (): number => generation };
    const usable: UiHandlerDeps = { ...deps, gatewayConfig: live };
    await runGatewayReadiness(
      { modelId: "used-test", options: { probes: ["chat"] } },
      usable,
      "corr-a",
    );
    expect(modelUsedByPerson(usable, "used-test")).toBe(false);
    await runGatewayReadiness(
      { modelId: "used-test", options: { probes: ["chat"] } },
      usable,
      "corr-b",
      "settings",
    );
    expect(modelUsedByPerson(usable, "used-test")).toBe(true);
    // A replaced configuration generation drops the use.
    generation = 1;
    expect(modelUsedByPerson(usable, "used-test")).toBe(false);
    deps.store.close();
  });

  // #4351 (item D): a check a person started in Settings waits for a model that may still be loading.
  it("lifts only the conversational default of an explicit check, never a timeout an operator set", () => {
    const [base] = gatewayConfig().providers;
    if (base === undefined) throw new TypeError("expected a provider");
    // A provider whose configuration never named a timeout carries no marker.
    const defaulted = { ...base, timeoutMs: 120_000, timeoutConfigured: undefined };
    expect(probeProvider(defaulted, "chat", undefined).timeoutMs).toBe(
      EXPLICIT_CHECK_TIMEOUT_FLOOR_MS,
    );
    // A timeout the configuration names is kept exactly: shorter, longer, and — the case a value
    // comparison would get wrong — equal to the conversational default.
    for (const timeoutMs of [30_000, 120_000, 900_000]) {
      expect(
        probeProvider({ ...defaulted, timeoutMs, timeoutConfigured: true }, "chat", undefined)
          .timeoutMs,
      ).toBe(timeoutMs);
    }
  });

  // The floor itself, both ways, at a value far below it: an unconfigured timeout is lifted to the
  // interactive floor; one the configuration names is honoured exactly. The first is what let a
  // fixture's 100 ms deadline wait 300 s, the second is what keeps a deadline test a deadline test.
  it("lifts an unconfigured 100 ms to the floor and honours a configured 100 ms", () => {
    const [base] = gatewayConfig().providers;
    if (base === undefined) throw new TypeError("expected a provider");
    const unconfigured = { ...base, timeoutMs: 100, timeoutConfigured: undefined };
    const configured = { ...base, timeoutMs: 100, timeoutConfigured: true as const };
    expect(probeProvider(unconfigured, "chat", undefined).timeoutMs).toBe(
      EXPLICIT_CHECK_TIMEOUT_FLOOR_MS,
    );
    expect(probeProvider(configured, "chat", undefined).timeoutMs).toBe(100);
  });

  it("records the bound an explicit check really ran under on its start line", async () => {
    const logged: { readonly op: string; readonly extra?: Record<string, unknown> }[] = [];
    const fetchImpl = vi.fn().mockRejectedValue(new Error("upstream gone")) as typeof fetch;
    const configured = gatewayConfig();
    const defaulted: GatewayConfig = {
      ...configured,
      providers: configured.providers.map((provider) => ({
        ...provider,
        timeoutMs: 120_000,
        timeoutConfigured: undefined,
      })),
    };
    const deps: UiHandlerDeps = {
      ...depsWith(defaulted, fetchImpl),
      activityLog: {
        write: (event): void => {
          logged.push(event as unknown as (typeof logged)[number]);
        },
      },
    };
    await runGatewayReadiness({ options: { probes: ["chat"] } }, deps, "corr-explicit", "settings");
    expect(logged.find((event) => event.op === "gateway.readiness.started")?.extra).toMatchObject({
      chatProbeTimeoutMs: EXPLICIT_CHECK_TIMEOUT_FLOOR_MS,
    });
    deps.store.close();
  });

  it("ends an explicit check when the person leaves: closing the request cancels it", async () => {
    let seenSignal: AbortSignal | undefined;
    const fetchImpl = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        seenSignal = init?.signal ?? undefined;
        seenSignal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      })) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      closed: false,
    }) as unknown as RouteContext["res"];
    // A request whose body arrived completely, as a real one does once it has been read.
    const req = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ options: { probes: ["chat"] } }), "utf8")]),
      { complete: true },
    ) as unknown as IncomingMessage;
    const running = handleGatewayReadiness({ ...ctx({}), req, res }, deps).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => {
      expect(seenSignal).toBeDefined();
    });
    expect(seenSignal?.aborted).toBe(false);
    res.emit("close");
    // The check settles because the person left; it did not wait out its bound.
    await running;
    expect(seenSignal?.aborted).toBe(true);
    deps.store.close();
  });

  it("records only chat readiness from an inconclusive semantic probe", async () => {
    const config = gatewayConfig();
    const recordVerifiedCapability = vi.fn();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(sseResponse("different-answer")) as typeof fetch;
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability,
        clearVerifiedCapability: () => false,
      },
    };

    const report = await runGatewayReadiness({ options: { probes: ["chat", "streaming"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.probes.find((probe) => probe.name === "streaming")).toMatchObject({
      status: "unsupported",
    });
    expect(recordVerifiedCapability).toHaveBeenCalledWith(
      "test-chat-model",
      { conversationReady: true },
      expect.any(String),
      0,
      undefined,
      undefined,
      { correlationId: expect.any(String) as string },
    );
    deps.store.close();
  });

  it("detects reasoning output without persisting raw reasoning text", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                reasoning: "private chain that must not appear in the report",
                content: "FINAL: 2",
              },
            },
          ],
        }),
      ) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const report = await runGatewayReadiness(
      { modelId: "test-chat-model", options: { probes: ["reasoning"] } },
      deps,
    );

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("ready");
    expect(report.verifiedCapabilities.reasoningOutput).toBe(true);
    expect(JSON.stringify(report)).not.toContain("private chain");
    deps.store.close();
  });

  it("marks malformed structured-output payloads as unsupported instead of failed", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse(chatPayload("not-json"))) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const report = await runGatewayReadiness({ options: { probes: ["json_schema"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("partial");
    expect(report.probes[1]).toMatchObject({
      name: "json_schema",
      status: "unsupported",
      evidence: "The endpoint answered, but did not produce schema-valid JSON.",
    });
    deps.store.close();
  });

  it("verifies image, document, and long-context probes only from provider evidence", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse(chatPayload("red")))
      .mockResolvedValueOnce(jsonResponse(chatPayload("KEIKO PDF READINESS PROBE")))
      .mockResolvedValueOnce(
        jsonResponse(chatPayload("KEIKO_LONG_CONTEXT_SENTINEL")),
      ) as typeof fetch;
    const config: GatewayConfig = {
      ...gatewayConfig(),
      capabilities: [
        {
          ...createDefaultChatCapability("test-chat-model"),
          contextWindow: 64_000,
        },
      ],
    };
    const recordVerifiedCapability = vi.fn();
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability,
        clearVerifiedCapability: () => true,
      },
    };
    const report = await runGatewayReadiness(
      { options: { probes: ["image_input", "document_input", "long_context"] } },
      deps,
    );

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("ready");
    expect(report.verifiedCapabilities).toMatchObject({
      imageInput: true,
      documentInput: true,
      testedContextTokens: 64_000,
    });
    // The proven token count is recorded as an applicable observation, so Settings can write it
    // back; before 1.1.1 it was display-only and a 4,096 placeholder could never be corrected.
    expect(recordVerifiedCapability).toHaveBeenCalledWith(
      "test-chat-model",
      expect.objectContaining({ contextWindow: 64_000 }),
      expect.any(String),
      0,
      undefined,
      undefined,
      { correlationId: expect.any(String) as string },
    );
    expect(report.probes).toEqual([
      expect.objectContaining({ name: "chat", status: "passed" }),
      expect.objectContaining({ name: "image_input", status: "passed" }),
      expect.objectContaining({ name: "document_input", status: "passed" }),
      expect.objectContaining({ name: "long_context", status: "passed" }),
    ]);
    const longContextRequest = requestBodyAt(fetchImpl, 3);
    const longContextMessages = longContextRequest.messages as
      readonly { readonly content?: unknown }[] | undefined;
    const longContextUserContent = longContextMessages?.[1]?.content;
    expect(typeof longContextUserContent).toBe("string");
    if (typeof longContextUserContent === "string") {
      const [filler] = longContextUserContent.split("\nKEIKO_LONG_CONTEXT_SENTINEL");
      expect(Buffer.byteLength(filler ?? "", "utf8")).toBe(maxUtf8BytesForTokenBudget(64_000));
    }
    deps.store.close();
  });

  it("keeps deep probe failures isolated from the working chat result", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse(chatPayload("blue")))
      .mockResolvedValueOnce(jsonResponse(chatPayload("no pdf phrase")))
      .mockResolvedValueOnce(jsonResponse(chatPayload("missing sentinel"))) as typeof fetch;
    const deps = depsWith(gatewayConfig(), fetchImpl);
    const report = await runGatewayReadiness(
      {
        options: {
          probes: ["image_input", "document_input", "long_context"],
          maxContextTokens: 128_000,
        },
      },
      deps,
    );

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("partial");
    expect(report.verifiedCapabilities.imageInput).toBeUndefined();
    expect(report.verifiedCapabilities.documentInput).toBeUndefined();
    expect(report.verifiedCapabilities.testedContextTokens).toBeUndefined();
    expect(report.probes.slice(1).map((probe) => probe.status)).toEqual([
      "unsupported",
      "unsupported",
      "unsupported",
    ]);
    deps.store.close();
  });

  // F-01: this run is the product's only live gateway evidence. Recording its outcome on the config
  // holder is what lets the editor AI-assist badge and the Workbench source projection stop
  // inferring readiness from configuration alone; without it they have nothing to read.
  it("records the probe outcome on the config holder for other surfaces to read", async () => {
    const recorded: string[] = [];
    const config = gatewayConfig();
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchForDefaultSuccess()),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        verification: () => UNVERIFIED_GATEWAY,
        generation: () => 0,
        recordVerification: (state) => {
          recorded.push(state);
        },
        verifiedCapability: () => undefined,
        recordVerifiedCapability: () => undefined,
        clearVerifiedCapability: () => false,
      },
    };

    const report = await runGatewayReadiness({ modelId: "test-chat-model" }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.overallStatus).toBe("ready");
    expect(recorded).toEqual(["verified"]);
    deps.store.close();
  });

  it("fails the basic-chat probe on an empty assistant response like the production adapter", async () => {
    const config = gatewayConfig();
    const recordVerifiedCapability = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(chatPayload(""))) as typeof fetch;
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        verification: () => UNVERIFIED_GATEWAY,
        generation: () => 7,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability,
        clearVerifiedCapability: () => false,
      },
    };

    const report = await runGatewayReadiness({ options: { probes: ["chat"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    // The production adapter rejects empty assistant responses (assertUsableAssistantResponse),
    // so readiness must too — a probe looser than the adapter exposes models whose every real
    // turn fails.
    expect(report.probes).toEqual([expect.objectContaining({ name: "chat", status: "failed" })]);
    expect(recordVerifiedCapability).not.toHaveBeenCalled();
    deps.store.close();
  });

  it("passes the basic-chat probe for content-part arrays production normalization accepts", async () => {
    const config = gatewayConfig();
    const recordVerifiedCapability = vi.fn();
    const arrayPayload = {
      choices: [{ message: { role: "assistant", content: [{ type: "text", text: "OK" }] } }],
    };
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(arrayPayload)) as typeof fetch;
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        verification: () => UNVERIFIED_GATEWAY,
        generation: () => 7,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability,
        clearVerifiedCapability: () => false,
      },
    };

    const report = await runGatewayReadiness({ options: { probes: ["chat"] } }, deps);

    expect("status" in report).toBe(false);
    if ("status" in report) return;
    expect(report.probes).toEqual([expect.objectContaining({ name: "chat", status: "passed" })]);
    expect(recordVerifiedCapability).toHaveBeenCalledWith(
      "test-chat-model",
      expect.objectContaining({ conversationReady: true }),
      report.checkedAt,
      7,
      undefined,
      undefined,
      { correlationId: expect.any(String) as string },
    );
    deps.store.close();
  });

  it("drops stale feature observations when the feature probe executed and failed", async () => {
    const config = gatewayConfig();
    const recordVerifiedCapability = vi.fn();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatPayload("OK")))
      .mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500)) as typeof fetch;
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        verification: () => UNVERIFIED_GATEWAY,
        generation: () => 4,
        recordVerification: () => undefined,
        verifiedCapability: () => ({
          modelId: "test-chat-model",
          generation: 4,
          checkedAt: "2026-08-15T00:00:00.000Z",
          fields: { streaming: true },
        }),
        recordVerifiedCapability,
        clearVerifiedCapability: () => false,
      },
    };

    await runGatewayReadiness({ options: { probes: ["chat", "streaming"] } }, deps);

    // The streaming probe RAN and failed: this is not a chat-only refresh, so the stale
    // streaming: true from the previous observation must not be re-stamped as current.
    expect(recordVerifiedCapability).toHaveBeenCalledWith(
      "test-chat-model",
      { conversationReady: true },
      expect.any(String),
      4,
      undefined,
      undefined,
      { correlationId: expect.any(String) as string },
    );
    deps.store.close();
  });

  it("records only conversation readiness when feature probes did not execute", async () => {
    const config = gatewayConfig();
    const recordVerifiedCapability = vi.fn();
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchForDefaultSuccess()),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        verification: () => UNVERIFIED_GATEWAY,
        generation: () => 0,
        recordVerification: () => undefined,
        verifiedCapability: () => undefined,
        recordVerifiedCapability,
        clearVerifiedCapability: () => false,
      },
    };

    await runGatewayReadiness({ options: { probes: ["chat"] } }, deps);

    expect(recordVerifiedCapability).toHaveBeenCalledWith(
      "test-chat-model",
      { conversationReady: true },
      expect.any(String),
      0,
      undefined,
      undefined,
      { correlationId: expect.any(String) as string },
    );
    deps.store.close();
  });

  it("preserves same-generation feature observations during a chat-only refresh", async () => {
    const config = gatewayConfig();
    const recordVerifiedCapability = vi.fn();
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchForDefaultSuccess()),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        verification: () => UNVERIFIED_GATEWAY,
        generation: () => 4,
        recordVerification: () => undefined,
        verifiedCapability: () => ({
          modelId: "test-chat-model",
          generation: 4,
          checkedAt: "2026-08-15T00:00:00.000Z",
          fields: { streaming: true },
        }),
        recordVerifiedCapability,
        clearVerifiedCapability: () => false,
      },
    };

    await runGatewayReadiness({ options: { probes: ["chat"] } }, deps);

    expect(recordVerifiedCapability).toHaveBeenCalledWith(
      "test-chat-model",
      { streaming: true, conversationReady: true },
      "2026-08-15T00:00:00.000Z",
      4,
      expect.any(String),
      undefined,
      { correlationId: expect.any(String) as string },
    );
    deps.store.close();
  });

  it("records a failed chat probe as a failed verification, never as unverified", async () => {
    const recorded: string[] = [];
    const config = gatewayConfig();
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse({ choices: [] })) as typeof fetch;
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        verification: () => UNVERIFIED_GATEWAY,
        generation: () => 0,
        recordVerification: (state) => {
          recorded.push(state);
        },
        verifiedCapability: () => undefined,
        recordVerifiedCapability: () => undefined,
        clearVerifiedCapability: () => false,
      },
    };

    await runGatewayReadiness({ options: { probes: ["chat"] } }, deps);

    expect(recorded).toEqual(["failed"]);
    deps.store.close();
  });

  // PR #3625 review: a 400 whose body cannot be read comes back to this route as a bare 400, so no
  // later probe failure recovers the read error. The model gateway's skipped line carries its
  // dist-anchored frames and cause chain through the server's stack-frame port instead.
  it("records the frames and cause chain of a probe rejection whose body cannot be read", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-readiness-unreadable-"));
    const readFailure = new TypeError("terminated", { cause: new Error("other side closed") });
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller): void => {
              controller.error(readFailure);
            },
          }),
          { status: 400 },
        ),
      ),
    ) as unknown as typeof fetch;
    const base = gatewayConfig();
    const config: GatewayConfig = {
      ...base,
      capabilities: base.capabilities?.map((capability) =>
        capability.kind === "chat"
          ? {
              ...capability,
              maxOutputTokens: 20,
              pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
            }
          : capability,
      ),
    };
    const events: ServerLogEvent[] = [];
    const deps: UiHandlerDeps = {
      ...depsWith(config, fetchImpl, undefined, {
        [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "1",
        [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(stateDir, "spend.json"),
      }),
      activityLog: { write: (event): void => void events.push(event) },
    };
    try {
      await runGatewayReadiness({ options: { probes: ["chat"] } }, deps, "readiness-corr-3625");

      expect(requestBodyAt(fetchImpl, 0).max_tokens).toBe(20);
      const skipped = events.find(
        (event) => event.op === "gateway.readiness.compatibility-retry.skipped",
      );
      const frames = keikoStackFrames(readFailure);
      expect(frames.length).toBeGreaterThan(0);
      expect(skipped).toMatchObject({
        level: "warn",
        correlationId: "readiness-corr-3625",
        extra: { reason: "unreadable-rejection", frames, causeChain: causeChain(readFailure) },
      });
      expect(causeChain(readFailure)).toEqual(["Error"]);
      // Body-free: neither error message reaches the line.
      expect(JSON.stringify(skipped)).not.toContain("terminated");
      expect(JSON.stringify(skipped)).not.toContain("other side closed");
    } finally {
      deps.store.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("longContextTokens (KEIKO-0358)", () => {
  it("does not treat an assumed placeholder as the deployment's declared ceiling", () => {
    const capability = {
      ...createDefaultChatCapability("probe-model"),
      contextWindow: 4_096,
      contextWindowAssumed: true,
    };
    expect(longContextTokens(undefined, capability)).toBe(32_000);
    expect(longContextTokens({ maxContextTokens: 64_000 }, capability)).toBe(64_000);
    expect(longContextTokens(undefined, { ...capability, maxInputTokens: 16_000 })).toBe(16_000);
  });

  it("never probes beyond a declared input ceiling in a larger total window", () => {
    const capped = {
      ...createDefaultChatCapability("probe-model"),
      contextWindow: 128_000,
      maxInputTokens: 16_000,
    };
    expect(longContextTokens(undefined, capped)).toBe(16_000);
    expect(longContextTokens({ maxContextTokens: 64_000 }, capped)).toBe(16_000);
  });

  it("caps the long-context probe to a known 8k total window", () => {
    const capability = { ...createDefaultChatCapability("probe-model"), contextWindow: 8_000 };
    expect(longContextTokens(undefined, capability)).toBe(8_000);
    expect(longContextTokens({ maxContextTokens: 64_000 }, capability)).toBe(8_000);
  });

  it("returns the extended long-context budget for an unknown contextWindow", () => {
    // Before the fix, contextWindow=0 (a placeholder / not-yet-probed capability) fell
    // through to DEFAULT_LONG_CONTEXT_TOKENS (32_000). That capped the deep-probe test
    // token budget at 32k for the very model shapes it was meant to expose. Assume the
    // extended budget for the unknown case so a genuinely long-context model can be
    // probed near its real ceiling instead of silently being tested short.
    const capability = { ...createDefaultChatCapability("probe-model"), contextWindow: 0 };
    expect(longContextTokens(undefined, capability)).toBe(64_000);
    expect(longContextTokens(undefined, capability)).toBeGreaterThan(32_000);
    // An absent capability arrives from the same fallback path (contextWindow ??= 0),
    // so it must yield the extended budget too — pin both branches.
    expect(longContextTokens(undefined, undefined)).toBe(64_000);
  });

  it("keeps the probe inside a genuinely small declared window", () => {
    const capability = { ...createDefaultChatCapability("probe-model"), contextWindow: 16_000 };
    expect(longContextTokens(undefined, capability)).toBe(16_000);
  });
});

describe("verified-capability evidence patterns (S8786 regression)", () => {
  it("still recovers a realistic token count", () => {
    const match = "64000 approximate tokens were accepted and the sentinel was recovered.".match(
      TESTED_CONTEXT_TOKENS_PATTERN,
    );
    expect(match?.[1]).toBe("64000");
  });

  it("still recovers realistic embedding dimensions and L2 norm", () => {
    // The real evidence string (built in this file as
    // `Embedding endpoint returned ${dimensions} dimensions with L2 norm ${norm.toFixed(4)}.`)
    // ends in a sentence-terminating period, and `[0-9.]` — unchanged by this fix, both before
    // and after — greedily swallows it into the capture too; `Number.parseFloat` below still
    // recovers the correct value regardless. This asserts the (pre-existing, unchanged) capture
    // shape, not a new behavior introduced by the S8786 bound.
    const match = "Embedding endpoint returned 1536 dimensions with L2 norm 1.0000.".match(
      EMBEDDING_EVIDENCE_PATTERN,
    );
    expect(match?.[1]).toBe("1536");
    expect(match?.[2]).toBe("1.0000.");
    expect(Number.parseFloat(match?.[2] ?? "0")).toBe(1);
  });

  // Regression: `norm` is computed from an untrusted embedding provider's Float32Array response,
  // so an adversarial/broken provider can drive it into the 1e17..1e21 range (well within float32
  // magnitude) before `.toFixed(4)` switches to exponential notation at 1e21. A norm capture bound
  // of 20 characters silently truncates the digits instead of failing to match — an entire order
  // of magnitude wrong rather than a clean parse failure. The bound must be wide enough to capture
  // the full value up to the 26-character ceiling that `.toFixed(4)` can produce below 1e21.
  it("recovers the full adversarial norm instead of silently truncating it", () => {
    const adversarialNorm = (9.999e20).toFixed(4);
    expect(adversarialNorm).toBe("999900000000000000000.0000");
    const evidence = `Embedding endpoint returned 1536 dimensions with L2 norm ${adversarialNorm}.`;
    const match = evidence.match(EMBEDDING_EVIDENCE_PATTERN);
    // The full numeric value must be captured (plus the trailing sentence period, consistent with
    // the greedy `[0-9.]` class above) -- not truncated to the first 20 characters.
    expect(match?.[2]).toBe(`${adversarialNorm}.`);
    expect(Number.parseFloat(match?.[2] ?? "0")).toBe(9.999e20);
  });

  // The old unbounded `\d+`/`[0-9.]+` patterns were unanchored, so a long digit run that never
  // reaches the expected trailing literal forced an O(n) backtrack retry at every one of the
  // O(n) start positions in the evidence string — quadratic in local timing (measured seconds at
  // ~100k characters). The `{1,15}`/`{1,20}` bounds cap that retry to a constant, so this must
  // stay comfortably under budget even at 100,000 characters.
  it("stays well within a tight time budget for an adversarial non-matching evidence string", () => {
    const adversarialTokens = "9".repeat(100_000) + " tokens";
    const start = Date.now();
    const tokenMatch = adversarialTokens.match(TESTED_CONTEXT_TOKENS_PATTERN);
    const tokenElapsedMs = Date.now() - start;
    expect(tokenElapsedMs).toBeLessThan(1500);
    expect(tokenMatch).toBeNull();

    const adversarialEmbedding = "9.".repeat(50_000) + " norm";
    const embeddingStart = Date.now();
    const embeddingMatch = adversarialEmbedding.match(EMBEDDING_EVIDENCE_PATTERN);
    const embeddingElapsedMs = Date.now() - embeddingStart;
    expect(embeddingElapsedMs).toBeLessThan(1500);
    expect(embeddingMatch).toBeNull();
  });
});

function priorFeatureReadinessDeps(fetchImpl: typeof fetch): {
  readonly deps: UiHandlerDeps;
  readonly record: ReturnType<typeof vi.fn>;
} {
  const config = gatewayConfig();
  const record = vi.fn();
  return {
    record,
    deps: {
      ...depsWith(config, fetchImpl),
      gatewayConfig: {
        storagePath: "/dev/null",
        current: () => config,
        present: () => true,
        set: () => undefined,
        generation: () => 0,
        verification: () => UNVERIFIED_GATEWAY,
        recordVerification: () => undefined,
        clearVerifiedCapability: () => false,
        verifiedCapability: () => ({
          modelId: "test-chat-model",
          generation: 0,
          checkedAt: "2026-10-07T12:00:00.000Z",
          fields: { streaming: true },
        }),
        recordVerifiedCapability: record,
      },
    },
  };
}

it.each([true, false])(
  "dates the actual chat result separately without renewing previous features: %s",
  async (passes) => {
    const { deps, record } = priorFeatureReadinessDeps(
      vi.fn(() => Promise.resolve(jsonResponse(chatPayload(passes ? "OK" : "")))),
    );
    try {
      const report = await runGatewayReadiness({ options: { probes: ["chat"] } }, deps);
      if ("status" in report) throw new TypeError("Expected actual readiness report.");
      expect(record).toHaveBeenCalledExactlyOnceWith(
        "test-chat-model",
        { streaming: true, conversationReady: passes },
        "2026-10-07T12:00:00.000Z",
        0,
        report.checkedAt,
        // The citation slot stays empty; the evidence object follows it.
        undefined,
        // The record carries the check's correlation id, so an invalidation it causes is traceable.
        { correlationId: expect.any(String) as string },
      );
    } finally {
      deps.store.close();
    }
  },
);

it("keeps the first embedding adapter throw diagnosable without repeating probes or automatic lifecycle", async () => {
  const diagnostic = capturingDiagnostics();
  const events: ServerLogEvent[] = [];
  const request = vi.fn((): Promise<never> =>
    Promise.reject(new TypeError("fixture-adapter-failure")),
  );
  const deps: UiHandlerDeps = {
    ...depsWith(gatewayConfig(), vi.fn(), diagnostic.sink),
    localKnowledgeEmbeddingRequest: request,
    activityLog: {
      write: (event): void => {
        events.push(event);
      },
    },
  };
  try {
    await initializeConfiguredEmbeddingReadiness(deps, "embedding-first-throw");
    expect(diagnostic.records).toHaveLength(1);
    expect(diagnostic.records[0]?.operation).toBe("gateway.readiness");
    expect(request).toHaveBeenCalledOnce();
    await initializeConfiguredEmbeddingReadiness(deps, "embedding-cached-failure");
    expect(request).toHaveBeenCalledOnce();
    expect(
      events.filter((event) => event.op === "gateway.readiness.automatic.started"),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.op === "gateway.readiness.automatic.completed"),
    ).toHaveLength(1);
  } finally {
    deps.store.close();
  }
});
