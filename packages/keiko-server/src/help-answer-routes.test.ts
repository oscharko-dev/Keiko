import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  HELP_ANSWER_HISTORY_TURNS,
  HELP_QUESTION_MAX_CHARS,
  type HelpAnswerRequestWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  AuthenticationError,
  ProviderError,
  TimeoutError,
  type GatewayCallRequest,
  type GatewayConfig,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { buildRedactor } from "./index.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import {
  APP_SESSION_COOKIE_NAME,
  APP_SESSION_HELP_COOKIE_PATH,
} from "./coding-app-session/sessionCookie.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import type { RuntimeGatewayConfig, UiHandlerDeps } from "./deps.js";
import { handleHelpAnswer } from "./help-answer-routes.js";
import { API_ROUTES, type RouteContext, type RouteResult } from "./routes.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const CORRELATION_ID = "help-answer-test";
const ACTIVE = "active-chat";
const OTHER_ACTIVE = "other-active-chat";
const INACTIVE = "inactive-chat";

const QUESTION: HelpAnswerRequestWire = {
  topic: "files",
  uiLanguage: "en",
  guide: {
    title: "Work with files",
    lead: "Files shows one folder.",
    steps: [
      { title: "Choose a folder", body: "Press Open folder." },
      { title: "Delete a file", body: "Open the file's menu and choose Delete." },
    ],
    note: "Keiko never opens folders outside your choice.",
  },
  question: "How do I choose a folder?",
  history: [],
};

function capability(id: string): NonNullable<GatewayConfig["capabilities"]>[number] {
  return {
    id,
    kind: "chat",
    contextWindow: 64_000,
    maxOutputTokens: 4_000,
    toolCalling: true,
    structuredOutput: false,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    throughputHint: "local endpoint",
    costClass: "low",
    latencyClass: "standard",
    preferredUseCases: ["chat"],
    knownLimitations: [],
  };
}

const CONFIG: GatewayConfig = {
  providers: [ACTIVE, OTHER_ACTIVE, INACTIVE].map((modelId) => ({
    modelId,
    baseUrl: "https://provider.example/v1",
    apiKey: "test-config-secret-value-1234567890",
    timeoutMs: 30_000,
    maxRetries: 0,
    retryBaseDelayMs: 500,
  })),
  circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
  capabilities: [capability(ACTIVE), capability(OTHER_ACTIVE), capability(INACTIVE)],
};

/** A gateway configuration in which a person activated `activated` in Settings. */
function gatewayHolder(activated: readonly string[]): RuntimeGatewayConfig {
  const ready = new Set(activated);
  return {
    storagePath: "gateway.json",
    current: () => CONFIG,
    present: () => true,
    set: () => undefined,
    generation: () => 1,
    verification: () => UNVERIFIED_GATEWAY,
    recordVerification: () => undefined,
    verifiedCapability: (modelId) =>
      ready.has(modelId)
        ? {
            modelId,
            generation: 1,
            checkedAt: new Date().toISOString(),
            fields: { conversationReady: true },
          }
        : undefined,
    recordVerifiedCapability: (modelId, fields): void => {
      if (fields.conversationReady === false) ready.delete(modelId);
    },
    clearVerifiedCapability: (modelId) => ready.delete(modelId),
  };
}

function reply(content: string, overrides: Partial<NormalizedResponse> = {}): NormalizedResponse {
  return {
    modelId: ACTIVE,
    content,
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "request-1",
      promptTokens: 10,
      completionTokens: 5,
      latencyMs: 1,
      costClass: "low",
    },
    ...overrides,
  };
}

interface Asked {
  readonly result: RouteResult;
  readonly requests: readonly GatewayCallRequest[];
  readonly modelIds: readonly string[];
  readonly lines: readonly Record<string, unknown>[];
}

interface Setup {
  readonly activated?: readonly string[];
  readonly call?: ModelPort["call"];
  readonly paired?: boolean;
  readonly deps?: Partial<UiHandlerDeps>;
  readonly onContext?: (ctx: RouteContext) => void;
}

function requestWith(body: string, cookie: string | undefined): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  if (cookie !== undefined) req.headers.cookie = cookie;
  req.push(body);
  req.push(null);
  return req;
}

/** Asks through the real route; `body` is sent as it is when it is a string. */
async function ask(body: unknown, setup: Setup = {}): Promise<Asked> {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("pairing fixture failed");
  const sink = createBufferedServerLogSink();
  const requests: GatewayCallRequest[] = [];
  const modelIds: string[] = [];
  const answer =
    setup.call ??
    ((): Promise<NormalizedResponse> => Promise.resolve(reply("SOURCE: 1\nPress Open folder.")));
  const req = requestWith(
    typeof body === "string" ? body : JSON.stringify(body),
    setup.paired === false ? undefined : `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
  );
  const ctx: RouteContext = {
    req,
    res: new ServerResponse(req),
    params: {},
    url: new URL("http://localhost/api/desktop/help/answer"),
    correlationId: CORRELATION_ID,
  };
  setup.onContext?.(ctx);
  const result = await handleHelpAnswer(ctx, {
    config: undefined,
    configPresent: true,
    gatewayConfig: gatewayHolder(setup.activated ?? [ACTIVE, OTHER_ACTIVE]),
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: (modelId) => {
      modelIds.push(modelId);
      return {
        call: (request, signal): Promise<NormalizedResponse> => {
          requests.push(request);
          return answer(request, signal);
        },
      };
    },
    store: createInMemoryUiStore(),
    codingAppSessionChannel: channel,
    activityLog: sink,
    ...setup.deps,
  });
  const lines = sink.events
    .filter((event) => event.op === "help.answer.completed")
    .map((event) => {
      expectActivityLogProof(
        "help.answer.completed.emitted-line",
        formatActivityLogProofLine(event),
      );
      expect(event.correlationId).toBe(CORRELATION_ID);
      return { level: event.level, errorKind: event.errorKind, ...event.extra };
    });
  return { result, requests, modelIds, lines };
}

const answering =
  (content: string, overrides?: Partial<NormalizedResponse>): ModelPort["call"] =>
  () =>
    Promise.resolve(reply(content, overrides));

describe("POST /api/desktop/help/answer", () => {
  it("is registered as a route", () => {
    expect(
      API_ROUTES.some(
        (route) =>
          route.method === "POST" &&
          route.pattern === "/api/desktop/help/answer" &&
          route.handler === handleHelpAnswer,
      ),
    ).toBe(true);
  });

  it("lies under the path the browser sends the help session cookie to", () => {
    expect(
      API_ROUTES.find((route) => route.handler === handleHelpAnswer)?.pattern.startsWith(
        `${APP_SESSION_HELP_COOKIE_PATH}/`,
      ),
    ).toBe(true);
  });

  it("answers from the guide, names the step and logs one body-free line", async () => {
    const { result, requests, lines } = await ask(QUESTION);
    expect(result).toEqual({
      status: 200,
      body: { source: { kind: "step", step: 1 }, answer: "Press Open folder." },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.logContext).toEqual({ correlationId: CORRELATION_ID });
    expect(lines).toEqual([
      {
        level: "info",
        errorKind: undefined,
        outcome: "answered",
        helpTopic: "files",
        helpStepCount: 2,
        historyTurnCount: 0,
        sourceKind: "step",
        sourceStep: 1,
        completeness: "complete",
        loss: "none",
        durationMs: expect.any(Number) as number,
      },
    ]);
    const logged = JSON.stringify(lines);
    for (const text of [QUESTION.question, "Press Open folder", QUESTION.guide.title])
      expect(logged).not.toContain(text);
  });

  it("gives the model the guide, the question and this orb session's history, nothing else", async () => {
    const { requests } = await ask({
      ...QUESTION,
      history: [
        { question: "Is it safe?", source: { kind: "note" }, answer: "Yes." },
        { question: "Any themes?", source: { kind: "none" }, answer: "" },
      ],
    });
    const [system, ...turns] = requests[0]?.messages ?? [];
    expect(system?.role).toBe("system");
    for (const step of QUESTION.guide.steps) expect(system?.content).toContain(step.title);
    expect(system?.content).toContain("English");
    expect(turns).toEqual([
      { role: "user", content: "Is it safe?" },
      { role: "assistant", content: "SOURCE: note\nYes." },
      { role: "user", content: "Any themes?" },
      { role: "assistant", content: "SOURCE: none" },
      { role: "user", content: QUESTION.question },
    ]);
  });

  it("answers in the language of the interface", async () => {
    const { requests } = await ask({ ...QUESTION, uiLanguage: "de" });
    expect(requests[0]?.messages[0]?.content).toContain("German");
  });

  // ADR-0108: what a person says or types to the help is a question, never a command.
  it.each(["Delete the file report.txt.", "Öffne den Chat!", "Merke dir meinen Namen."])(
    "never acts on an instruction: %s",
    async (question) => {
      const touched: string[] = [];
      const guarded = <T extends object>(name: string, port: T): T =>
        new Proxy(port, {
          get: (target, key, receiver): unknown => {
            touched.push(`${name}.${String(key)}`);
            return Reflect.get(target, key, receiver);
          },
        });
      const { result, requests, lines } = await ask(
        { ...QUESTION, question },
        {
          call: answering("SOURCE: 2\nOpen the file's menu and choose Delete."),
          deps: {
            store: guarded("store", createInMemoryUiStore()),
            evidenceStore: guarded("evidence", {
              put: () => "",
              list: () => [],
              get: () => undefined,
              delete: () => undefined,
            }),
            registry: guarded("registry", createRunRegistry()),
          },
        },
      );
      // No tool is offered, no chat, workspace, run or evidence record is read or written.
      expect(requests).toHaveLength(1);
      expect(Object.keys(requests[0] ?? {}).sort()).toEqual([
        "logContext",
        "messages",
        "modelId",
        "stream",
      ]);
      expect(touched).toEqual([]);
      expect(result.body).toEqual({
        source: { kind: "step", step: 2 },
        answer: "Open the file's menu and choose Delete.",
      });
      expect(lines).toHaveLength(1);
    },
  );

  it("drops a tool call nobody offered together with its text", async () => {
    const { result, lines } = await ask(QUESTION, {
      call: answering("SOURCE: 1\nDone.", {
        toolCalls: [{ id: "call-1", name: "delete_file", arguments: {} }],
      }),
    });
    expect(result.status).toBe(502);
    expect(lines).toMatchObject([{ outcome: "unusable-answer", errorKind: "validation-failed" }]);
  });

  it("returns no text for a question the guide does not cover, whatever the model adds", async () => {
    const { result, lines } = await ask(QUESTION, {
      call: answering("SOURCE: none\nBut you can install a plugin from the shop."),
    });
    expect(result).toEqual({ status: 200, body: { source: { kind: "none" }, answer: "" } });
    expect(lines).toMatchObject([{ outcome: "not-covered", sourceKind: "none" }]);
  });

  it.each([
    ["Press Open folder.", {}],
    ["SOURCE: 7\nPress Open folder.", {}],
    ["SOURCE: 1", {}],
    ["", {}],
    ["SOURCE: 1\nPress Op", { finishReason: "length" as const }],
  ])("refuses a reply without a usable source: %j", async (content, overrides) => {
    const { result, lines } = await ask(QUESTION, { call: answering(content, overrides) });
    expect(result).toMatchObject({
      status: 502,
      body: { error: { code: "HELP_ANSWER_UNUSABLE", correlationId: CORRELATION_ID } },
    });
    expect(lines).toMatchObject([
      { level: "warn", outcome: "unusable-answer", errorKind: "validation-failed" },
    ]);
  });

  it("uses the model selected in Chat while it is active", async () => {
    expect((await ask({ ...QUESTION, modelId: OTHER_ACTIVE })).modelIds).toEqual([OTHER_ACTIVE]);
    expect((await ask({ ...QUESTION, modelId: INACTIVE })).modelIds).toEqual([ACTIVE]);
    expect((await ask({ ...QUESTION, modelId: "unknown" })).modelIds).toEqual([ACTIVE]);
  });

  it("calls no model and says so when no chat model is active", async () => {
    const { result, requests, lines } = await ask(QUESTION, { activated: [] });
    expect(result).toMatchObject({ body: { error: { code: "CONVERSATION_MODEL_NOT_READY" } } });
    expect(requests).toEqual([]);
    expect(lines).toMatchObject([{ outcome: "model-unavailable", errorKind: "unavailable" }]);
  });

  it("keeps a gateway failure's code and class", async () => {
    const { result, lines } = await ask(QUESTION, {
      call: () => Promise.reject(new AuthenticationError("bad key sk-secret-value")),
    });
    expect(result).toMatchObject({
      status: 401,
      body: { error: { code: "GATEWAY_AUTHENTICATION" } },
    });
    expect(JSON.stringify(result.body)).not.toContain("sk-secret-value");
    expect(lines).toMatchObject([{ outcome: "model-failed", errorKind: "permission-denied" }]);
  });

  it.each([
    [new ProviderError("down", 500), "internal"],
    [new TimeoutError("late"), "timeout"],
    [new Error("boom"), "internal"],
  ])("reports a failed model call: %s", async (error, errorKind) => {
    const { result, lines } = await ask(QUESTION, { call: () => Promise.reject(error) });
    expect(result.status).toBeGreaterThanOrEqual(502);
    expect(lines).toMatchObject([{ level: "warn", outcome: "model-failed", errorKind }]);
  });

  it("stops the model call when the orb closes", async () => {
    let context: RouteContext | undefined;
    let aborted = false;
    const { result, lines } = await ask(QUESTION, {
      onContext: (ctx) => {
        context = ctx;
      },
      call: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
          context?.res.emit("close");
        }),
    });
    expect(aborted).toBe(true);
    expect(result.status).toBe(499);
    expect(lines).toMatchObject([{ level: "info", outcome: "cancelled", errorKind: "cancelled" }]);
  });

  const turn = { question: "Why?", source: { kind: "guide" }, answer: "Because." };
  it.each([
    ["no JSON", "{"],
    ["no object", []],
    ["an unknown topic", { ...QUESTION, topic: "unknown" }],
    ["an unknown language", { ...QUESTION, uiLanguage: "fr" }],
    ["an empty question", { ...QUESTION, question: "  " }],
    [
      "a question over the bound",
      { ...QUESTION, question: "a".repeat(HELP_QUESTION_MAX_CHARS + 1) },
    ],
    ["a guide without steps", { ...QUESTION, guide: { ...QUESTION.guide, steps: [] } }],
    ["a step without text", { ...QUESTION, guide: { ...QUESTION.guide, steps: [{ title: "A" }] } }],
    ["a guide without a note", { ...QUESTION, guide: { ...QUESTION.guide, note: "" } }],
    ["no history", { ...QUESTION, history: undefined }],
    [
      "more history than one orb session keeps",
      { ...QUESTION, history: Array.from({ length: HELP_ANSWER_HISTORY_TURNS + 1 }, () => turn) },
    ],
    [
      "a source the guide does not have",
      { ...QUESTION, history: [{ ...turn, source: { kind: "step", step: 3 } }] },
    ],
    ["an empty model id", { ...QUESTION, modelId: "" }],
    ["a body over the bound", { ...QUESTION, padding: "x".repeat(300 * 1024) }],
  ])("refuses %s before any model call", async (_name, body) => {
    const { result, requests, lines } = await ask(body);
    expect(result).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
    expect(requests).toEqual([]);
    expect(lines).toMatchObject([{ outcome: "invalid-request", errorKind: "invalid-request" }]);
  });

  it("is unavailable without the app session", async () => {
    const { result, requests, lines } = await ask(QUESTION, { paired: false });
    expect(result.status).toBe(404);
    expect(requests).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("projects the answer under the deployment's content policy", async () => {
    const { result } = await ask(QUESTION, {
      call: answering(`SOURCE: 1\nUse sk-ant-api03-${"Q".repeat(40)}.`),
    });
    expect(JSON.stringify(result.body)).not.toContain("Q".repeat(40));
  });
});
