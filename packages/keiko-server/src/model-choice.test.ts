import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_CHOICE_FILES } from "./model-choice.js";
import type { CodingModelChoiceWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  handleGetCodingModelChoice,
  handlePutCodingModelChoice,
  rememberChatModelChoice,
} from "./model-choice-handlers.js";
import { handleCreateDesktopChat } from "./chat-handlers.js";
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

function context(method: string, body?: unknown): RouteContext {
  const req = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
  ) as unknown as IncomingMessage;
  Object.assign(req, { method, headers: { "content-type": "application/json" } });
  return {
    req,
    res: {} as RouteContext["res"],
    params: {},
    url: new URL("http://127.0.0.1/api/coding-workbench/model-choice"),
    correlationId: "corr-model-choice",
  };
}

describe("the coding model choice across restarts and browsers (#4849)", () => {
  let dir: string;
  const compositions: UiHandlerDeps[] = [];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-model-choice-")));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("no request expected"))),
    );
  });
  afterEach(async () => {
    for (const deps of compositions.splice(0)) await deps.dispose?.();
    vi.unstubAllGlobals();
    resetServerLogger();
    rmSync(dir, { recursive: true, force: true });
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

  it("says that the model of a choice left the configuration and names it again on its return", async () => {
    const first = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), first);
    const without = await restart(first, {
      KEIKO_MODEL_CHAT_A_API_KEY: env.KEIKO_MODEL_CHAT_A_API_KEY,
      KEIKO_MODEL_CHAT_A_BASE_URL: env.KEIKO_MODEL_CHAT_A_BASE_URL,
    });
    // Gone is not "none": the page asks the person instead of electing a default.
    const removed: CodingModelChoiceWire = { modelId: null, removed: true };
    expect(handleGetCodingModelChoice(context("GET"), without).body).toEqual(removed);
    const back = handleGetCodingModelChoice(context("GET"), await restart(without)).body;
    expect(back).toEqual({ modelId: "chat-b" });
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
    const project = join(dir, "project");
    mkdirSync(project, { recursive: true });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const created = await handleCreateDesktopChat(
        context("POST", modelId === undefined ? {} : { modelId }),
        deps,
      );
      expect(created.status).toBe(201);
      return (created.body as { chat: { selectedModel: unknown } }).chat.selectedModel;
    } finally {
      cwd.mockRestore();
    }
  }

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
