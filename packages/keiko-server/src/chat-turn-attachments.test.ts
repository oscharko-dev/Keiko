// What a Chat turn's documents and images really did, through the real routes and the real sealed
// attachment store: the receipt names what the model was given (FU-1219-16.1), and another answer to
// the same question starts from the same documents and images (FU-1219-14.1).
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopChatSendResponse } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  DEFAULT_CONTEXT_PROFILE,
  deriveContextProfile,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type {
  GatewayCallRequest,
  GatewayConfig,
  ModelCapability,
  GatewayStreamChunk,
  NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { CallerDeadlineError } from "@oscharko-dev/keiko-security/errors/gateway";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  createConversationAttachmentStore,
  type ConversationAttachmentStore,
} from "./conversation-attachment-store.js";
import { buildCspHeader } from "./csp.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { UI_HOST } from "./server.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { startUiTestServer } from "./ui-test-server/_support.js";

const VISION = "vision-chat";
const TEXT_ONLY = "text-chat";
const IMAGE_ID = "d9428888-122b-4b3e-a23f-123456789abc";
const IMAGE = Buffer.from("synthetic image body", "utf8");
const IMAGE_SHA = createHash("sha256").update(IMAGE).digest("hex");
const HEADERS = { "Content-Type": "application/json", "X-Keiko-CSRF": "1" } as const;
const MINUTE = 60_000;

interface World {
  readonly tmp: string;
  readonly projectPath: string;
  readonly store: UiStore;
  readonly sent: GatewayCallRequest[];
  readonly diagnostics: ServerDiagnosticRecord[];
  /** What the model answers with instead, once set. */
  failure?: Error;
  readonly browser: ReturnType<typeof createPairedBrowserFixture>;
  readonly attachments: ConversationAttachmentStore;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  clock: number;
  server?: Server;
  base: string;
}

let world: World;

function config(): GatewayConfig {
  const capability = (id: string, supportsImageInput: boolean): ModelCapability => ({
    id,
    kind: "chat" as const,
    contextWindow: 64_000,
    maxOutputTokens: 4_096,
    toolCalling: false,
    structuredOutput: false,
    streaming: true,
    supportsImageInput,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "medium" as const,
    latencyClass: "standard" as const,
    throughputHint: "test",
    preferredUseCases: [],
    knownLimitations: [],
  });
  return {
    providers: [VISION, TEXT_ONLY].map((modelId) => ({
      modelId,
      baseUrl: "https://provider.example/v1",
      apiKey: "synthetic-key-value-1234567890",
      timeoutMs: 30_000,
      maxRetries: 0,
      retryBaseDelayMs: 500,
    })),
    circuitBreaker: { failureThreshold: 5, cooldownMs: 1_000, halfOpenProbes: 1 },
    capabilities: [capability(VISION, true), capability(TEXT_ONLY, false)],
  };
}

function model(): ModelPort {
  const answer = (request: GatewayCallRequest): NormalizedResponse => {
    if (world.failure !== undefined) throw world.failure;
    world.sent.push(request);
    return {
      modelId: request.modelId,
      content: `answer ${String(world.sent.length)}`,
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: "turn-attachments",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "medium",
      },
    };
  };
  return {
    // eslint-disable-next-line @typescript-eslint/require-await -- the port's call is async
    call: async (request) => answer(request),
    // eslint-disable-next-line @typescript-eslint/require-await -- the port's stream is async
    async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
      const response = answer(request);
      yield { type: "delta", token: response.content };
      yield { type: "done", response };
    },
  };
}

async function start(maxInputTokens = 1_000_000): Promise<void> {
  const deps: UiHandlerDeps = {
    config: config(),
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    contextProfile: deriveContextProfile({
      ...DEFAULT_CONTEXT_PROFILE,
      maxInputTokens,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    }),
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => model(),
    store: world.store,
    conversationAttachmentStore: world.attachments,
    codingAppSessionChannel: world.browser.channel,
    diagnostics: { record: (entry) => world.diagnostics.push(entry) },
  };
  const started = await startUiTestServer({
    staticRoot: world.tmp,
    csp: buildCspHeader([]),
    handlerDeps: deps,
  });
  world.server = started.server;
  world.base = `http://${UI_HOST}:${String(started.port)}`;
}

beforeEach(() => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "keiko-turn-attachments-")));
  const projectPath = join(tmp, "repo");
  mkdirSync(projectPath);
  const store = createInMemoryUiStore();
  store.createProject(projectPath, "repo");
  const log = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink: log, level: "debug" }));
  world = {
    tmp,
    projectPath,
    store,
    sent: [],
    diagnostics: [],
    browser: createPairedBrowserFixture(),
    log,
    clock: 1_000,
    base: "",
    attachments: createConversationAttachmentStore({
      runtimeStateDir: tmp,
      env: { KEIKO_CONVERSATION_ATTACHMENT_KEY: Buffer.alloc(32, 7).toString("base64") },
      now: () => world.clock,
    }),
  };
});

afterEach(async () => {
  const { server } = world;
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  resetServerLogger();
  world.store.close();
  rmSync(world.tmp, { recursive: true, force: true });
});

function post(path: string, body: object): Promise<Response> {
  return world.browser.fetch(`${world.base}/api/desktop/chat${path}`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
}

function imageIdentity(chatId: string): object {
  return {
    projectPath: world.projectPath,
    chatId,
    mimeType: "image/png",
    sizeBytes: IMAGE.length,
    sha256: IMAGE_SHA,
  };
}

async function uploadImage(chatId: string): Promise<string> {
  const uploaded = await post("/attachments", {
    ...imageIdentity(chatId),
    contentBase64: IMAGE.toString("base64"),
  });
  expect(uploaded.status).toBe(201);
  return ((await uploaded.json()) as { attachmentRef: string }).attachmentRef;
}

function document(id: string, text: string): object {
  return {
    id,
    displayName: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: text.length,
    extractedBytes: text.length,
    truncated: false,
    text,
  };
}

type SendRoute = "buffered" | "streamed";
const ROUTES: readonly SendRoute[] = ["buffered", "streamed"];

async function send(
  route: SendRoute,
  chatId: string,
  extras: object,
): Promise<DesktopChatSendResponse> {
  const response = await post(route === "buffered" ? "" : "/stream", {
    chatId,
    projectPath: world.projectPath,
    modelId: VISION,
    content: "What do they say?",
    clientTurnId: `turn-${chatId}`,
    ...extras,
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  if (route === "buffered") return JSON.parse(text) as DesktopChatSendResponse;
  const done = /event: done\ndata: (.+)\n/u.exec(text)?.[1];
  if (done === undefined) throw new Error("The stream ended without its done frame.");
  return JSON.parse(done) as DesktopChatSendResponse;
}

function regenerate(
  chatId: string,
  assistantMessageId: string,
  modelId = VISION,
): Promise<Response> {
  return post("/regenerate", {
    chatId,
    projectPath: world.projectPath,
    modelId,
    assistantMessageId,
  });
}

function imageDelivery(ref: string): object {
  return {
    attachmentIntent: "deliver-images-to-selected-model",
    attachments: [
      {
        id: IMAGE_ID,
        kind: "image",
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: IMAGE.length,
        attachmentRef: ref,
        sha256: IMAGE_SHA,
      },
    ],
  };
}

async function answeredImageTurn(
  route: SendRoute = "buffered",
): Promise<{ readonly chatId: string; readonly assistantId: string; readonly ref: string }> {
  const chatId = world.store.createChat(world.projectPath, "Images", VISION).id;
  const ref = await uploadImage(chatId);
  const sent = await send(route, chatId, imageDelivery(ref));
  expect(sent.attachmentDeliveries).toEqual([{ id: IMAGE_ID, status: "delivered" }]);
  const assistantId = sent.messages.at(-1)?.id;
  if (assistantId === undefined) throw new Error("The image turn has no answer.");
  // The composer lets go of its staged image as soon as the turn completed.
  const released = await post("/attachments/delete", {
    ...imageIdentity(chatId),
    attachmentRef: ref,
  });
  expect(released.status).toBe(204);
  return { chatId, assistantId, ref };
}

function errorCode(body: unknown): string | undefined {
  return (body as { error?: { code?: string } }).error?.code;
}

function receipt(id: string, status: "delivered" | "omitted"): Record<string, unknown> {
  return { id, displayName: `${id}.txt`, truncated: false, status };
}

describe("the receipt of a turn's documents", () => {
  it.each(ROUTES)("names the documents a tight %s prompt left out", async (route) => {
    await start(1_600);
    const chatId = world.store.createChat(world.projectPath, "Documents", VISION).id;
    const sent = await send(route, chatId, {
      documentContext: [
        document("small", "The small document fits."),
        document("large", "never-fits ".repeat(3_000)),
      ],
    });
    expect(world.sent).toHaveLength(1);
    const prompt = JSON.stringify(world.sent[0]?.messages);
    expect(prompt).toContain("The small document fits.");
    expect(prompt).not.toContain("never-fits");
    expect(sent.documentDeliveries).toEqual([
      receipt("small", "delivered"),
      receipt("large", "omitted"),
    ]);
    expect(world.log.events.find((event) => event.op === "chat.context.selected")).toMatchObject({
      extra: { documentCandidates: 2, documentsDelivered: 1 },
    });
  });

  it.each(ROUTES)("confirms every document a %s prompt carried", async (route) => {
    await start();
    const chatId = world.store.createChat(world.projectPath, "Documents", VISION).id;
    const documentContext = [document("one", "First."), document("two", "Second.")];
    const sent = await send(route, chatId, { documentContext });
    expect(sent.documentDeliveries).toEqual([
      receipt("one", "delivered"),
      receipt("two", "delivered"),
    ]);
  });

  it("makes no claim for a turn without documents or for a replayed one", async () => {
    await start();
    const plain = world.store.createChat(world.projectPath, "Plain", VISION).id;
    expect(await send("buffered", plain, {})).not.toHaveProperty("documentDeliveries");
    const chatId = world.store.createChat(world.projectPath, "Documents", VISION).id;
    const turn = { documentContext: [document("one", "First.")] };
    await send("buffered", chatId, turn);
    expect(await send("buffered", chatId, turn)).not.toHaveProperty("documentDeliveries");
    expect(world.sent).toHaveLength(2);
  });
});

describe("a question the model never answered", () => {
  it.each(ROUTES)("still lists the picture and the document of a %s turn", async (route) => {
    await start();
    const chatId = world.store.createChat(world.projectPath, "Failed", VISION).id;
    const ref = await uploadImage(chatId);
    world.failure = new Error("provider down");
    const response = await post(route === "buffered" ? "" : "/stream", {
      chatId,
      projectPath: world.projectPath,
      modelId: VISION,
      content: "What do they say?",
      clientTurnId: "failed-turn",
      documentContext: [document("spec", "The deadline is Friday.")],
      ...imageDelivery(ref),
    });
    await response.text();
    const listed = world.store.listMessages(chatId);
    expect(listed.map(({ role }) => role)).toEqual(["user"]);
    expect(JSON.stringify(listed[0])).toContain("spec.txt");
    expect(JSON.stringify(listed[0])).toContain("screen.png");
  });

  it("removes the question of a turn without an id when its picture cannot be noted", async () => {
    await start();
    const chatId = world.store.createChat(world.projectPath, "Refused", VISION).id;
    const ref = await uploadImage(chatId);
    vi.spyOn(world.store, "recordTurnImages").mockImplementation(() => {
      throw new Error("disk full");
    });
    const response = await post("", {
      chatId,
      projectPath: world.projectPath,
      modelId: VISION,
      content: "What do they say?",
      ...imageDelivery(ref),
    });
    expect(response.status).toBe(500);
    expect(world.store.listMessages(chatId)).toEqual([]);
  });

  it("leaves no half-admitted turn when the picture cannot be noted with it", async () => {
    await start();
    const chatId = world.store.createChat(world.projectPath, "Refused", VISION).id;
    const ref = await uploadImage(chatId);
    const record = vi.spyOn(world.store, "recordTurnImages").mockImplementation(() => {
      throw new Error("disk full");
    });
    const turn = {
      chatId,
      projectPath: world.projectPath,
      modelId: VISION,
      content: "What do they say?",
      clientTurnId: "refused-turn",
      ...imageDelivery(ref),
    };
    expect((await post("", turn)).status).toBe(500);
    expect(world.sent).toHaveLength(0);
    record.mockRestore();
    expect((await post("", turn)).status).toBe(200);
    expect(world.sent).toHaveLength(1);
  });

  it.each(["", "/stream"])(
    "notes its pictures under the request's correlation (%s)",
    async (path) => {
      await start();
      const chatId = world.store.createChat(world.projectPath, "Noted", VISION).id;
      const ref = await uploadImage(chatId);
      const record = vi.spyOn(world.store, "recordTurnImages");
      const response = await post(path, {
        chatId,
        projectPath: world.projectPath,
        modelId: VISION,
        content: "What do they say?",
        clientTurnId: "noted-turn",
        ...imageDelivery(ref),
      });
      await response.text();
      expect(record.mock.lastCall?.[2]).toBe(response.headers.get("x-keiko-correlation-id"));
      expect(record.mock.lastCall?.[2]).toEqual(expect.any(String));
    },
  );
});

describe("another answer to the same question", () => {
  it("is asked with the documents the question carried", async () => {
    await start();
    const chatId = world.store.createChat(world.projectPath, "Documents", VISION).id;
    const sent = await send("buffered", chatId, {
      documentContext: [document("spec", "The deadline is Friday.")],
    });
    const response = await regenerate(chatId, sent.messages.at(-1)?.id ?? "");
    expect(response.status).toBe(200);
    expect(world.sent).toHaveLength(2);
    expect(world.sent[1]?.messages.at(-1)?.content).toBe(world.sent[0]?.messages.at(-1)?.content);
    expect(world.sent[1]?.messages.at(-1)?.content).toContain("The deadline is Friday.");
    const body = (await response.json()) as DesktopChatSendResponse;
    expect(body.documentDeliveries).toEqual([receipt("spec", "delivered")]);
    expect(JSON.stringify(body)).not.toContain("The deadline is Friday.");
  });

  it.each(ROUTES)("is asked with the image of a %s turn, again and again", async (route) => {
    await start();
    const { chatId, assistantId } = await answeredImageTurn(route);
    const asked = world.sent[0]?.messages.at(-1)?.contentParts;
    expect(JSON.stringify(asked)).toContain(IMAGE.toString("base64"));
    for (const attempt of [1, 2]) {
      const response = await regenerate(chatId, assistantId);
      expect(response.status).toBe(200);
      expect(world.sent[attempt]?.messages.at(-1)?.contentParts).toEqual(asked);
      expect(await response.json()).toMatchObject({
        attachmentDeliveries: [{ id: IMAGE_ID, status: "delivered" }],
      });
    }
  });

  it("names a model that cannot read the image as the reason, not a lost image", async () => {
    await start();
    const { chatId, assistantId } = await answeredImageTurn();
    const response = await regenerate(chatId, assistantId, TEXT_ONLY);
    expect(response.status).toBe(400);
    expect(errorCode(await response.json())).toBe("CONVERSATION_UNSUPPORTED_MODALITY");
    expect(world.sent).toHaveLength(1);
    expect(
      world.log.events.find((event) => event.op === "chat.regeneration.rejected"),
    ).toMatchObject({ status: 400, extra: { reason: "attachments-unsupported" } });
  });

  it("keeps the answer when its image cannot be kept for another one, and reports why", async () => {
    vi.spyOn(world.attachments, "markDelivered").mockImplementation(() => {
      throw new Error("private vault detail");
    });
    await start();
    const { chatId, assistantId } = await answeredImageTurn();
    expect(world.store.findMessageById(assistantId)?.content).toBe("answer 1");
    expect(world.diagnostics).toMatchObject([
      { operation: "chat.turn.images.retain", source: "chat.turn-images" },
    ]);
    // The composer released the image as before, so only another answer needs it attached again.
    expect((await regenerate(chatId, assistantId)).status).toBe(409);
  });

  it("answers a turn whose caller's time ran out as temporarily unavailable", async () => {
    await start();
    const chatId = world.store.createChat(world.projectPath, "Slow", VISION).id;
    world.failure = new CallerDeadlineError("limit");
    const response = await post("", {
      chatId,
      projectPath: world.projectPath,
      modelId: VISION,
      content: "Hello",
      clientTurnId: "slow-turn",
    });
    expect(response.status).toBe(503);
    expect(errorCode(await response.json())).toBe("GATEWAY_CALLER_DEADLINE");
  });

  it("says that the image is gone instead of asking without it", async () => {
    await start();
    const { chatId, assistantId } = await answeredImageTurn();
    world.clock += 31 * MINUTE;
    const response = await regenerate(chatId, assistantId);
    expect(response.status).toBe(409);
    expect(errorCode(await response.json())).toBe("CONVERSATION_IMAGE_UNAVAILABLE");
    expect(world.sent).toHaveLength(1);
    expect(world.store.findMessageById(assistantId)?.content).toBe("answer 1");
    expect(
      world.log.events.find((event) => event.op === "chat.regeneration.rejected"),
    ).toMatchObject({ status: 409, extra: { reason: "attachments-unavailable" } });
  });

  it.each(ROUTES)("reads the images of a %s turn on that turn's own timeline", async (route) => {
    const resolve = vi.spyOn(world.attachments, "resolve");
    await start();
    const { chatId, assistantId } = await answeredImageTurn(route);
    expect((await regenerate(chatId, assistantId)).status).toBe(200);
    const readers = resolve.mock.calls.map(([, , correlationId]) => correlationId);
    const sentUnder = world.sent.map(({ logContext }) => logContext?.correlationId);
    expect(new Set(sentUnder).size).toBe(2);
    expect(readers).toEqual(sentUnder);
  });

  it("does not give another browser session the image", async () => {
    await start();
    const { chatId, assistantId } = await answeredImageTurn();
    const response = await world.browser.fetch(`${world.base}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: { ...HEADERS, Cookie: world.browser.mintCookie() },
      body: JSON.stringify({
        chatId,
        projectPath: world.projectPath,
        assistantMessageId: assistantId,
      }),
    });
    const refusal = await response.text();
    expect(errorCode(JSON.parse(refusal) as unknown)).toBe("CONVERSATION_IMAGE_UNAVAILABLE");
    // The image may still be there: the sentence names this cause as well as the age.
    expect(refusal).toContain("for the current browser connection only");
    expect(world.sent).toHaveLength(1);
  });

  it("keeps the image's reference and digest out of every browser projection", async () => {
    await start();
    const { chatId, ref } = await answeredImageTurn();
    const query = new URLSearchParams({ chatId, projectPath: world.projectPath });
    const listed = await world.browser.fetch(
      `${world.base}/api/chats/messages?${query.toString()}`,
    );
    const text = await listed.text();
    expect(listed.status).toBe(200);
    expect(text).toContain('"kind":"image"');
    expect(text).not.toContain(ref);
    expect(text).not.toContain(IMAGE_SHA);
  });
});
