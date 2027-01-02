// The files that remember a person's models, over real server compositions: what a restart does
// when Windows has no answer about their owner, and when another program holds one of them.
import { defaultChatModelId, listedDefaultChatModelId } from "./chat-default-model.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitChatAfterTurn, handleCreateDesktopChat } from "./chat-handlers.js";
import { buildUiHandlerDeps, currentConversationReady, type UiHandlerDeps } from "./deps.js";
import { handleGatewayDeactivation, handleGatewayReadiness } from "./gateway-readiness.js";
import { MODEL_ACTIVATION_FILE } from "./model-activation-memory.js";
import { MODEL_CHOICE_FILES } from "./model-choice.js";
import {
  handleGetCodingModelChoice,
  handlePutCodingModelChoice,
  peekSavedChatModelChoice,
  savedChatModelChoice,
} from "./model-choice-handlers.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { RouteContext } from "./routes.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { Chat } from "@oscharko-dev/keiko-contracts";
import type { DesktopChatCreateRequestWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";

const host = vi.hoisted(() => ({
  held: undefined as string | undefined,
  // Held without sharing: the file can neither be replaced nor removed.
  exclusively: false,
  opens: 0,
}));

// Another program holds the file: Windows answers every open with a sharing violation.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const refuseChange = (path: unknown): void => {
    if (host.exclusively && host.held !== undefined && String(path).endsWith(host.held))
      throw Object.assign(new Error("held"), { code: "EBUSY" });
  };
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>): void => {
      refuseChange(args[1]);
      actual.renameSync(...args);
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>): void => {
      refuseChange(args[0]);
      actual.rmSync(...args);
    },
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      if (host.held !== undefined && String(args[0]).endsWith(host.held)) {
        host.opens += 1;
        throw Object.assign(new Error("held"), { code: "EBUSY" });
      }
      return actual.openSync(...args);
    },
  };
});
// PowerShell is refused, and only then is the platform replaced (see `withoutOwnerCheck`).
vi.mock("@oscharko-dev/keiko-security/windows-owner-private", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@oscharko-dev/keiko-security/windows-owner-private")>()),
  inspectWindowsOwnerPrivateFiles: (): never => {
    throw new Error("windows-owner-private-unavailable");
  },
}));
vi.mock("./windowsHostPath.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windowsHostPath.js")>()),
  isWindowsLocalDriveFilePath: (): boolean => true,
}));

const env = {
  KEIKO_MODEL_CHAT_A_API_KEY: "sk-test-memory-credential-a",
  KEIKO_MODEL_CHAT_A_BASE_URL: "http://127.0.0.1:41998/v1",
  KEIKO_MODEL_CHAT_B_API_KEY: "sk-test-memory-credential-b",
  KEIKO_MODEL_CHAT_B_BASE_URL: "http://127.0.0.1:41997/v1",
  KEIKO_MODEL_DOTSOCR_API_KEY: "sk-test-memory-credential-ocr",
  KEIKO_MODEL_DOTSOCR_BASE_URL: "http://127.0.0.1:41996/v1",
};
const OCR = "dotsocr";
const A = "chat-a";
const B = "chat-b";

function context(method: string, body?: unknown): RouteContext {
  const req = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
  ) as unknown as IncomingMessage;
  Object.assign(req, { method, headers: { "content-type": "application/json" } });
  return {
    req,
    res: {} as RouteContext["res"],
    params: {},
    url: new URL("http://127.0.0.1/api/test"),
    correlationId: "corr-memory",
  };
}

// The normal starts run the POSIX check of the host.
describe.skipIf(process.platform === "win32")("remembered models across a restart", () => {
  let root: string;
  let dir: string;
  let sink: BufferedServerLogSink;
  const compositions: UiHandlerDeps[] = [];
  const diagnostics: ServerDiagnosticRecord[] = [];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-model-memory-")));
    dir = join(root, "data");
    mkdirSync(dir);
    host.held = undefined;
    host.exclusively = false;
    host.opens = 0;
    sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("no request expected"))),
    );
  });
  afterEach(async () => {
    host.held = undefined;
    for (const deps of compositions.splice(0)) await deps.dispose?.();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetServerLogger();
    rmSync(root, { recursive: true, force: true });
  });

  function start(): UiHandlerDeps {
    diagnostics.length = 0;
    const deps = buildUiHandlerDeps({
      diagnostics: { record: (entry) => void diagnostics.push(entry) },
      configPath: undefined,
      env: { ...env, KEIKO_MEMORY_DIR: join(dir, "memory") },
      uiDbPath: join(dir, "ui.db"),
      evidenceDir: join(dir, "evidence"),
    });
    compositions.push(deps);
    return deps;
  }

  async function restart(deps: UiHandlerDeps, held?: string): Promise<UiHandlerDeps> {
    compositions.splice(compositions.indexOf(deps), 1);
    await deps.dispose?.();
    host.held = held;
    return start();
  }

  function record(deps: UiHandlerDeps, model: string, ready: boolean): void {
    const holder = deps.gatewayConfig;
    if (holder === undefined) throw new TypeError("Expected the gateway holder.");
    holder.recordVerifiedCapability(
      model,
      { conversationReady: ready },
      new Date().toISOString(),
      holder.generation(),
    );
  }

  const active = (deps: UiHandlerDeps): readonly string[] =>
    [A, B].filter((model) => currentConversationReady(deps, model));
  const bytes = (file: string): string => readFileSync(join(dir, file), "utf8");
  const lines = (op: string): readonly unknown[] =>
    sink.events.filter((event) => event.op === op).map((event) => event.extra);

  function withoutOwnerCheck<T>(step: () => T): T {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      return step();
    } finally {
      platform.mockRestore();
    }
  }

  describe("a record of activated models another program holds during the start", () => {
    async function heldStart(): Promise<UiHandlerDeps> {
      const first = start();
      record(first, A, true);
      record(first, B, true);
      const before = bytes(MODEL_ACTIVATION_FILE);
      sink.events.length = 0;
      const second = await restart(first, MODEL_ACTIVATION_FILE);
      expect(host.opens).toBe(6);
      expect(active(second)).toEqual([]);
      expect(bytes(MODEL_ACTIVATION_FILE)).toBe(before);
      expect(lines("gateway.activation.persistence")).toEqual([
        { change: "kept", count: 0, completeness: "unknown", loss: "none" },
      ]);
      expect(diagnostics.map(({ operation, source }) => [operation, source])).toEqual([
        ["gateway.activation.restore", "model-activation-memory"],
      ]);
      return second;
    }

    it("is unchanged and restores every model at the next start", async () => {
      expect(active(await restart(await heldStart()))).toEqual([A, B]);
    });

    it("is read again with the next change, which brings the other models back", async () => {
      const second = await heldStart();
      host.held = undefined;
      record(second, B, true);
      expect(active(second)).toEqual([A, B]);
      expect(active(await restart(second))).toEqual([A, B]);
    });

    it("is reported once, however often it is read while it is still held", async () => {
      const second = await heldStart();
      const opens = host.opens;
      second.gatewayConfig?.settleActivationRecord?.("invalidated", "corr-again");
      expect(host.opens).toBeGreaterThan(opens);
      expect(diagnostics).toHaveLength(1);
      expect(lines("gateway.activation.persistence")).toHaveLength(1);
    });

    // Only the model whose connection moved is forgotten; the other one was never touched.
    it.each(["removed", "given another credential"])(
      "keeps the model beside one whose connection was %s meanwhile",
      async (change) => {
        const second = await heldStart();
        const holder = second.gatewayConfig;
        const config = holder?.current();
        if (holder === undefined || config === undefined) throw new TypeError("No configuration.");
        host.exclusively = true;
        const providers = config.providers.flatMap((provider) => {
          if (provider.modelId !== A) return [provider];
          return change === "removed" ? [] : [{ ...provider, apiKey: "sk-test-another" }];
        });
        holder.set({ ...config, providers }, true, "corr-changed");
        holder.set(config, true, "corr-set-back");
        host.held = undefined;
        holder.settleActivationRecord?.("invalidated", "corr-settle");
        expect(active(second)).toEqual([B]);
      },
    );

    it("stays unchanged when an observation is only cleared while it is still held", async () => {
      const second = await heldStart();
      const before = bytes(MODEL_ACTIVATION_FILE);
      second.gatewayConfig?.clearVerifiedCapability(A);
      expect(bytes(MODEL_ACTIVATION_FILE)).toBe(before);
    });

    it("stays unchanged when a change concerns no activation while it is still held", async () => {
      const second = await heldStart();
      const before = bytes(MODEL_ACTIVATION_FILE);
      second.gatewayConfig?.recordVerifiedCapability(
        A,
        { toolCalling: true },
        new Date().toISOString(),
        second.gatewayConfig.generation(),
      );
      expect(bytes(MODEL_ACTIVATION_FILE)).toBe(before);
      expect(active(await restart(second))).toEqual([A, B]);
    });

    it.each([true, false])(
      "never brings back a model whose check failed meanwhile (still held: %s)",
      async (stillHeld) => {
        const second = await heldStart();
        if (!stillHeld) host.held = undefined;
        record(second, A, false);
        expect(active(second)).not.toContain(A);
        const third = await restart(second);
        expect(active(third)).toEqual(stillHeld ? [] : [B]);
      },
    );

    it.each([true, false])(
      "never brings back a model the person deactivated meanwhile (still held: %s)",
      async (stillHeld) => {
        const second = await heldStart();
        if (!stillHeld) host.held = undefined;
        const answer = await handleGatewayDeactivation(context("POST", { modelId: A }), second);
        expect(answer.status).toBe(200);
        const third = await restart(second);
        expect(active(third)).toEqual(stillHeld ? [] : [B]);
      },
    );

    it.each([true, false])(
      "never brings back a model whose activation in Settings failed meanwhile (still held: %s)",
      async (stillHeld) => {
        const second = await heldStart();
        if (!stillHeld) host.held = undefined;
        await handleGatewayReadiness(
          context("POST", { modelId: A, options: { probes: [] } }),
          second,
        );
        expect(active(second)).not.toContain(A);
        const third = await restart(second);
        expect(active(third)).toEqual(stillHeld ? [] : [B]);
      },
    );

    it("keeps a model whose observation is only cleared for a new one", async () => {
      const second = await heldStart();
      host.exclusively = true;
      record(second, B, true);
      const holder = second.gatewayConfig;
      holder?.settleObservations?.(() => {
        holder.clearVerifiedCapability(A);
        holder.clearVerifiedCapability(B);
        record(second, B, true);
      });
      host.held = undefined;
      record(second, B, true);
      expect(active(second)).toEqual([A, B]);
      expect(active(await restart(second))).toEqual([A, B]);
    });

    it("forgets a model whose connection was removed and added again meanwhile", async () => {
      const second = await heldStart();
      const holder = second.gatewayConfig;
      const config = holder?.current();
      if (holder === undefined || config === undefined) throw new TypeError("No configuration.");
      host.exclusively = true;
      const providers = config.providers.filter((provider) => provider.modelId !== A);
      holder.set({ ...config, providers }, true, "corr-removed");
      holder.set(config, true, "corr-added");
      host.held = undefined;
      record(second, B, true);
      expect(active(second)).toEqual([B]);
    });

    it("does not restore a connection that was removed and added again unread", async () => {
      const second = await heldStart();
      const holder = second.gatewayConfig;
      const config = holder?.current();
      if (holder === undefined || config === undefined) throw new TypeError("No configuration.");
      const providers = config.providers.filter((provider) => provider.modelId !== A);
      holder.set({ ...config, providers }, true, "corr-removed");
      holder.set(config, true, "corr-added");
      host.held = undefined;
      expect(active(await restart(second))).not.toContain(A);
    });

    it("forgets a model a new catalog dropped while the record was unread", async () => {
      const second = await heldStart();
      const holder = second.gatewayConfig;
      const config = holder?.current();
      if (holder?.replaceCatalog === undefined || config === undefined)
        throw new TypeError("No configuration.");
      const providers = config.providers.filter((provider) => provider.modelId !== A);
      holder.replaceCatalog({ ...config, providers }, holder.generation(), "corr-removed");
      holder.replaceCatalog(config, holder.generation(), "corr-added");
      host.held = undefined;
      record(second, B, true);
      expect(active(second)).toEqual([B]);
    });

    it("leaves standing what this process observed itself", async () => {
      const second = await heldStart();
      host.exclusively = true;
      const holder = second.gatewayConfig;
      const observe = (model: string, fields: object, at: string): void =>
        holder?.recordVerifiedCapability(model, fields, at, holder.generation());
      observe(A, { toolCalling: true }, "2026-12-20T08:00:00.000Z");
      observe(B, { conversationReady: true }, "2026-12-20T09:00:00.000Z");
      host.held = undefined;
      observe("unknown-model", {}, "2026-12-20T10:00:00.000Z");
      holder?.settleActivationRecord?.("invalidated", "corr-settle");
      expect(active(second)).toEqual([A, B]);
      expect(holder?.verifiedCapability(A)).toMatchObject({
        checkedAt: "2026-12-20T08:00:00.000Z",
        fields: { toolCalling: true, conversationReady: true },
      });
      expect(holder?.verifiedCapability(B)?.conversationCheckedAt).toBe("2026-12-20T09:00:00.000Z");
    });

    it("reports the entries it gave up when a change had to replace it unread", async () => {
      const second = await heldStart();
      record(second, B, true);
      expect(lines("gateway.activation.persistence")).toContainEqual({
        change: "discarded",
        reason: "unreadable",
        count: 0,
        completeness: "unknown",
        loss: "none",
      });
      expect(active(await restart(second))).toEqual([B]);
    });
  });

  describe("the model chosen last", () => {
    const codingChoice = (deps: UiHandlerDeps): unknown =>
      (handleGetCodingModelChoice(context("GET"), deps).body as { modelId: unknown }).modelId;

    async function picked(): Promise<UiHandlerDeps> {
      const deps = start();
      record(deps, A, true);
      record(deps, B, true);
      await handlePutCodingModelChoice(context("PUT", { modelId: B }), deps);
      await newChat(deps, B);
      return deps;
    }

    async function newChat(
      deps: UiHandlerDeps,
      modelId?: string,
      carried?: Pick<DesktopChatCreateRequestWire, "modelCarriedOver">,
    ): Promise<Chat> {
      const project = join(root, "project");
      mkdirSync(project, { recursive: true });
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
      try {
        const body = modelId === undefined ? {} : { modelId, ...carried };
        const created = await handleCreateDesktopChat(context("POST", body), deps);
        expect(created.status).toBe(201);
        return (created.body as { chat: Chat }).chat;
      } finally {
        cwd.mockRestore();
      }
    }

    it("is used without the owner check, and only while the model is activated", async () => {
      const deps = await restart(await picked());
      const files = Object.values(MODEL_CHOICE_FILES);
      const before = files.map(bytes);
      sink.events.length = 0;
      expect(withoutOwnerCheck(() => codingChoice(deps))).toBe(B);
      expect(withoutOwnerCheck(() => savedChatModelChoice(deps, "corr-chat"))).toBe(B);
      const line = {
        action: "read",
        outcome: "restored",
        ownerCheck: "not-run",
        completeness: "complete",
        loss: "none",
      };
      expect(lines("gateway.model-choice.persistence")).toEqual([
        { surface: "coding-workbench", ...line },
        { surface: "chat", ...line },
      ]);
      record(deps, B, false);
      // A stored choice that does not count yet is not "none": no older browser copy replaces it.
      expect(withoutOwnerCheck(() => handleGetCodingModelChoice(context("GET"), deps).status)).toBe(
        503,
      );
      expect(withoutOwnerCheck(() => savedChatModelChoice(deps, "corr-chat"))).toBeUndefined();
      expect(lines("gateway.model-choice.persistence")).toContainEqual({
        surface: "chat",
        ...line,
        outcome: "not-activated",
      });
      expect(files.map(bytes)).toEqual(before);
    });

    // A listing that is polled keeps its last answer; "not activated" must not outlive the activation.
    it("is named by a polled listing again once its model is activated", async () => {
      const deps = await restart(await picked());
      const peek = (): string | undefined =>
        withoutOwnerCheck(() => peekSavedChatModelChoice(deps, "corr-poll"));
      record(deps, B, false);
      sink.events.length = 0;
      expect(withoutOwnerCheck(() => savedChatModelChoice(deps, "corr-chat"))).toBeUndefined();
      expect([peek(), peek()]).toEqual([undefined, undefined]);
      expect(lines("gateway.model-choice.persistence")).toHaveLength(1);
      record(deps, B, true);
      expect([peek(), peek()]).toEqual([B, B]);
      expect(lines("gateway.model-choice.persistence")).toHaveLength(2);
    });

    it("is not replaced by the default while another program holds its file", async () => {
      const deps = await restart(await picked());
      const before = bytes(MODEL_CHOICE_FILES.chat);
      host.held = MODEL_CHOICE_FILES.chat;
      sink.events.length = 0;
      const chat = await newChat(deps);
      expect(chat.selectedModel).toBe(A);
      expect(lines("gateway.model-choice.persistence")).toContainEqual(
        expect.objectContaining({ surface: "chat", action: "read", outcome: "unread" }),
      );
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          operation: "gateway.model-choice.read",
          correlationId: "corr-memory",
        }),
      );
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
      host.held = undefined;
      expect((await newChat(deps)).selectedModel).toBe(B);
    });

    it("is not replaced by the default while its model is not activated", async () => {
      const deps = await restart(await picked());
      record(deps, B, false);
      const before = bytes(MODEL_CHOICE_FILES.chat);
      const chat = await newChat(deps);
      expect(withoutOwnerCheck(() => defaultChatModelId(deps, "corr-chat"))).toBe(A);
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBe(A);
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
    });

    it("stays guarded after a listing found its model activated", async () => {
      const deps = await restart(await picked());
      record(deps, B, false);
      const before = bytes(MODEL_CHOICE_FILES.chat);
      const chat = await newChat(deps);
      expect(withoutOwnerCheck(() => defaultChatModelId(deps, "corr-chat"))).toBe(A);
      record(deps, B, true);
      expect(withoutOwnerCheck(() => listedDefaultChatModelId(deps, "corr-poll"))).toBe(B);
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
    });

    it("is not replaced by a new Chat that carries the default over from the open one", async () => {
      const deps = await restart(await picked());
      const before = bytes(MODEL_CHOICE_FILES.chat);
      host.held = MODEL_CHOICE_FILES.chat;
      await newChat(deps);
      host.held = undefined;
      const next = await newChat(deps, A, { modelCarriedOver: true });
      expect(next.selectedModel).toBe(A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
      expect((await newChat(deps)).selectedModel).toBe(B);
      // While the choice counts, a carried-over model is remembered like the model of a turn.
      await newChat(deps, A, { modelCarriedOver: true });
      expect((await newChat(await restart(deps))).selectedModel).toBe(A);
    });

    it("is not guessed by a listing while another program holds its file", async () => {
      const deps = await restart(await picked());
      host.held = MODEL_CHOICE_FILES.chat;
      expect((await newChat(deps)).selectedModel).toBe(A);
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBeUndefined();
      host.held = undefined;
      // The listing finds out by itself: no new Chat and no changed model has to come first.
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBe(B);
      expect((await newChat(deps)).selectedModel).toBe(B);
    });

    it("stays guarded after a listing found its file free again", async () => {
      const deps = await restart(await picked());
      const before = bytes(MODEL_CHOICE_FILES.chat);
      host.held = MODEL_CHOICE_FILES.chat;
      const chat = await newChat(deps);
      host.held = undefined;
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBe(B);
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
    });

    it("leaves a listing with the default once its freed file names no model", async () => {
      const deps = await restart(await picked());
      host.held = MODEL_CHOICE_FILES.chat;
      await newChat(deps);
      host.held = undefined;
      rmSync(join(dir, MODEL_CHOICE_FILES.chat));
      sink.events.length = 0;
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBe(A);
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBe(A);
      expect(lines("gateway.model-choice.persistence").length).toBeLessThanOrEqual(1);
    });

    it("follows its model and its file in a listing after the file was free", async () => {
      const deps = await restart(await picked());
      record(deps, B, false);
      host.held = MODEL_CHOICE_FILES.chat;
      await newChat(deps);
      host.held = undefined;
      const listed = (): string | undefined =>
        withoutOwnerCheck(() => listedDefaultChatModelId(deps, "corr-poll"));
      expect(listed()).toBe(A);
      host.held = MODEL_CHOICE_FILES.chat;
      record(deps, B, true);
      expect(listed()).toBeUndefined();
      host.held = undefined;
      expect(listed()).toBe(B);
    });

    it("is not named by a listing any more once a new Chat could not read it again", async () => {
      const deps = await restart(await picked());
      host.held = MODEL_CHOICE_FILES.chat;
      await newChat(deps);
      host.held = undefined;
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBe(B);
      host.held = MODEL_CHOICE_FILES.chat;
      expect((await newChat(deps)).selectedModel).toBe(A);
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBeUndefined();
    });

    it("is replaced by a real switch in a Chat started after a listing read its file again", async () => {
      const deps = await restart(await picked());
      host.held = MODEL_CHOICE_FILES.chat;
      await newChat(deps);
      host.held = undefined;
      expect(listedDefaultChatModelId(deps, "corr-poll")).toBe(B);
      const chat = await newChat(deps);
      expect(chat.selectedModel).toBe(B);
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect((await newChat(deps)).selectedModel).toBe(A);
    });

    it("is not replaced by an earlier default after a later Chat started with another", async () => {
      const deps = await restart(await picked());
      const before = bytes(MODEL_CHOICE_FILES.chat);
      host.held = MODEL_CHOICE_FILES.chat;
      const first = await newChat(deps);
      record(deps, A, false);
      expect((await newChat(deps)).selectedModel).toBe(B);
      record(deps, A, true);
      host.held = undefined;
      const turn = { chatId: first.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, first, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
    });

    it("is replaced by a model the person switched to in the open Chat", async () => {
      const first = start();
      record(first, A, true);
      record(first, B, true);
      await newChat(first, A);
      const deps = await restart(first);
      host.held = MODEL_CHOICE_FILES.chat;
      const chat = await newChat(deps);
      host.held = undefined;
      const turn = { chatId: chat.id, content: "Hello", modelId: B };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], B);
      expect((await newChat(await restart(deps))).selectedModel).toBe(B);
    });

    it("is replaced at the next turn when the person's pick could not be written at once", async () => {
      const deps = await restart(await picked());
      host.held = MODEL_CHOICE_FILES.chat;
      host.exclusively = true;
      await newChat(deps);
      const chat = await newChat(deps, A);
      // A further Chat without a model still cannot read the choice and starts with the default.
      await newChat(deps);
      host.held = undefined;
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect((await newChat(await restart(deps))).selectedModel).toBe(A);
    });

    it("forgets a pick that could not be written once a turn uses the stored choice", async () => {
      const deps = await restart(await picked());
      const before = bytes(MODEL_CHOICE_FILES.chat);
      const turnWith = (chat: Chat, modelId: string): void => {
        const turn = { chatId: chat.id, content: "Hello", modelId };
        commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], modelId);
      };
      const chat = await newChat(deps);
      expect(chat.selectedModel).toBe(B);
      host.held = MODEL_CHOICE_FILES.chat;
      host.exclusively = true;
      await newChat(deps, A);
      turnWith(chat, B);
      // Held again, a new Chat starts with the default, which is no pick of the person any more.
      const standIn = await newChat(deps);
      host.held = undefined;
      turnWith(standIn, A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
    });

    it("stays guarded in an earlier Chat after a pick of another model could not be written", async () => {
      const deps = await restart(await picked());
      const before = bytes(MODEL_CHOICE_FILES.chat);
      host.held = MODEL_CHOICE_FILES.chat;
      host.exclusively = true;
      const chat = await newChat(deps);
      await newChat(deps, B);
      host.held = undefined;
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
    });

    it("is not replaced after a pick that is never remembered", async () => {
      const deps = await restart(await picked());
      const before = bytes(MODEL_CHOICE_FILES.chat);
      host.held = MODEL_CHOICE_FILES.chat;
      const chat = await newChat(deps);
      record(deps, OCR, true);
      expect((await newChat(deps, OCR)).selectedModel).toBe(OCR);
      const turn = { chatId: chat.id, content: "Hello", modelId: A };
      commitChatAfterTurn(deps, chat, turn as Parameters<typeof commitChatAfterTurn>[2], A);
      expect(bytes(MODEL_CHOICE_FILES.chat)).toBe(before);
    });

    it("is not reported as missing to the Workbench while another program holds its file", async () => {
      const deps = await restart(await picked());
      host.held = MODEL_CHOICE_FILES["coding-workbench"];
      expect(handleGetCodingModelChoice(context("GET"), deps).status).toBe(503);
      host.held = undefined;
      expect(codingChoice(deps)).toBe(B);
    });

    it("is replaced by the person's own pick even while its file cannot be read", async () => {
      const deps = await restart(await picked());
      host.held = MODEL_CHOICE_FILES.chat;
      await newChat(deps);
      await newChat(deps, A);
      host.held = undefined;
      expect((await newChat(await restart(deps))).selectedModel).toBe(A);
    });
  });
});
