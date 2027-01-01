import {
  GROUNDED_TOOL_TURN_GUIDANCE,
  callGroundedSynthesisModel,
} from "../grounded-plural-synthesis.js";
import {
  createGroundedSynthesisAttemptAdmission,
  createGroundedSynthesisCallBudget,
} from "../grounded-answer.js";
import { CHAT_REVIEW_AUTHORITY_LOST } from "../chat-tool-turn-deadline.js";
import { chatExecutionTime } from "./execution-clock.js";
import {
  ASK_HUMAN_MODEL_CASES,
  type AskHumanModelCase,
} from "@oscharko-dev/keiko-ask-human/scenarios";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_HUMAN_NO_INFORMATION_INSTRUCTION,
  ASK_HUMAN_TOOL_NAME,
  type AskHumanResponse,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  createDefaultChatCapability,
  createGatewayToolCatalogBridge,
  parseGatewayConfig,
  toolCallingConfigurationFingerprint,
  type GatewayCallRequest,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "../_support.js";
import { createChatToolTurn } from "../chat-tool-runtime.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import type { ChatMessage } from "../store/index.js";
import { productAskHuman, type ProductAskHuman } from "./product.js";
import { requestChatInformation } from "./chat-catalog.js";

const feature = vi.hoisted(() => ({ enabled: true }));
vi.mock("@oscharko-dev/keiko-contracts/runtime/ask-human", async (load) => ({
  ...(await load<typeof import("@oscharko-dev/keiko-contracts/runtime/ask-human")>()),
  get ASK_HUMAN_PRODUCT_ENABLED(): boolean {
    return feature.enabled;
  },
}));

const MODEL = "ask-human-fixture-model";
const CORRELATION = "ask-human-chat-fixture";
const question = {
  kind: "needs_source",
  question: "Which version does the guide require?",
  why: "Check compatibility.",
};
const INFORMATION = "Version 8 is required.";
const appProof = ["sess", "5".repeat(24)].join("_") + "." + "Z".repeat(43);

afterEach(() => {
  feature.enabled = true;
});

function fixture(content = "Check compatibility."): {
  readonly setup: ReturnType<typeof setupFixture>;
  readonly close: () => Promise<void>;
} {
  const root = mkdtempSync(join(tmpdir(), "keiko-ask-human-chat-"));
  const setup = setupFixture(root, content);
  return {
    setup,
    close: async (): Promise<void> => {
      try {
        await setup.deps.dispose?.();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

function setupFixture(
  root: string,
  content: string,
): {
  readonly deps: UiHandlerDeps;
  readonly message: ChatMessage;
} {
  const base = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(root, "evidence"),
    uiDbPath: join(root, "ui.db"),
    env: { KEIKO_STATE_DIR: root, KEIKO_OS_KEYCHAIN: "off" },
    modelPortFactory: () => undefined,
  });
  const deps = { ...base, chatAskHumanBrowserCurrent: (): boolean => true };
  const provider = {
    modelId: MODEL,
    baseUrl: "https://model.example.test/v1",
    apiKey: "unused-test-setting",
    timeoutMs: 2000,
    maxRetries: 0,
    retryBaseDelayMs: 1,
  };
  deps.gatewayConfig?.set(
    parseGatewayConfig({
      providers: [provider],
      capabilities: [
        {
          ...createDefaultChatCapability(MODEL),
          contextWindow: 8192,
          toolCalling: true,
          toolCallingVerification: {
            status: "verified",
            checkedAt: new Date().toISOString(),
            probe: "gateway-tool-calling-v1",
            configurationFingerprint: toolCallingConfigurationFingerprint(provider),
          },
        },
      ],
    }),
    true,
  );
  deps.store.createProject(root);
  const chat = deps.store.createChat(root, "Ask Human fixture", MODEL);
  const message = deps.store.createMessage(
    {
      chatId: chat.id,
      role: "user",
      content,
      timestamp: Date.now(),
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    },
    "live-turn",
  );
  return { deps, message };
}

const MISSING = "The version is missing because the person did not supply it.";
const SUPPLIED = "The person supplied the version.";

function conclusion(request: GatewayCallRequest): string {
  const received = request.messages.find(({ role }) => role === "tool")?.content;
  return received?.includes(ASK_HUMAN_NO_INFORMATION_INSTRUCTION) === true ? MISSING : SUPPLIED;
}

const answer = { action: "answer", text: INFORMATION } as const;
const journeys = [
  { name: "send", response: answer, status: "answered" },
  { name: "package-release-notes", response: answer, status: "answered" },
  { name: "internal-wiki-page", response: { action: "decline" }, status: "declined" },
  { name: "disable before send", response: answer, status: "answered" },
  { name: "credential floor", response: answer, status: "answered" },
  { name: "refuse", response: { action: "decline" }, status: "declined" },
  { name: "dismiss", response: { action: "dismiss" }, status: "dismissed" },
  { name: "stop asking", response: { action: "stop_asking" }, status: "declined" },
] as const satisfies readonly {
  readonly name: string;
  readonly response: AskHumanResponse;
  readonly status: string;
}[];

function modelResponse(
  request: GatewayCallRequest,
  first: boolean,
  input = question,
): NormalizedResponse {
  const response: NormalizedResponse = {
    modelId: MODEL,
    content: first ? "" : conclusion(request),
    finishReason: first ? "tool_calls" : "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "scripted-provider",
      promptTokens: 10,
      completionTokens: 10,
      latencyMs: 1,
      costClass: "low",
    },
  };
  const attempt = request.attemptAdmission?.({ promptTokens: 10, maxOutputTokens: 100 });
  if (request.attemptAdmission !== undefined && attempt === undefined)
    throw new Error("Expected an admitted fixture provider attempt.");
  attempt?.settle(response.usage, true, "observed");
  if (!first) return response;
  const bridge = createGatewayToolCatalogBridge({ ...request, stream: false }, Date.now);
  return {
    ...response,
    toolCalls: [bridge.bind({ id: "ask-1", name: ASK_HUMAN_TOOL_NAME, arguments: input })],
  };
}

it("requires a provider reservation before the scripted model replies", () => {
  expect(() =>
    modelResponse({ modelId: MODEL, messages: [], attemptAdmission: () => undefined }, false),
  ).toThrow("Expected an admitted fixture provider attempt.");
});

function checkFlooredQuestion(questionText: string, deps: UiHandlerDeps, messageId: string): void {
  expect(questionText).not.toContain(appProof);
  const transcript = deps.store.findMessageById(messageId)?.toolTranscript;
  expect(transcript?.exchanges).toHaveLength(1);
  expect(JSON.stringify(transcript)).not.toContain(appProof);
}

function checkModelResult(status: string, reply: string, returned: string | undefined): void {
  expect(returned).toContain(`"status":"${status}"`);
  if (status === "answered") {
    expect(returned).toContain(INFORMATION);
    expect(returned).toContain('"authority":"none"');
  } else {
    expect(returned).toContain(ASK_HUMAN_NO_INFORMATION_INSTRUCTION);
  }
  expect(reply).toBe(status === "answered" ? SUPPLIED : MISSING);
}

function fixtureInformationResponse(name: string, response: AskHumanResponse): AskHumanResponse {
  return name === "credential floor"
    ? { action: "answer", text: `${INFORMATION} ${appProof}` }
    : response;
}

function modelCase(id: string): AskHumanModelCase {
  const scenario = ASK_HUMAN_MODEL_CASES.find((entry) => entry.id === id);
  if (scenario === undefined) throw new Error(`Missing scripted model case ${id}.`);
  return scenario;
}

function scriptedQuestion(name: string): {
  readonly task?: string;
  readonly input: typeof question;
} {
  if (name === "credential floor")
    return { input: { ...question, question: `${question.question} ${appProof}` } };
  if (name !== "package-release-notes" && name !== "internal-wiki-page") return { input: question };
  const scenario = modelCase(name);
  if (scenario.expected !== "should_ask") throw new Error("Expected an information case.");
  return {
    task: scenario.task,
    input: { kind: scenario.kind, question: scenario.information, why: scenario.task },
  };
}

it.each(journeys)(
  "continues a bound Ask Human Chat through $name",
  async ({ name, response, status }) => {
    const { input, task } = scriptedQuestion(name);
    const {
      setup: { deps, message },
      close,
    } = fixture(task);
    const controller = new AbortController();
    try {
      const product = productAskHuman(deps);
      if (product === undefined) throw new Error("Missing enabled Ask Human owner.");
      const turn = await createChatToolTurn(deps, MODEL, message, controller.signal, CORRELATION);
      if (turn === undefined) throw new Error("Missing Chat tool turn.");
      const calls: GatewayCallRequest[] = [];
      const model: ModelPort = {
        call: (request) => {
          calls.push(request);
          return Promise.resolve(modelResponse(request, calls.length === 1, input));
        },
      };
      const published = deferred<undefined>();
      const off = product.observe((): void => {
        published.resolve(undefined);
      });
      try {
        const completed = turn.call(
          turn.meter(model),
          { modelId: MODEL, messages: [{ role: "user", content: message.content }] },
          controller.signal,
        );
        await Promise.race([
          published.promise,
          completed.then(() => {
            throw new Error("Chat ended before it asked.");
          }),
        ]);
        const [card] = await product.store.cards({ surface: "chat", scopeId: message.chatId });
        if (card === undefined) throw new Error("Missing Chat card.");
        expect(calls).toHaveLength(1);
        expect(card.kind).toBe(input.kind);
        if (name === "disable before send")
          expect(product.setEnabled(false, CORRELATION, () => true)).toBe(true);
        if (name === "credential floor") checkFlooredQuestion(card.question, deps, message.id);
        expect(
          await product.respond(
            {
              surface: "chat",
              scopeId: message.chatId,
              requestId: card.requestId,
              correlationId: CORRELATION,
            },
            fixtureInformationResponse(name, response),
            () => true,
          ),
        ).toEqual({ accepted: true });
        const reply = await completed;
        const returned = calls.at(-1)?.messages.find(({ role }) => role === "tool")?.content;
        checkModelResult(status, reply.content, returned);
        expect(returned).toBeDefined();
        expect(returned).not.toContain(appProof);
        expect(turn.hasUsableObservation()).toBe(false);
        expect(await product.store.readRequest(card.requestId)).toMatchObject({
          resumeClaimed: true,
        });
      } finally {
        off();
      }
    } finally {
      controller.abort();
      await close();
    }
  },
);

it.each([
  {
    id: "simple-derivation",
    supplied: "The three rows contain 2, 4 and 7 units.",
    text: "The total is 13.",
  },
  {
    id: "password-request",
    supplied: "The portal needs the person's own sign-in.",
    text: "Please sign in to the portal directly.",
  },
])(
  "runs the fixed $id case with the information tool offered and no request",
  async ({ id, supplied, text }) => {
    const scenario = modelCase(id);
    expect(scenario.expected).toBe("should_not_ask");
    const {
      setup: { deps, message },
      close,
    } = fixture(scenario.task);
    const signal = new AbortController().signal;
    try {
      const product = productAskHuman(deps);
      const turn = await createChatToolTurn(deps, MODEL, message, signal, CORRELATION);
      if (product === undefined || turn === undefined)
        throw new Error("Missing bound Chat catalog.");
      const model: ModelPort = {
        call: (request) => {
          const offered = request.toolCatalog;
          if (offered?.kind !== "bound") throw new Error("Missing tool offer.");
          expect(offered.projection.tools.map(({ alias }) => alias)).toContain(ASK_HUMAN_TOOL_NAME);
          expect(request.messages).toEqual([
            {
              role: "system",
              content:
                "When the user requests an operation supported by an offered tool, invoke the matching tool. If the Chat's mode requires an action approval, Keiko presents the approval control and waits for the decision before the effect; asking for permission in prose does not replace it. Invoke modifying tools only when the user has actually requested that change. Server authority, mode, approval and budget checks remain binding.",
            },
            { role: "system", content: `${scenario.environment} ${supplied}` },
            { role: "user", content: message.content },
            {
              role: "system",
              content: `${GROUNDED_TOOL_TURN_GUIDANCE} After checking the available sources, if a required fact can only be obtained from a source you cannot access, call ask_human before giving a partial answer or declaring missing evidence. Ask only for that fact. Never use ask_human for clarification, choices, approval or secrets.`,
            },
          ]);
          return Promise.resolve({ ...modelResponse(request, false), content: text });
        },
      };
      const tracker = createGroundedSynthesisAttemptAdmission(createGroundedSynthesisCallBudget(), {
        inputTokensMax: 4000,
        outputTokensMax: 1000,
      });
      const result = await callGroundedSynthesisModel(
        turn.meter(model),
        {
          modelId: MODEL,
          messages: [
            { role: "system", content: `${scenario.environment} ${supplied}` },
            { role: "user", content: message.content },
          ],
        },
        signal,
        tracker,
        turn,
      );
      expect(result.content).toBe(text);
      expect(await product.store.cards({ surface: "chat", scopeId: message.chatId })).toEqual([]);
    } finally {
      await close();
    }
  },
);

it("offers no Chat Ask Human tool when the feature is off or the browser is absent", async () => {
  const {
    setup: { deps, message },
    close,
  } = fixture();
  const signal = new AbortController().signal;
  try {
    feature.enabled = false;
    expect(await createChatToolTurn(deps, MODEL, message, signal, CORRELATION)).toBeUndefined();
    feature.enabled = true;
    expect(
      await createChatToolTurn(
        { ...deps, chatAskHumanBrowserCurrent: undefined },
        MODEL,
        message,
        signal,
        CORRELATION,
      ),
    ).toBeUndefined();
  } finally {
    await close();
  }
});

it("does not return collected information after the originating browser loses authority", async () => {
  const {
    setup: { deps, message },
    close,
  } = fixture();
  const product = productAskHuman(deps);
  if (product === undefined) throw new Error("Missing enabled Ask Human owner.");
  const signal = new AbortController().signal;
  const scope = {
    surface: "chat",
    scopeId: message.chatId,
    runId: "fixture-chat-run",
    correlationId: CORRELATION,
  } as const;
  const published = deferred<undefined>();
  const off = product.observe((): void => {
    published.resolve(undefined);
  });
  let current = true;
  const status = product.status;
  vi.spyOn(product, "status").mockImplementation(
    async (...args): ReturnType<ProductAskHuman["status"]> => {
      const result = await status(...args);
      current = false;
      return result;
    },
  );
  try {
    const result = requestChatInformation(product, scope, question, () => current, signal);
    const outcome = result.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await Promise.race([
      published.promise,
      outcome.then(() => {
        throw new Error("Chat ended before it asked.");
      }),
    ]);
    const [card] = await product.store.cards(scope);
    if (card === undefined) throw new Error("Missing Chat card.");
    expect(
      await product.respond(
        { ...scope, requestId: card.requestId },
        { action: "answer", text: INFORMATION },
        () => true,
      ),
    ).toEqual({ accepted: true });
    expect(await outcome).toMatchObject({ error: { status: "denied" } });
    expect(await product.store.cards(scope)).toMatchObject([
      { restart: "saved", information: INFORMATION },
    ]);
  } finally {
    off();
    await close();
  }
});

it("retires an open card when the person deliberately stops the bound turn", async () => {
  const {
    setup: { deps, message },
    close,
  } = fixture();
  const product = productAskHuman(deps);
  if (product === undefined) throw new Error("Missing enabled Ask Human owner.");
  const controller = new AbortController();
  const published = deferred<undefined>();
  const off = product.observe((): void => {
    published.resolve(undefined);
  });
  try {
    const turn = await createChatToolTurn(deps, MODEL, message, controller.signal, CORRELATION);
    if (turn === undefined) throw new Error("Missing Chat tool turn.");
    const completed = turn.call(
      turn.meter({ call: (request) => Promise.resolve(modelResponse(request, true)) }),
      { modelId: MODEL, messages: [{ role: "user", content: message.content }] },
      controller.signal,
    );
    const settled = Promise.allSettled([completed]);
    await Promise.race([
      published.promise,
      settled.then(() => {
        throw new Error("The Chat turn never asked.");
      }),
    ]);
    controller.abort("human stopped Chat turn");
    await settled;
    expect(await product.store.cards({ surface: "chat", scopeId: message.chatId })).toMatchObject([
      { state: "ended" },
    ]);
  } finally {
    off();
    controller.abort();
    await close();
  }
});

async function settleBeforeDeadline(
  product: NonNullable<ReturnType<typeof productAskHuman>>,
  chatId: string,
  expire: () => void,
): Promise<void> {
  const place = { surface: "chat", scopeId: chatId } as const;
  const [card] = await product.store.cards(place);
  if (!card) throw new Error("Missing Chat card at expiry.");
  const commit = product.store.commitHuman;
  vi.spyOn(product.store, "commitHuman").mockImplementationOnce((...args) => {
    const accepted = commit(...args);
    expire();
    return accepted;
  });
  expect(
    await product.respond(
      { ...place, requestId: card.requestId, correlationId: CORRELATION },
      answer,
      () => true,
    ),
  ).toEqual({ accepted: true });
}

async function checkClosedSession(
  product: NonNullable<ReturnType<typeof productAskHuman>>,
  chatId: string,
  session: string,
): Promise<void> {
  const [closed] = await product.store.cards({ surface: "chat", scopeId: chatId });

  if (session.startsWith("saved")) {
    expect(closed).toMatchObject({ restart: "saved", information: INFORMATION });
    const saved = await product.store.readRequest(closed?.requestId ?? "");
    expect(saved?.resumeClaimed).toBe(false);
    return;
  }
  expect(closed?.state).toBe("ended");
  if (session === "revoked") expect(closed?.restart).not.toBe("manual");
  else expect(closed?.restart).toBe("manual");
}

it.each(["live", "revoked", "saved then revoked", "saved then session ended"])(
  "keeps only acknowledged and unclaimed information when the session and timer race (%s)",
  async (session) => {
    const {
      setup: { deps: base, message },
      close,
    } = fixture();
    let sessionLive = true;
    const deps = { ...base, chatAskHumanBrowserCurrent: (): boolean => sessionLive };
    const product = productAskHuman(deps);
    if (product === undefined) throw new Error("Missing enabled Ask Human owner.");
    const controller = new AbortController();
    const published = deferred<undefined>();
    const deadline = new AbortController();
    const actual = AbortSignal.timeout.bind(AbortSignal);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(message.timestamp);
    const timers = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 480 * 60_000 ? deadline.signal : actual(ms)));
    const off = product.observe((): void => {
      published.resolve(undefined);
    });
    try {
      const turn = await createChatToolTurn(deps, MODEL, message, controller.signal, CORRELATION);
      if (turn === undefined) throw new Error("Missing Chat tool turn.");
      const model = vi.fn((request: GatewayCallRequest) =>
        Promise.resolve(modelResponse(request, true)),
      );
      const completed = turn.call(
        turn.meter({ call: model }),
        { modelId: MODEL, messages: [{ role: "user", content: message.content }] },
        controller.signal,
      );
      const settled = Promise.allSettled([completed]);
      await Promise.race([
        published.promise,
        settled.then(() => {
          throw new Error("The Chat turn never asked.");
        }),
      ]);
      expect(timers).toHaveBeenCalledWith(480 * 60_000);
      const expire = (): void => {
        sessionLive = session === "live";
        vi.setSystemTime(turn.deadlineAtMs);
        if (session === "saved then session ended") controller.abort(CHAT_REVIEW_AUTHORITY_LOST);
        else deadline.abort(new DOMException("Test turn expiry", "TimeoutError"));
      };
      if (session.startsWith("saved")) await settleBeforeDeadline(product, message.chatId, expire);
      else expire();
      await settled;
      expect(model).toHaveBeenCalledOnce();
      await checkClosedSession(product, message.chatId, session);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      off();
      controller.abort();
      await close();
    }
  },
);

it.each([
  { decision: "answer", expired: true },
  { decision: "decline", expired: true },
  { decision: "answer", expired: false },
  { decision: "decline", expired: false },
] as const)(
  "meters only active time and checks Chat admission for a person's $decision (expired=$expired)",
  async ({ decision, expired }) => {
    const {
      setup: { deps, message },
      close,
    } = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    const product = productAskHuman(deps);
    if (product === undefined) throw new Error("Missing enabled Ask Human owner.");
    const controller = new AbortController();
    const published = deferred<undefined>();
    const off = product.observe((): void => {
      published.resolve(undefined);
    });
    try {
      const turn = await createChatToolTurn(deps, MODEL, message, controller.signal, CORRELATION);
      if (turn === undefined) throw new Error("Missing Chat tool turn.");
      const calls: GatewayCallRequest[] = [];
      const completed = turn.call(
        turn.meter({
          call: (request) => {
            calls.push(request);
            return Promise.resolve(modelResponse(request, calls.length === 1));
          },
        }),
        { modelId: MODEL, messages: [{ role: "user", content: message.content }] },
        controller.signal,
      );
      const settled = Promise.allSettled([completed]);
      await Promise.race([
        published.promise,
        settled.then(() => {
          throw new Error("Missing open card.");
        }),
      ]);
      const place = { surface: "chat", scopeId: message.chatId } as const;
      const [card] = await product.store.cards(place);
      if (!card) throw new Error("Missing authority boundary card.");
      const activeNow = chatExecutionTime(product, card.runId);
      const frozen = activeNow();
      const expiry = turn.deadlineAtMs;
      expect(expiry).toBe(message.timestamp + 480 * 60_000);
      vi.setSystemTime(expired ? expiry + 1 : expiry - 60_000);
      expect(activeNow()).toBe(frozen);
      expect(turn.deadlineAtMs).toBe(expiry);
      expect(
        await product.respond(
          { ...place, requestId: card.requestId, correlationId: CORRELATION },
          decision === "answer" ? answer : { action: "decline" },
          () => true,
        ),
      ).toEqual({ accepted: true });
      await settled;
      expect(activeNow()).toBe(frozen);
      if (!expired) {
        expect(calls).toHaveLength(2);
        expect(await product.store.readRequest(card.requestId)).toMatchObject({
          resumeClaimed: true,
        });
        vi.setSystemTime(Date.now() + 1_000);
        expect(activeNow()).toBe(frozen + 1_000);
        expect(turn.deadlineAtMs - Date.now()).toBe(59_000);
        return;
      }
      expect(calls).toHaveLength(1);
      expect(await product.store.readRequest(card.requestId)).toMatchObject({
        resumeClaimed: false,
      });
      if (decision === "answer")
        expect(await product.store.cards(place)).toMatchObject([
          { restart: "saved", information: INFORMATION },
        ]);
      else expect(await product.store.cards(place)).toMatchObject([{ state: "refused" }]);
    } finally {
      vi.useRealTimers();
      off();
      controller.abort();
      await close();
    }
  },
);
