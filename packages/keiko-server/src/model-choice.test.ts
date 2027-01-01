import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_CHOICE_FILES } from "./model-choice.js";
import type { Chat, CodingModelChoiceWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  handleGetCodingModelChoice,
  handlePutCodingModelChoice,
  rememberChatModelChoice,
  savedChatModelChoice,
} from "./model-choice-handlers.js";
import type { GatewayStreamChunk, NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import {
  commitChatAfterTurn,
  handleCreateDesktopChat,
  handleRegenerateDesktopChat,
  handleSendDesktopChat,
} from "./chat-handlers.js";
import { handleSendDesktopChatStream } from "./chat-stream-handlers.js";
import { handleUpdateChat } from "./store-handlers.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "./deps.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { RouteContext } from "./routes.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";

// #4849, owner decision 2026-12-18: the Coding Workbench's model choice survives a restart, another
// browser and another port, because the server keeps it. A restart is two compositions over the
// same state directory; a browser change is simply a request without any browser state.
const env = {
  KEIKO_MODEL_CHAT_A_API_KEY: "sk-test-choice-credential",
  KEIKO_MODEL_CHAT_A_BASE_URL: "http://127.0.0.1:41998/v1",
  KEIKO_MODEL_CHAT_B_API_KEY: "sk-test-choice-credential-b",
  KEIKO_MODEL_CHAT_B_BASE_URL: "http://127.0.0.1:41997/v1",
};

const onlyA = {
  KEIKO_MODEL_CHAT_A_API_KEY: env.KEIKO_MODEL_CHAT_A_API_KEY,
  KEIKO_MODEL_CHAT_A_BASE_URL: env.KEIKO_MODEL_CHAT_A_BASE_URL,
};

function context(method: string, body?: unknown): RouteContext {
  const req = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
  ) as unknown as IncomingMessage;
  Object.assign(req, { method, headers: { "content-type": "application/json" } });
  return {
    req,
    res: new EventEmitter() as unknown as RouteContext["res"],
    params: {},
    url: new URL("http://127.0.0.1/api/coding-workbench/model-choice"),
    correlationId: "corr-model-choice",
  };
}

describe("the coding model choice across restarts and browsers (#4849)", () => {
  let root: string;
  let dir: string;
  const compositions: UiHandlerDeps[] = [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-model-choice-")));
    dir = join(root, "data");
    mkdirSync(dir);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("no request expected"))),
    );
  });
  afterEach(async () => {
    for (const deps of compositions.splice(0)) await deps.dispose?.();
    vi.unstubAllGlobals();
    resetServerLogger();
    rmSync(root, { recursive: true, force: true });
  });

  function start(environment: Record<string, string> = env): UiHandlerDeps {
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      env: { ...environment, KEIKO_MEMORY_DIR: join(dir, "memory") },
      uiDbPath: join(dir, "ui.db"),
      evidenceDir: join(dir, "evidence"),
    });
    compositions.push(deps);
    return deps;
  }

  async function restart(
    deps: UiHandlerDeps,
    environment?: Record<string, string>,
  ): Promise<UiHandlerDeps> {
    compositions.splice(compositions.indexOf(deps), 1);
    await deps.dispose?.();
    return start(environment);
  }

  function choiceOf(deps: UiHandlerDeps): unknown {
    return (handleGetCodingModelChoice(context("GET"), deps).body as { modelId: unknown }).modelId;
  }

  it("has no choice on a first start, keeps a pick across a restart, and names no model on disk", async () => {
    const first = start();
    expect(choiceOf(first)).toBeNull();
    const saved = await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), first);
    expect(saved).toMatchObject({ status: 200, body: { modelId: "chat-b" } });
    const second = await restart(first);
    expect(choiceOf(second)).toBe("chat-b");
    const record = readFileSync(join(dir, MODEL_CHOICE_FILES["coding-workbench"]), "utf8");
    expect(record).not.toContain("chat-b");
    expect(record).not.toContain("127.0.0.1");
  });

  it.skipIf(process.platform === "win32")("keeps both choice records private", async () => {
    const deps = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), deps);
    rememberChatModelChoice(deps, "chat-a", "corr-model-choice");
    for (const name of Object.values(MODEL_CHOICE_FILES)) {
      expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    }
  });

  it("says that the model of a choice left the configuration and names it again on its return", async () => {
    const first = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), first);
    const { choiceId } = handleGetCodingModelChoice(context("GET"), first)
      .body as CodingModelChoiceWire;
    expect(choiceId).toMatch(/^[0-9a-f]{64}$/u);
    const without = await restart(first, onlyA);
    // Gone is not "none": the page asks the person instead of electing a default.
    const removed: CodingModelChoiceWire = { modelId: null, removed: true, choiceId };
    expect(handleGetCodingModelChoice(context("GET"), without).body).toEqual(removed);
    const back = handleGetCodingModelChoice(context("GET"), await restart(without)).body;
    expect(back).toEqual({ modelId: "chat-b", choiceId });
  });

  it("has no choice once the UI database, and with it the installation, is a new one", async () => {
    const first = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), first);
    compositions.splice(compositions.indexOf(first), 1);
    await first.dispose?.();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(dir, `ui.db${suffix}`), { force: true });
    expect(handleGetCodingModelChoice(context("GET"), start()).body).toEqual({ modelId: null });
  });

  it("still counts a record that names no installation", async () => {
    const first = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), first);
    const file = join(dir, MODEL_CHOICE_FILES["coding-workbench"]);
    const { installationDigest, ...older } = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    expect(installationDigest).toMatch(/^[0-9a-f]{64}$/u);
    writeFileSync(file, JSON.stringify(older), { mode: 0o600 });
    expect(choiceOf(await restart(first))).toBe("chat-b");
  });

  it("returns unavailable when there is no installation identity to bind the pick to", async () => {
    const deps = start();
    const store = { ...deps.store, browserApprovals: undefined };
    const put = await handlePutCodingModelChoice(context("PUT", { modelId: "chat-a" }), {
      ...deps,
      store,
    });
    expect(put).toMatchObject({ status: 503, body: { error: { code: "UNAVAILABLE" } } });
  });

  it("returns record failed when the configured pick cannot be written", async () => {
    const deps = start();
    mkdirSync(join(dir, MODEL_CHOICE_FILES["coding-workbench"], "in-the-way"), { recursive: true });
    const put = await handlePutCodingModelChoice(context("PUT", { modelId: "chat-a" }), deps);
    expect(put).toMatchObject({ status: 500, body: { error: { code: "RECORD_FAILED" } } });
  });

  it("does not call the choice none while the installation identity cannot be read", async () => {
    const deps = start();
    activate(deps, "chat-a", "chat-b");
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), deps);
    await newChatModel(deps, "chat-b");
    const approvals = deps.store.browserApprovals;
    if (approvals === undefined) throw new TypeError("Expected the store's identity.");
    const identity = vi.spyOn(approvals, "installationId").mockImplementation(() => {
      throw new Error("database is locked");
    });
    expect(handleGetCodingModelChoice(context("GET"), deps).status).toBe(503);
    const put = await handlePutCodingModelChoice(context("PUT", { modelId: "chat-a" }), deps);
    expect(put.status).toBe(500);
    expect(await newChatModel(deps)).toBe("chat-a");
    identity.mockRestore();
    // The default that stood in for the unread choice does not replace it.
    rememberChatModelChoice(deps, "chat-a", "corr-turn");
    expect(await newChatModel(deps)).toBe("chat-b");
    expect(choiceOf(deps)).toBe("chat-b");
  });

  it("refuses a model that is not configured and a malformed request", async () => {
    const deps = start();
    const unknown = await handlePutCodingModelChoice(context("PUT", { modelId: "chat-z" }), deps);
    expect(unknown.status).toBe(404);
    for (const body of [{}, { modelId: "" }, { modelId: 7 }, { modelId: "m".repeat(10_000) }]) {
      const refused = await handlePutCodingModelChoice(context("PUT", body), deps);
      expect([400, 413]).toContain(refused.status);
    }
    expect(choiceOf(deps)).toBeNull();
  });

  it("reads an unreadable record as no choice", () => {
    const deps = start();
    writeFileSync(join(dir, MODEL_CHOICE_FILES["coding-workbench"]), "{not json", { mode: 0o600 });
    expect(choiceOf(deps)).toBeNull();
  });

  it("records every read and write as a registered, body-free activity line", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-a" }), deps);
    expect(choiceOf(deps)).toBe("chat-a");
    const lines = sink.events.filter((event) => event.op === "gateway.model-choice.persistence");
    expect(
      lines.map((line) => [line.extra?.surface, line.extra?.action, line.extra?.outcome]),
    ).toEqual([
      ["coding-workbench", "write", "saved"],
      ["coding-workbench", "read", "restored"],
    ]);
    expect(lines.every((line) => line.correlationId === "corr-model-choice")).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("chat-a");
    const restored = lines[1];
    if (restored === undefined) throw new TypeError("No read line was recorded");
    expectActivityLogProof(
      "gateway.model-choice.persistence.line",
      formatActivityLogProofLine(restored),
    );
  });
  function activate(deps: UiHandlerDeps, ...models: string[]): void {
    const holder = deps.gatewayConfig;
    if (holder === undefined) throw new TypeError("Expected the gateway holder.");
    for (const model of models)
      holder.recordVerifiedCapability(
        model,
        { conversationReady: true },
        new Date().toISOString(),
        holder.generation(),
      );
  }

  async function newChatModel(deps: UiHandlerDeps, modelId?: string): Promise<unknown> {
    return (await newChat(deps, modelId === undefined ? {} : { modelId })).selectedModel;
  }

  async function newChat(deps: UiHandlerDeps, body: object): Promise<Chat> {
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const created = await handleCreateDesktopChat(context("POST", body), deps);
      expect(created.status).toBe(201);
      return (created.body as { chat: Chat }).chat;
    } finally {
      cwd.mockRestore();
    }
  }

  it("reads the saved choice once when creation rejects the elected fallback", async () => {
    const deps = start();
    const holder = deps.gatewayConfig;
    const config = holder?.current();
    if (holder === undefined || config === undefined) throw new TypeError("No configuration.");
    holder.set({ ...config, providers: [] }, true, "corr-empty");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    expect(await handleCreateDesktopChat(context("POST", {}), deps)).toMatchObject({ status: 400 });
    const lines = sink.events.filter((line) => line.correlationId === "corr-model-choice");
    expect(
      lines.filter(
        (line) => line.op === "gateway.model-choice.persistence" && line.extra?.action === "read",
      ),
    ).toHaveLength(1);
    expect(lines.filter((line) => line.op === "chat.creation.rejected")).toHaveLength(1);
  });

  it("starts a new Chat after a restart with the chat model the person picked last", async () => {
    const first = start();
    activate(first, "chat-a", "chat-b");
    const elected = await newChatModel(first);
    const other = elected === "chat-a" ? "chat-b" : "chat-a";
    expect(await newChatModel(first, other)).toBe(other);
    // A restart is a fresh browser too: nothing but the server carries the pick.
    const second = await restart(first);
    expect(await newChatModel(second)).toBe(other);
    const record = readFileSync(join(dir, MODEL_CHOICE_FILES.chat), "utf8");
    expect(record).not.toContain(other);
  });

  function answerTurn(deps: UiHandlerDeps, chat: Chat, modelId: string): void {
    const turn = { chatId: chat.id, content: "Hello", modelId };
    commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], modelId);
  }

  async function pickInChat(deps: UiHandlerDeps, chat: Chat, modelId: string): Promise<void> {
    const request = context("PATCH", { selectedModel: modelId });
    request.url.searchParams.set("id", chat.id);
    expect((await handleUpdateChat(request, deps)).status).toBe(200);
  }

  // The person chose chat-b, which then left the configuration.
  async function withoutChosenModel(): Promise<UiHandlerDeps> {
    const first = start();
    activate(first, "chat-a", "chat-b");
    expect(await newChatModel(first, "chat-b")).toBe("chat-b");
    const without = await restart(first, onlyA);
    activate(without, "chat-a");
    return without;
  }

  // A model that left has to be activated again after its return.
  async function modelOnceConfiguredAgain(deps: UiHandlerDeps): Promise<unknown> {
    const back = await restart(deps);
    activate(back, "chat-a", "chat-b");
    return newChatModel(back);
  }

  describe("while the chosen chat model is not configured", () => {
    it("keeps the choice when Chats go on with the default that stands in for it", async () => {
      const without = await withoutChosenModel();
      const chat = await newChat(without, {});
      expect(chat.selectedModel).toBe("chat-a");
      answerTurn(without, chat, "chat-a");
      await newChat(without, { modelId: "chat-a", modelCarriedOver: true });
      // A further start knows nothing of that Chat; its next turn is no pick either.
      const again = await restart(without, onlyA);
      answerTurn(again, chat, "chat-a");
      expect(await modelOnceConfiguredAgain(again)).toBe("chat-b");
    });

    it("keeps the choice when the model leaves in a running server", async () => {
      const deps = start();
      activate(deps, "chat-a", "chat-b");
      const chat = await newChat(deps, { modelId: "chat-b" });
      const holder = deps.gatewayConfig;
      const config = holder?.current();
      if (holder === undefined || config === undefined) throw new TypeError("No configuration.");
      const providers = config.providers.filter(({ modelId }) => modelId !== "chat-b");
      holder.set({ ...config, providers }, true, "corr-left");
      answerTurn(deps, chat, "chat-a");
      expect(await modelOnceConfiguredAgain(deps)).toBe("chat-b");
    });

    it("remembers a pick, also of the stand-in itself, wherever the next Chat starts", async () => {
      const without = await withoutChosenModel();
      const chat = await newChat(without, {});
      await pickInChat(without, chat, "chat-a");
      // Another window carries the open Chat's model over; that is no pick of its own.
      await newChat(without, { modelId: "chat-a", modelCarriedOver: true });
      expect(await modelOnceConfiguredAgain(without)).toBe("chat-a");
    });
  });

  describe("while an answer is running", () => {
    const answered: NormalizedResponse = {
      modelId: "chat-a",
      content: "Hello back",
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: "req-1",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "low",
      },
    };

    // The model answers only after `meanwhile`, as a person acts while an answer is on its way.
    function answering(deps: UiHandlerDeps, meanwhile: () => Promise<void>): UiHandlerDeps {
      return {
        ...deps,
        modelPortFactory: () => ({
          call: async (): Promise<NormalizedResponse> => {
            await meanwhile();
            return answered;
          },
          callStream: async function* (): AsyncGenerator<GatewayStreamChunk> {
            await meanwhile();
            yield { type: "delta" as const, token: answered.content };
            yield { type: "done" as const, response: answered };
          },
        }),
      };
    }

    function sent(chat: Chat, more: object = {}): RouteContext {
      const request = context("POST", {
        chatId: chat.id,
        projectPath: chat.projectPath,
        content: "Hello",
        modelId: "chat-a",
        ...more,
      });
      const res = Object.assign(new EventEmitter(), {
        writeHead: () => res,
        write: () => true,
        end: () => res,
      });
      return { ...request, res: res as unknown as ServerResponse };
    }

    const nothing = (): Promise<void> => Promise.resolve();
    const answer = async (deps: UiHandlerDeps, chat: Chat): Promise<void> => {
      expect(await handleSendDesktopChat(sent(chat), deps)).toMatchObject({ status: 200 });
    };
    const turns: Record<string, (deps: UiHandlerDeps, chat: Chat) => Promise<unknown>> = {
      "an answer": answer,
      "a streamed answer": (deps, chat) => handleSendDesktopChatStream(sent(chat), deps),
      "a regenerated answer": async (deps, chat) => {
        const assistantMessageId = deps.store.listMessages(chat.id).at(-1)?.id;
        const again = sent(chat, { assistantMessageId });
        expect(await handleRegenerateDesktopChat(again, deps)).toMatchObject({ status: 200 });
      },
    };

    it.each(
      Object.keys(turns).flatMap((turn) => [
        { turn, where: "in the same Chat" },
        { turn, where: "in another Chat" },
      ]),
    )("keeps a pick made $where during $turn", async ({ turn, where }) => {
      const deps = start();
      activate(deps, "chat-a", "chat-b");
      const chat = await newChat(deps, { modelId: "chat-a" });
      const other = await newChat(deps, { modelId: "chat-a" });
      await answer(answering(deps, nothing), chat);
      const messages = deps.store.listMessages(chat.id).length;
      const pick = (): Promise<void> =>
        pickInChat(deps, where === "in the same Chat" ? chat : other, "chat-b");
      await turns[turn]?.(answering(deps, pick), chat);
      expect(deps.store.listMessages(chat.id).length).toBeGreaterThanOrEqual(messages);
      expect(deps.store.listMessages(chat.id).at(-1)?.content).toBe("Hello back");
      expect(await newChatModel(await restart(deps))).toBe("chat-b");
    });

    it("saves a pick whose write failed with the answer of a turn that already ran with it", async () => {
      const deps = start();
      activate(deps, "chat-a", "chat-b");
      const chat = await newChat(deps, { modelId: "chat-a" });
      const other = await newChat(deps, { modelId: "chat-a" });
      await pickInChat(deps, other, "chat-b");
      const file = join(dir, MODEL_CHOICE_FILES.chat);
      const withB = readFileSync(file, "utf8");
      // The turn runs with chat-a; meanwhile the person picks chat-a, and its record cannot be
      // written because a folder stands in its place.
      const pick = async (): Promise<void> => {
        rmSync(file);
        mkdirSync(join(file, "in-the-way"), { recursive: true });
        await pickInChat(deps, other, "chat-a");
        rmSync(file, { recursive: true });
        writeFileSync(file, withB);
      };
      await answer(answering(deps, pick), chat);
      expect(await newChatModel(await restart(deps))).toBe("chat-a");
    });

    it("keeps the previous pick when the model fails before answering", async () => {
      const deps = start();
      activate(deps, "chat-a", "chat-b");
      const chat = await newChat(deps, { modelId: "chat-a" });
      await pickInChat(deps, await newChat(deps, { modelId: "chat-a" }), "chat-b");
      const failing = answering(deps, () => Promise.reject(new Error("model unavailable")));

      await expect(handleSendDesktopChat(sent(chat), failing)).rejects.toThrow("model unavailable");
      expect(await newChatModel(await restart(deps))).toBe("chat-b");
    });

    it.each(Object.entries(turns))(
      "remembers the non-default model sent after a pick for %s",
      async (_kind, send) => {
        const deps = start();
        activate(deps, "chat-a", "chat-b");
        const chat = await newChat(deps, { modelId: "chat-a" });
        await answer(answering(deps, nothing), chat);
        await pickInChat(deps, await newChat(deps, { modelId: "chat-a" }), "chat-b");
        expect(await newChatModel(deps)).toBe("chat-b");

        await send(answering(deps, nothing), chat);
        expect(savedChatModelChoice(deps, "corr-turn")).toBe("chat-a");
        expect(await newChatModel(await restart(deps))).toBe("chat-a");
      },
    );
  });

  it("keeps the choice when a Chat goes on with the default while its model is not ready", async () => {
    const deps = start();
    activate(deps, "chat-a", "chat-b");
    await newChatModel(deps, "chat-b");
    deps.gatewayConfig?.clearVerifiedCapability("chat-b", deps.gatewayConfig.generation(), {
      cause: "deactivated",
      correlationId: "corr-deactivate",
    });
    const chat = await newChat(deps, {});
    expect(chat.selectedModel).toBe("chat-a");
    answerTurn(deps, chat, "chat-a");
    activate(deps, "chat-b");
    expect(await newChatModel(deps)).toBe("chat-b");
  });

  it("elects the default for a new Chat when the picked chat model is no longer activated", async () => {
    const first = start();
    activate(first, "chat-a", "chat-b");
    const elected = await newChatModel(first);
    const other = elected === "chat-a" ? "chat-b" : "chat-a";
    await newChatModel(first, other);
    const second = await restart(first);
    second.gatewayConfig?.clearVerifiedCapability(other, second.gatewayConfig.generation(), {
      cause: "deactivated",
      correlationId: "corr-deactivate",
    });
    expect(await newChatModel(second)).toBe(elected);
  });

  it("never lets a remembered special-purpose model capture the default of a new Chat", async () => {
    const withOcr = {
      ...env,
      KEIKO_MODEL_DOTSOCR_API_KEY: "sk-test-choice-credential-ocr",
      KEIKO_MODEL_DOTSOCR_BASE_URL: "http://127.0.0.1:41996/v1",
    };
    const first = start(withOcr);
    activate(first, "chat-a", "chat-b", "dotsocr");
    const elected = await newChatModel(first);
    expect(elected).not.toBe("dotsocr");
    // An explicit OCR Chat is honoured for that Chat but never becomes the general default.
    expect(await newChatModel(first, "dotsocr")).toBe("dotsocr");
    const second = await restart(first, withOcr);
    activate(second, "chat-a", "chat-b", "dotsocr");
    expect(await newChatModel(second)).toBe(elected);
  });

  it("keeps the general chat pick when the person opens a special-purpose Chat", async () => {
    const withOcr = {
      ...env,
      KEIKO_MODEL_DOTSOCR_API_KEY: "sk-test-choice-credential-ocr",
      KEIKO_MODEL_DOTSOCR_BASE_URL: "http://127.0.0.1:41996/v1",
    };
    const first = start(withOcr);
    activate(first, "chat-a", "chat-b", "dotsocr");
    const elected = await newChatModel(first);
    const other = elected === "chat-a" ? "chat-b" : "chat-a";
    await newChatModel(first, other);
    await newChatModel(first, "dotsocr");
    const second = await restart(first, withOcr);
    activate(second, "chat-a", "chat-b", "dotsocr");
    expect(await newChatModel(second)).toBe(other);
  });

  it("writes a lost chat record again instead of skipping the unchanged pick", async () => {
    const first = start();
    activate(first, "chat-a", "chat-b");
    const elected = await newChatModel(first);
    const other = elected === "chat-a" ? "chat-b" : "chat-a";
    await newChatModel(first, other);
    rmSync(join(dir, MODEL_CHOICE_FILES.chat));
    expect(await newChatModel(first)).toBe(elected);
    await newChatModel(first, other);
    const second = await restart(first);
    expect(await newChatModel(second)).toBe(other);
  });
});
