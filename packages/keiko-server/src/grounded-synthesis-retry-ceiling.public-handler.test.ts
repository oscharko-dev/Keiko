import { randomUUID } from "node:crypto";
import { readSourceDeliveries } from "./chat-source-delivery.js";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroundedAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { OwnAssessmentPolicy } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import {
  buildEvidenceReport,
  loadEvidence,
  renderEvidenceReport,
} from "@oscharko-dev/keiko-evidence";
import {
  countGatewayPromptTokens,
  type GatewayPromptTokenInput,
} from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { createDefaultChatCapability, parseGatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import {
  createGroundedSynthesisAttemptAdmission,
  createGroundedSynthesisCallBudget,
  type GroundedSynthesisCallBudget,
} from "./grounded-answer.js";
import * as groundedSynthesis from "./grounded-answer.js";
import { readBufferedChatModelStatus } from "./chat-buffered-model-status.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import {
  handleGroundedAsk,
  modelWindowAwareBudget,
  modelInputPromptByteLimit,
} from "./grounded-qa.js";
import type { RouteContext, RouteResult } from "./routes.js";
import {
  QUALIFICATION_SPEND_BUDGET_USD_ENV,
  QUALIFICATION_SPEND_LEDGER_PATH_ENV,
} from "./gateway-spend-budget.js";
import { readPersistedActivityLog } from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";

const MODEL = "physical-synthesis-ceiling-proof";
const MISSING = "I need more evidence.\nMissing evidence: [lib/Companion.ts]";
const CITED = "Feature returns true [src/Feature.ts:1].";
const UNCITED = "Feature returns true.";
const FOLLOW_UP = "Companion is 42 [lib/Companion.ts:1].";
const OVERFLOW = "context-overflow";
const TRANSIENT = "transient-provider-fault";
const PARTIAL_USAGE_FAULT = "transport-after-reported-usage";
const UNMEASURED_PARTIAL_FAULT = "transport-after-unmeasured-output";
const UNSUPPORTED_USAGE = "unsupported-stream-options";
const UNSUPPORTED_OUTPUT = "unsupported-max-tokens";
const DISPATCHED_TIMEOUT = "dispatched-timeout";
let root = "";
let stateDir = "";
const disposals: UiHandlerDeps[] = [];

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-synthesis-ceiling-"));
  stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-synthesis-state-"));
  vi.stubEnv("KEIKO_STATE_DIR", stateDir);
  resetServerLogger();
  for (const [path, content] of Object.entries({
    "src/Feature.ts": "export function Feature() { return true; }\n",
    "lib/Companion.ts": "42;\n",
  })) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
});

afterEach(async () => {
  for (const deps of disposals.splice(0)) await deps.dispose?.();
  resetServerLogger();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

function providerResponse(content: string): Response {
  const rejectedField = compatibilityRejectedField(content);
  if (rejectedField !== undefined)
    return Response.json(
      { error: { param: rejectedField, code: "unsupported_parameter" } },
      { status: 400 },
    );
  if (content === UNMEASURED_PARTIAL_FAULT)
    return responseWithUnmeasuredOutputThenTransportFailure();
  if (content === PARTIAL_USAGE_FAULT) return responseWithReportedUsageThenTransportFailure();
  if (content === TRANSIENT)
    return new Response(
      JSON.stringify({ error: { message: "Synthetic temporary unavailability" } }),
      {
        status: 503,
        headers: { "content-type": "application/json" },
      },
    );
  if (content === OVERFLOW)
    return new Response(
      JSON.stringify({
        error: {
          message: "max_tokens=1000000000 cannot be greater than max_model_len=8192.",
          type: null,
          code: "400",
        },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  return new Response(
    JSON.stringify({
      id: "physical-synthesis-proof",
      model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function compatibilityRejectedField(content: string): string | undefined {
  if (content === UNSUPPORTED_USAGE) return "stream_options";
  if (content === UNSUPPORTED_OUTPUT) return "max_tokens";
  return undefined;
}

function responseWithUnmeasuredOutputThenTransportFailure(): Response {
  let reads = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (reads === 0)
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`,
          ),
        );
      else controller.error(new TypeError("Synthetic socket reset after unmeasured output"));
      reads += 1;
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function requestedOutputTokens(body: string): number {
  const request = JSON.parse(body) as Record<string, unknown>;
  const limit = request.max_tokens;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
    throw new TypeError("Expected the actual finite provider output reservation");
  return limit;
}

function responseWithReportedUsageThenTransportFailure(): Response {
  let reads = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (reads === 0)
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 41, completion_tokens: 7 } })}\n\n`,
          ),
        );
      else controller.error(new TypeError("Synthetic socket reset after reported usage"));
      reads += 1;
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function configuredRuntime(
  maxRetries = 0,
  baseUrl = "https://synthesis.example.invalid/v1",
  ownAssessment?: OwnAssessmentPolicy,
  maxOutputTokens = 1024,
  contextWindow = 32768,
  // These proofs pin the two-call ceiling of a call that keeps the provider's attempt count; a
  // grounded answer otherwise rides out an outage (owner decision 2026-12-12), proven below.
  codingOutageWindowMs = 0,
): {
  readonly deps: UiHandlerDeps;
  readonly chatId: string;
} {
  const env = {
    [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "100",
    [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(stateDir, "spend.db"),
  };
  const deps = buildUiHandlerDeps({
    configPath: join(stateDir, "gateway.json"),
    evidenceDir: join(stateDir, "evidence"),
    uiDbPath: join(stateDir, "ui.db"),
    env,
  });
  disposals.push(deps);
  deps.gatewayConfig?.set(
    parseGatewayConfig({
      ...(ownAssessment === undefined ? {} : { groundedAnswers: { ownAssessment } }),
      codingOutageWindowMs,
      providers: [
        {
          modelId: MODEL,
          baseUrl,
          apiKey: "fixture",
          maxRetries,
          retryBaseDelayMs: 1,
        },
      ],
      capabilities: [
        {
          ...createDefaultChatCapability(MODEL),
          contextWindow,
          maxOutputTokens,
          pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1 },
        },
      ],
    }),
    true,
  );
  deps.gatewayConfig?.recordVerifiedCapability(
    MODEL,
    { conversationReady: true },
    new Date().toISOString(),
    deps.gatewayConfig.generation(),
  );
  deps.store.createProject(root, "Physical synthesis ceiling");
  const chat = deps.store.createChat(root, "Physical synthesis ceiling", MODEL);
  deps.store.updateChat(chat.id, {
    connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 0 },
  });
  return { deps, chatId: chat.id };
}

interface CompatibilityLoopbackState {
  mode: "shape" | "healthy" | "provider-failure";
  readonly requests: string[];
}

function replyCompatibilityLoopback(
  res: ServerResponse,
  request: Record<string, unknown>,
  state: CompatibilityLoopbackState,
): void {
  if (state.mode === "provider-failure") {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Synthetic provider outage" } }));
    return;
  }
  const param =
    state.mode === "healthy"
      ? undefined
      : "stream_options" in request
        ? "stream_options"
        : "max_tokens" in request
          ? "max_tokens"
          : undefined;
  res.writeHead(param === undefined ? 200 : 400, { "content-type": "application/json" });
  res.end(
    JSON.stringify(
      param === undefined
        ? {
            id: "breaker-proof",
            model: MODEL,
            choices: [
              { index: 0, message: { role: "assistant", content: CITED }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }
        : { error: { param, code: "unsupported_parameter" } },
    ),
  );
}

function serveCompatibilityLoopback(
  req: IncomingMessage,
  res: ServerResponse,
  state: CompatibilityLoopbackState,
): void {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer): void => {
    chunks.push(chunk);
  });
  req.on("end", (): void => {
    const body = Buffer.concat(chunks).toString();
    state.requests.push(body);
    replyCompatibilityLoopback(res, JSON.parse(body) as Record<string, unknown>, state);
  });
}

async function compatibilityLoopback(): Promise<{
  readonly baseUrl: string;
  readonly requests: readonly string[];
  readonly enableHealthy: () => void;
  readonly enableProviderFailure: () => void;
  readonly close: () => Promise<void>;
}> {
  const state: CompatibilityLoopbackState = { mode: "shape", requests: [] };
  const server = createServer((req, res): void => {
    serveCompatibilityLoopback(req, res, state);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new TypeError("Expected loopback port");
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
    requests: state.requests,
    enableHealthy: (): void => {
      state.mode = "healthy";
    },
    enableProviderFailure: (): void => {
      state.mode = "provider-failure";
    },
    close: (): Promise<void> =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}

function route(
  chatId: string,
  content = "Explain src/Feature.ts",
  headers: IncomingMessage["headers"] = {},
): RouteContext {
  const req = Readable.from([
    Buffer.from(
      JSON.stringify({
        chatId,
        projectPath: root,
        modelId: MODEL,
        content,
      }),
    ),
  ]) as IncomingMessage;
  req.headers = headers;
  return {
    req,
    res: new EventEmitter() as RouteContext["res"],
    url: new URL("http://localhost/api/chats/messages/grounded"),
    params: {},
    correlationId: "physical-synthesis-public-handler",
  };
}

function installProvider(answers: readonly string[], allSynthesis = false): string[] {
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((_url, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (!allSynthesis && !body.includes("File: src/Feature.ts"))
        return Promise.resolve(providerResponse(CITED));
      requests.push(body);
      if (answers[requests.length - 1] === DISPATCHED_TIMEOUT)
        return Promise.reject(new DOMException("Synthetic transport timeout", "TimeoutError"));
      return Promise.resolve(providerResponse(answers[requests.length - 1] ?? CITED));
    }),
  );
  return requests;
}

function callerInputQuestion(): string {
  return (
    "Explain src/Feature.ts and lib/Companion.ts.\n" +
    "Include the source-bound behavior and its caller. ".repeat(250)
  );
}

function observeActualSynthesisBudgets(): GroundedSynthesisCallBudget[] {
  const budgets: GroundedSynthesisCallBudget[] = [];
  const create = groundedSynthesis.createGroundedSynthesisCallBudget;
  vi.spyOn(groundedSynthesis, "createGroundedSynthesisCallBudget").mockImplementation(() => {
    const budget = create();
    vi.spyOn(budget, "recordUsage");
    budgets.push(budget);
    return budget;
  });
  return budgets;
}

function connectPluralFolders(deps: UiHandlerDeps, chatId: string): void {
  deps.store.updateChat(chatId, {
    connectedScopes: ["src", "lib"].map((path) => ({
      kind: "directory",
      relativePaths: [path],
      connectedAtMs: 0,
    })),
  });
}

function assertActualCallerInputPremise(
  deps: UiHandlerDeps,
  budget: GroundedSynthesisCallBudget,
  requestBodies: readonly string[],
  inputGrant: number,
): void {
  expect(budget.remaining()).toBe(0);
  const charges = vi.mocked(budget.recordUsage).mock.calls.map(([usage]) => usage);
  expect(charges).toHaveLength(2);
  expect(charges.map((usage) => usage.completionTokens)).toEqual([0, 1]);
  const requests = requestBodies.map((body) => JSON.parse(body) as GatewayPromptTokenInput);
  const sentTokens = requests.map((request) => countGatewayPromptTokens(request));
  expect(charges.map((usage) => usage.promptTokens)).toEqual(sentTokens);
  expect(sentTokens.reduce((total, tokens) => total + tokens, 0)).toBeGreaterThan(inputGrant);
  const modelCap = modelWindowAwareBudget(deps, MODEL).modelInputTokensMax;
  for (const request of requests) {
    expect(countGatewayPromptTokens(request)).toBeLessThanOrEqual(modelCap);
    expect(
      Buffer.byteLength(request.messages.map((message) => message.content).join("\n")),
    ).toBeLessThanOrEqual(modelInputPromptByteLimit(modelCap));
  }
}

async function scriptedProviderTurn(
  answers: readonly string[],
  maxRetries = 0,
): Promise<{
  readonly requests: readonly string[];
  readonly records: readonly Record<string, unknown>[];
  readonly spendReservations: number;
  readonly completedCount: number | undefined;
  readonly report: string | undefined;
  readonly usage: { readonly modelInputTokens: number; readonly modelOutputTokens: number };
}> {
  const turn = await configuredProviderTurn(answers, maxRetries);
  expect(turn.result.status).toBe(200);
  const answer = turn.result.body as GroundedAnswer;
  if (answer.groundingKind !== "connected-context")
    throw new TypeError("Expected folder grounding");
  return { ...turn, usage: answer.contextPack.usage };
}

async function configuredProviderTurn(
  answers: readonly string[],
  maxRetries = 0,
): Promise<{
  readonly result: RouteResult;
  readonly requests: readonly string[];
  readonly records: readonly Record<string, unknown>[];
  readonly spendReservations: number;
  readonly completedCount: number | undefined;
  readonly report: string | undefined;
}> {
  const requests = installProvider(answers);
  const { deps, chatId } = configuredRuntime(maxRetries);
  const budget = deps.gatewayConfig?.spendBudget;
  if (budget === undefined) throw new TypeError("Expected the real durable spend budget");
  const reserve = vi.spyOn(budget, "reserve");
  const result = await handleGroundedAsk(route(chatId), deps);
  const records = readPersistedActivityLog(stateDir)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(records.map((record) => record.op)).not.toContain("server-log.write-failed");
  const runId = deps.evidenceStore.list()[0];
  const manifest = runId === undefined ? undefined : loadEvidence(deps.evidenceStore, runId);
  return {
    result,
    requests,
    records,
    spendReservations: reserve.mock.calls.length,
    completedCount: manifest?.usageTotals.requestCount,
    report:
      manifest === undefined
        ? undefined
        : renderEvidenceReport(buildEvidenceReport(manifest, "fixture-evidence")),
  };
}

describe("the shared two-call ceiling across actual configured gateway synthesis attempts", () => {
  it.each(["single", "plural"])(
    "preserves code and uncited uncertainty without a prose-only repair (%s)",
    async (sourceMode) => {
      const content = "```ts\nexpect(feature()).toBe(true);\n```";
      const requests = installProvider([content, CITED]);
      const { deps, chatId } = configuredRuntime(0);
      if (sourceMode === "plural") connectPluralFolders(deps, chatId);
      const result = await handleGroundedAsk(route(chatId), deps);
      expect(requests).toHaveLength(1);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ content, citationBehaviour: "never", citations: [] });
      const answer = result.body as GroundedAnswer;
      expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(true);
    },
  );

  it.each(["single", "plural"])(
    "retries an individually fitting %s prompt after adopting the provider window",
    async (sourceMode) => {
      const requests = installProvider([OVERFLOW, CITED]);
      const { deps, chatId } = configuredRuntime(0, undefined, undefined, 1024, 8193);
      if (sourceMode === "plural") connectPluralFolders(deps, chatId);
      const inputGrant = modelWindowAwareBudget(deps, MODEL).modelInputTokensMax;
      const budgets = observeActualSynthesisBudgets();
      const spend = deps.gatewayConfig?.spendBudget;
      if (spend === undefined) throw new TypeError("Expected the real durable spend budget");
      const reserve = vi.spyOn(spend, "reserve");
      const question = callerInputQuestion();
      const result = await handleGroundedAsk(route(chatId, question), deps);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ content: CITED });
      expect(requests).toHaveLength(2);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(budgets).toHaveLength(1);
      const budget = budgets[0];
      if (budget === undefined) throw new TypeError("Expected the actual synthesis budget");
      assertActualCallerInputPremise(deps, budget, requests, inputGrant);
      const records = readPersistedActivityLog(stateDir);
      expect(records).toContain('"op":"gateway.context-window.retry"');
      expect(records).toContain('"state":"adopted"');
      expect(records).not.toContain('"diagnosticErrorClass":"CallerAttemptAdmissionError"');
    },
  );

  it("repairs a plural answer when both prompts individually fit the model window", async () => {
    const requests = installProvider([UNCITED, CITED]);
    const { deps, chatId } = configuredRuntime(0, undefined, undefined, 1024, 8193);
    connectPluralFolders(deps, chatId);
    const result = await handleGroundedAsk(route(chatId, callerInputQuestion()), deps);
    expect(requests).toHaveLength(2);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ content: CITED });
    const answer = result.body as GroundedAnswer;
    expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(false);
  });

  it("keeps the single-source answerer allowance refusal distinct after actual window adoption", async () => {
    const turn = await configuredProviderTurn([UNSUPPORTED_USAGE, OVERFLOW, CITED]);
    expect(turn.requests).toHaveLength(2);
    expect(turn.spendReservations).toBe(2);
    expect(turn.records).toContainEqual(
      expect.objectContaining({
        op: "gateway.context-window.adoption",
        state: "adopted",
        contextWindow: 8192,
      }),
    );
    expect(turn.records.some((record) => record.op === "gateway.context-window.retry")).toBe(true);
    expect(turn.result.body).toMatchObject({
      error: { message: "Grounded synthesis attempt allowance exhausted" },
    });
    expect(turn.result.status).toBe(403);
    expect(turn.result.body).toMatchObject({ error: { code: "GATEWAY_ATTEMPT_ADMISSION_DENIED" } });
  });

  it("keeps the unknown timeout charge while distinguishing caller admission from overflow", async () => {
    const requests = installProvider([DISPATCHED_TIMEOUT, CITED], true);
    const { deps } = configuredRuntime(1, undefined, undefined, 8192, 131072);
    const port = deps.modelPortFactory(MODEL);
    if (port === undefined) throw new TypeError("Expected configured gateway");
    const budget = createGroundedSynthesisCallBudget();
    const grants = modelWindowAwareBudget(deps, MODEL);
    const tracker = createGroundedSynthesisAttemptAdmission(budget, {
      inputTokensMax: grants.modelInputTokensMax,
      outputTokensMax: grants.modelOutputTokensMax,
    });
    const failure: unknown = await port
      .call(
        {
          modelId: MODEL,
          messages: [{ role: "user", content: "Explain src/Feature.ts" }],
          maxOutputTokens: grants.modelOutputTokensMax,
          attemptAdmission: tracker.admission,
        },
        new AbortController().signal,
      )
      .catch((error: unknown) => error);
    expect(grants.modelOutputTokensMax).toBe(8192);
    expect(requests).toHaveLength(1);
    expect(requestedOutputTokens(requests[0] ?? "")).toBe(8192);
    expect(budget.reservedOutputTokens()).toBe(8192);
    expect(budget.pendingUsage().completionTokens).toBe(8192);
    expect(budget.remaining()).toBe(1);
    expect(budget.completed()).toBe(0);
    expect(failure).toMatchObject({ code: "GATEWAY_ATTEMPT_ADMISSION_DENIED", retryable: false });
  });

  it("exports the refused unknown-output retry as a caller-limit HTTP refusal", async () => {
    const requests = installProvider([DISPATCHED_TIMEOUT, CITED]);
    const { deps, chatId } = configuredRuntime(1, undefined, undefined, 8192, 131072);
    const result = await handleGroundedAsk(route(chatId), deps);
    expect(requests).toHaveLength(1);
    expect(requestedOutputTokens(requests[0] ?? "")).toBe(8192);
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: { code: "GATEWAY_ATTEMPT_ADMISSION_DENIED" } });
    const records = readPersistedActivityLog(stateDir)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "gateway.chat.failed",
        errorKind: "authority-denied",
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "server.diagnostic.failure",
        diagnosticErrorClass: "CallerAttemptAdmissionError",
        correlationId: "physical-synthesis-public-handler",
        errorKind: "authority-denied",
        code: "GATEWAY_ATTEMPT_ADMISSION_DENIED",
      }),
    );
    expect(JSON.stringify(records)).not.toContain("Synthetic transport timeout");
  });

  it("allows a labelled general explanation with no matching folder evidence under default authority", async () => {
    rmSync(join(root, "src"), { recursive: true });
    rmSync(join(root, "lib"), { recursive: true });
    const knowledge =
      "<assessment>\nCertificates identify a public key; private keys remain secret.\n</assessment>";
    const requests = installProvider([knowledge], true);
    const { deps, chatId } = configuredRuntime();
    const result = await handleGroundedAsk(
      route(chatId, "Explain the difference between a certificate and a private key."),
      deps,
    );
    expect(result.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(result.body).toMatchObject({ content: knowledge, citations: [], answerKind: "answer" });
    expect(requests[0]).toContain("Use learned knowledge");
    expect(deps.evidenceStore.list()).toEqual([]);
    expect(readPersistedActivityLog(stateDir)).toContain('"outcome":"assessment-only"');
  });

  it.each(["Danke.", "Thank you."])(
    "answers ordinary connected conversation %s without invented retrieval anchors",
    async (question) => {
      const knowledge = "<assessment>\nYou are welcome.\n</assessment>";
      const requests = installProvider([knowledge], true);
      const { deps, chatId } = configuredRuntime();
      const result = await handleGroundedAsk(route(chatId, question), deps);
      expect(result.status).toBe(200);
      expect(requests).toHaveLength(1);
      expect(result.body).toMatchObject({
        content: knowledge,
        citations: [],
        answerKind: "answer",
      });
      expect(requests[0]).toContain("Use learned knowledge");
    },
  );

  it("permits a generic no-anchor request under assessment authority", async () => {
    const knowledge = "<assessment>\nI can explain concepts or discuss a question.\n</assessment>";
    const requests = installProvider([knowledge], true);
    const { deps, chatId } = configuredRuntime();
    const result = await handleGroundedAsk(route(chatId, "?"), deps);
    expect(result.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(result.body).toMatchObject({ content: knowledge, citations: [] });
    expect(requests[0]).not.toContain("File:");
    expect(deps.evidenceStore.list()).toEqual([]);
  });

  it("keeps operator-disabled empty-source abstention without synthesis", async () => {
    rmSync(join(root, "src"), { recursive: true });
    rmSync(join(root, "lib"), { recursive: true });
    const requests = installProvider(["<assessment>General knowledge.</assessment>"], true);
    const { deps, chatId } = configuredRuntime(0, undefined, "disabled");
    const result = await handleGroundedAsk(route(chatId, "Explain certificate signatures."), deps);
    expect(result.status).toBe(200);
    expect(requests).toEqual([]);
    expect(result.body).toMatchObject({ citations: [] });
  });

  it.each([
    ["assessment-only", "<assessment>\nGeneral advice. [src/Feature.ts:999]\n</assessment>", 0],
    ["mixed", `${CITED}\n\n<assessment>\nGeneral advice. [src/Feature.ts:999]\n</assessment>`, 1],
  ] as const)(
    "keeps %s knowledge outside repository citation and repair authority",
    async (_kind, answerText, citations) => {
      const requests = installProvider([answerText], true);
      const { deps, chatId } = configuredRuntime();
      const result = await handleGroundedAsk(route(chatId), deps);
      expect(result.status).toBe(200);
      expect(requests).toHaveLength(1);
      const answer = result.body as GroundedAnswer;
      expect(answer.citations).toHaveLength(citations);
      expect(
        answer.uncertainty.filter(
          (marker) => marker.kind === "uncited-answer" || marker.kind === "unsupported-citation",
        ),
      ).toEqual([]);
    },
  );

  it("does not promote a disabled model-authored assessment to source-backed prose", async () => {
    const requests = installProvider(["<assessment>Only learned knowledge.</assessment>"], true);
    const { deps, chatId } = configuredRuntime(0, undefined, "disabled");
    const result = await handleGroundedAsk(route(chatId), deps);
    expect(result.status).toBe(200);
    expect(requests).toHaveLength(1);
    const answer = result.body as GroundedAnswer;
    expect(answer.content).not.toContain("Only learned knowledge");
    expect(answer.content).not.toContain("<assessment>");
    expect(answer.citations).toEqual([]);
    expect(readPersistedActivityLog(stateDir)).toContain('"outcome":"neutralized"');
  });

  it("keeps source warnings when an assessment-only repair draft is rejected", async () => {
    const requests = installProvider(
      [UNCITED, "<assessment>\nGeneral advice.\n</assessment>"],
      true,
    );
    const { deps, chatId } = configuredRuntime();
    const result = await handleGroundedAsk(route(chatId), deps);
    expect(result.status).toBe(200);
    expect(requests).toHaveLength(2);
    const answer = result.body as GroundedAnswer;
    expect(answer.content).toBe(UNCITED);
    expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(true);
    const assessed = readPersistedActivityLog(stateDir)
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(
        (record) => record.op === "search.answer.assessed" && record.phase === "accepted-final",
      );
    expect(assessed).toHaveLength(1);
    expect(assessed[0]?.outcome).toBe("none");
    expect(typeof assessed[0]?.scopeIdentitySha256).toBe("string");
    expect(typeof assessed[0]?.queryIdentitySha256).toBe("string");
  });

  it("keeps a source insufficiency unresolved when the second pass answers only from learned knowledge", async () => {
    const knowledge =
      "<assessment>\nGeneral guidance cannot establish this repository value.\n</assessment>";
    const requests = installProvider([MISSING, knowledge], true);
    const { deps, chatId } = configuredRuntime();
    const result = await handleGroundedAsk(route(chatId), deps);
    expect(result.status).toBe(200);
    expect(requests).toHaveLength(2);
    expect(result.body).toMatchObject({ content: knowledge, citations: [] });
    expect(readPersistedActivityLog(stateDir)).toContain('"followUpOutcome":"still-insufficient"');
  });

  it("repairs only the uncited source claims while preserving the assessment verbatim", async () => {
    const knowledge = "\n\n<assessment>\nGeneral advice.\n</assessment>";
    const requests = installProvider([UNCITED + knowledge, CITED + knowledge], true);
    const { deps, chatId } = configuredRuntime();
    const result = await handleGroundedAsk(route(chatId), deps);
    expect(result.status).toBe(200);
    expect(requests).toHaveLength(2);
    expect(result.body).toMatchObject({
      content: CITED + knowledge,
      citations: [expect.objectContaining({ scopePath: "src/Feature.ts" })],
    });
  });

  it("does not open the provider breaker after repeated local attempt-grant refusals", async () => {
    const provider = await compatibilityLoopback();
    try {
      const { deps, chatId } = configuredRuntime(0, provider.baseUrl);
      for (let index = 0; index < 5; index += 1) {
        const result = await handleGroundedAsk(route(chatId), deps);
        expect(result.status).toBe(403);
      }
      expect(provider.requests).toHaveLength(10);
      const failedRecords = readPersistedActivityLog(stateDir);
      expect(failedRecords).toContain("GATEWAY_ATTEMPT_ADMISSION_DENIED");
      provider.enableHealthy();
      const chat = deps.store.createChat(root, "Healthy after local refusal", MODEL);
      deps.store.updateChat(chat.id, {
        connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 0 },
      });
      const result = await handleGroundedAsk(route(chat.id), deps);
      expect(result.status).toBe(200);
      expect(provider.requests).toHaveLength(11);
    } finally {
      await provider.close();
    }
  });

  // Owner decision 2026-12-12 (slow gateways): a grounded answer keeps waiting through a gateway
  // outage, and the gateway's retries stay inside the logical synthesis attempt they retry.
  // Codex review #4: the Chat window hears that Keiko keeps trying through the status key it sent.
  it("rides out a gateway outage without spending the second synthesis call", async () => {
    const requests = installProvider([TRANSIENT, TRANSIENT, TRANSIENT, TRANSIENT, CITED]);
    const { deps, chatId } = configuredRuntime(0, undefined, undefined, 1024, 32768, 600_000);
    const budgets = observeActualSynthesisBudgets();
    const statusKey = randomUUID();
    const provider = globalThis.fetch;
    const statusAtRequest: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((url, init) => {
        statusAtRequest.push(readBufferedChatModelStatus(deps.store, statusKey).state);
        return provider(url, init);
      }),
    );
    // The gateway's retry backoff runs on virtual time (CodeRabbit review): only the timers are
    // faked, and they advance until the answer settles.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = { settled: false };
    const pending = handleGroundedAsk(
      route(chatId, undefined, { "x-keiko-chat-status-key": statusKey }),
      deps,
    ).finally(() => {
      answer.settled = true;
    });
    while (!answer.settled) await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    const result = await pending;
    expect(statusAtRequest.at(0)).toBe("waiting");
    expect(statusAtRequest).toContain("retrying");
    expect(readBufferedChatModelStatus(deps.store, statusKey).state).toBe("waiting");
    expect(readPersistedActivityLog(stateDir)).toContain('"delivery":"polled-status"');
    expect(readSourceDeliveries(deps.store, statusKey).deliveries).toMatchObject([
      { sequence: 1, source: { kind: "folder" } },
    ]);
    expect(readPersistedActivityLog(stateDir)).toContain('"op":"search.grounded.source-delivered"');
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ content: CITED });
    expect(requests).toHaveLength(5);
    const budget = budgets[0];
    if (budget === undefined) throw new TypeError("Expected the actual synthesis budget");
    expect(budget.completed()).toBe(1);
    expect(budget.remaining()).toBe(1);
    expect(readPersistedActivityLog(stateDir)).toContain('"op":"gateway.retry.scheduled"');
  });

  // Codex review #16: a provider that refuses `stream_options` and then answers 503 is ridden out
  // as one logical synthesis attempt. The corrected shape is kept for the outage retry, so the
  // refused option is never sent again and the second synthesis call stays free.
  it.each([
    [
      "recovers after a stream_options rejection and an outage",
      [UNSUPPORTED_USAGE, TRANSIENT, CITED],
    ],
    ["keeps the second call after a compatibility-corrected answer", [UNSUPPORTED_USAGE, CITED]],
  ] as const)("%s under the outage window", async (_label, answers) => {
    const requests = installProvider(answers);
    const { deps, chatId } = configuredRuntime(0, undefined, undefined, 1024, 32768, 600_000);
    const budgets = observeActualSynthesisBudgets();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = { settled: false };
    const pending = handleGroundedAsk(route(chatId), deps).finally(() => {
      answer.settled = true;
    });
    while (!answer.settled) await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    const result = await pending;
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ content: CITED });
    expect(requests).toHaveLength(answers.length);
    expect(requests[0]).toContain("stream_options");
    for (const corrected of requests.slice(1)) expect(corrected).not.toContain("stream_options");
    const budget = budgets[0];
    if (budget === undefined) throw new TypeError("Expected the actual synthesis budget");
    expect(budget.completed()).toBe(1);
    expect(budget.remaining()).toBe(1);
  });

  // Codex review #8: an attempt reset after unmeasured output is retried as the same logical
  // synthesis attempt, so its reserved output leaves the logical grant. The citation repair is
  // gated on that logical output, not on the physical total the usage evidence keeps.
  it("repairs the citations of an answer recovered after an unmeasured reset", async () => {
    const requests = installProvider([UNMEASURED_PARTIAL_FAULT, UNCITED, CITED]);
    const { deps, chatId } = configuredRuntime(0, undefined, undefined, 1024, 32768, 600_000);
    const result = await handleGroundedAsk(route(chatId), deps);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ content: CITED });
    expect(requests).toHaveLength(3);
    const answer = result.body as GroundedAnswer;
    if (answer.groundingKind !== "connected-context")
      throw new TypeError("Expected folder grounding");
    // The physical totals stay in the usage evidence: the reset attempt's reservation is charged.
    const reset = requests[0];
    if (reset === undefined) throw new TypeError("Expected the reset attempt");
    expect(answer.contextPack.usage.modelOutputTokens).toBeGreaterThanOrEqual(
      requestedOutputTokens(reset),
    );
  });

  it("retains the default provider breaker for genuine dispatched provider failures", async () => {
    const provider = await compatibilityLoopback();
    try {
      provider.enableProviderFailure();
      const { deps, chatId } = configuredRuntime(0, provider.baseUrl);
      for (let index = 0; index < 5; index += 1)
        expect((await handleGroundedAsk(route(chatId), deps)).status).toBe(503);
      expect(provider.requests).toHaveLength(5);
      provider.enableHealthy();
      expect((await handleGroundedAsk(route(chatId), deps)).status).toBe(502);
      expect(provider.requests).toHaveLength(5);
      expect(readPersistedActivityLog(stateDir)).toContain("GATEWAY_CIRCUIT_OPEN");
    } finally {
      await provider.close();
    }
  });

  it.each([
    ["ordinary cited answer", [CITED], 1],
    ["ordinary follow-up", [MISSING, FOLLOW_UP], 2],
    ["ordinary marker repair", [UNCITED, CITED], 2],
  ] as const)("preserves the healthy %s control", async (_label, answers, count) => {
    const turn = await scriptedProviderTurn(answers);
    expect(turn.requests).toHaveLength(count);
    expect(turn.spendReservations).toBe(count);
    expect(turn.completedCount).toBe(count);
    expect(turn.report).toContain(`${String(count)} request(s)`);
  });

  it("counts a completed rejected repair while retaining the original answer", async () => {
    const turn = await scriptedProviderTurn([UNCITED, "Feature returns false [src/Feature.ts:1]."]);
    expect(turn.requests).toHaveLength(2);
    expect(turn.completedCount).toBe(2);
    expect(turn.report).toContain("2 request(s)");
  });

  it.each([
    ["adopted-window retry followed by unread declaration", [OVERFLOW, MISSING, FOLLOW_UP]],
    ["adopted-window retry followed by marker repair", [OVERFLOW, UNCITED, CITED]],
    ["unread declaration followed by an adopted-window retry", [MISSING, OVERFLOW, FOLLOW_UP]],
  ] as const)("never dispatches a third synthesis after %s", async (_label, answers) => {
    const turn = await scriptedProviderTurn(answers);
    expect(turn.records.some((record) => record.op === "gateway.context-window.retry")).toBe(true);
    expect(turn.spendReservations).toBe(turn.requests.length);
    expect(turn.requests.length).toBeLessThanOrEqual(2);
  });

  it("retains the actual configured transient retry healthy control", async () => {
    const turn = await scriptedProviderTurn([TRANSIENT, CITED], 1);
    expect(turn.requests).toHaveLength(2);
    expect(turn.spendReservations).toBe(2);
    expect(turn.records.some((record) => record.op === "gateway.retry.scheduled")).toBe(true);
    expect(turn.completedCount).toBe(1);
    expect(turn.report).toContain("1 request(s)");
  });

  it.each(["single", "plural"])(
    "retries two individually fitting large prompts without a cumulative input quota (%s)",
    async (sourceMode) => {
      const requests = installProvider([TRANSIENT, CITED]);
      const { deps, chatId } = configuredRuntime(1, undefined, undefined, 1024, 8193);
      if (sourceMode === "plural") connectPluralFolders(deps, chatId);
      const grants = modelWindowAwareBudget(deps, MODEL);
      const budgets = observeActualSynthesisBudgets();
      const spend = deps.gatewayConfig?.spendBudget;
      if (spend === undefined) throw new TypeError("Expected the real durable spend budget");
      const reserve = vi.spyOn(spend, "reserve");
      const result = await handleGroundedAsk(route(chatId, callerInputQuestion()), deps);
      const sentTokens = requests.map((body) =>
        countGatewayPromptTokens(JSON.parse(body) as GatewayPromptTokenInput),
      );
      expect(sentTokens[0]).toBeGreaterThan(grants.modelInputTokensMax / 2);
      expect(sentTokens.every((tokens) => tokens <= grants.modelInputTokensMax)).toBe(true);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ content: CITED });
      expect(requests).toHaveLength(2);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(budgets).toHaveLength(1);
      const budget = budgets[0];
      if (budget === undefined) throw new TypeError("Expected the actual synthesis budget");
      assertActualCallerInputPremise(deps, budget, requests, grants.modelInputTokensMax);
      const totalInput = sentTokens.reduce((total, tokens) => total + tokens, 0);
      expect(totalInput).toBeGreaterThan(grants.modelInputTokensMax);
      expect(requests.map(requestedOutputTokens)).toEqual([
        grants.modelOutputTokensMax,
        grants.modelOutputTokensMax,
      ]);
      const answer = result.body as GroundedAnswer;
      if (answer.groundingKind !== "connected-context")
        throw new TypeError("Expected folder grounding");
      if (sourceMode === "single")
        expect(answer.contextPack.usage.modelInputTokens).toBeLessThanOrEqual(
          answer.contextPack.budget.modelInputTokensMax,
        );
      else expect(answer.contextPack.usage.modelInputTokens).toBeGreaterThanOrEqual(totalInput);
      expect(answer.contextPack.usage.modelOutputTokens).toBe(1);
      expect(readPersistedActivityLog(stateDir)).toContain('"op":"gateway.retry.scheduled"');
    },
  );

  it("preserves unrelated buffered gateway recovery under the configured retry policy", async () => {
    const requests = installProvider([TRANSIENT, CITED]);
    const { deps } = configuredRuntime(1);
    const port = deps.modelPortFactory(MODEL);
    const budget = deps.gatewayConfig?.spendBudget;
    if (port === undefined || budget === undefined)
      throw new TypeError("Expected configured gateway");
    const reserve = vi.spyOn(budget, "reserve");
    const answer = await port.call(
      {
        modelId: MODEL,
        messages: [{ role: "user", content: "File: src/Feature.ts" }],
        stream: false,
        maxOutputTokens: 1024,
      },
      new AbortController().signal,
    );
    expect(answer.content).toBe(CITED);
    expect(requests).toHaveLength(2);
    expect(reserve).toHaveBeenCalledTimes(2);
  });

  it("retains the actual provider-reported discarded attempt usage in original turn accounting", async () => {
    const turn = await scriptedProviderTurn([PARTIAL_USAGE_FAULT, CITED], 1);
    expect(turn.requests).toHaveLength(2);
    expect(turn.spendReservations).toBe(2);
    const canonicalDispatchedTokens = turn.requests.reduce(
      (total, body) =>
        total + countGatewayPromptTokens(JSON.parse(body) as GatewayPromptTokenInput),
      0,
    );
    expect(turn.usage.modelInputTokens).toBeGreaterThanOrEqual(42);
    expect(turn.usage.modelInputTokens).toBeGreaterThanOrEqual(canonicalDispatchedTokens);
    expect(turn.usage.modelOutputTokens).toBe(8);
  });

  it("does not release an unknown failed-output reservation to admit an over-bound retry", async () => {
    const requests = installProvider([UNMEASURED_PARTIAL_FAULT, CITED]);
    const { deps, chatId } = configuredRuntime(1);
    const original = modelWindowAwareBudget(deps, MODEL);
    await handleGroundedAsk(route(chatId), deps);
    expect(requestedOutputTokens(requests[0] ?? "")).toBe(original.modelOutputTokensMax);
    const reservedOutputs = requests.reduce(
      (total, body) => total + requestedOutputTokens(body),
      0,
    );
    expect(reservedOutputs).toBeLessThanOrEqual(original.modelOutputTokensMax);
  });

  it.each([
    ["internal transient retry followed by unread declaration", [TRANSIENT, MISSING, FOLLOW_UP]],
    ["internal transient retry followed by marker repair", [TRANSIENT, UNCITED, CITED]],
    ["unread declaration followed by internal transient retry", [MISSING, TRANSIENT, FOLLOW_UP]],
  ] as const)("never dispatches a third synthesis after %s", async (_label, answers) => {
    const turn = await scriptedProviderTurn(answers, 1);
    expect(turn.records.some((record) => record.op === "gateway.retry.scheduled")).toBe(true);
    expect(turn.spendReservations).toBe(turn.requests.length);
    expect(turn.requests.length).toBeLessThanOrEqual(2);
  });

  it.each([UNSUPPORTED_USAGE, UNSUPPORTED_OUTPUT])(
    "preserves a healthy cited answer after the actual %s shape retry",
    async (rejection) => {
      const turn = await scriptedProviderTurn([rejection, CITED]);
      expect(turn.requests).toHaveLength(2);
      expect(turn.spendReservations).toBe(turn.requests.length);
      const sentTokens = turn.requests.reduce(
        (total, body) =>
          total + countGatewayPromptTokens(JSON.parse(body) as GatewayPromptTokenInput),
        0,
      );
      expect(turn.usage.modelInputTokens).toBeGreaterThanOrEqual(sentTokens);
      expect(turn.usage.modelOutputTokens).toBe(1);
      expect(turn.records.some((record) => record.op === "chat.request.compatibility-retry")).toBe(
        true,
      );
    },
  );

  it.each([
    ["optional usage fallback followed by marker repair", [UNSUPPORTED_USAGE, UNCITED, CITED]],
    ["output field fallback followed by marker repair", [UNSUPPORTED_OUTPUT, UNCITED, CITED]],
    [
      "optional usage fallback followed by unread declaration",
      [UNSUPPORTED_USAGE, MISSING, FOLLOW_UP],
    ],
    [
      "output field fallback followed by unread declaration",
      [UNSUPPORTED_OUTPUT, MISSING, FOLLOW_UP],
    ],
    ["two nested shape fallbacks", [UNSUPPORTED_USAGE, UNSUPPORTED_USAGE, CITED]],
    [
      "whole-body fallback followed by marker repair",
      [UNSUPPORTED_USAGE, UNSUPPORTED_USAGE, UNCITED, CITED],
    ],
    [
      "whole-body fallback followed by unread declaration",
      [UNSUPPORTED_USAGE, UNSUPPORTED_USAGE, MISSING, FOLLOW_UP],
    ],
  ] as const)("never dispatches a third synthesis after %s", async (_label, answers) => {
    const turn = await configuredProviderTurn(answers);
    expect(turn.records.some((record) => record.op === "chat.request.compatibility-retry")).toBe(
      true,
    );
    expect(turn.requests.length).toBeLessThanOrEqual(2);
    expect(turn.spendReservations).toBe(turn.requests.length);
    if (turn.result.status !== 200) {
      expect(turn.result.status).toBe(403);
      expect(turn.result.body).toMatchObject({
        error: { code: "GATEWAY_ATTEMPT_ADMISSION_DENIED" },
      });
    }
  });

  it("preserves unrelated buffered gateway compatibility recovery", async () => {
    const requests = installProvider([UNSUPPORTED_USAGE, UNSUPPORTED_USAGE, CITED]);
    const { deps } = configuredRuntime();
    const port = deps.modelPortFactory(MODEL);
    if (port === undefined) throw new TypeError("Expected configured gateway");
    const answer = await port.call(
      {
        modelId: MODEL,
        messages: [{ role: "user", content: "File: src/Feature.ts" }],
        stream: false,
        maxOutputTokens: 1024,
      },
      new AbortController().signal,
    );
    expect(answer.content).toBe(CITED);
    expect(requests).toHaveLength(3);
  });
});
