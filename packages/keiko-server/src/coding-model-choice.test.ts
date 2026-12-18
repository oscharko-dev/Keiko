import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODING_MODEL_CHOICE_FILE } from "./coding-model-choice.js";
import {
  handleGetCodingModelChoice,
  handlePutCodingModelChoice,
} from "./coding-model-choice-handlers.js";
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
    const record = readFileSync(join(dir, CODING_MODEL_CHOICE_FILE), "utf8");
    expect(record).not.toContain("chat-b");
    expect(record).not.toContain("127.0.0.1");
  });

  it("forgets a choice whose model left the configuration and keeps it for its return", async () => {
    const first = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-b" }), first);
    const without = await restart(first, {
      KEIKO_MODEL_CHAT_A_API_KEY: env.KEIKO_MODEL_CHAT_A_API_KEY,
      KEIKO_MODEL_CHAT_A_BASE_URL: env.KEIKO_MODEL_CHAT_A_BASE_URL,
    });
    expect(choiceOf(without)).toBeNull();
    expect(choiceOf(await restart(without))).toBe("chat-b");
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
    writeFileSync(join(dir, CODING_MODEL_CHOICE_FILE), "{not json", { mode: 0o600 });
    expect(choiceOf(deps)).toBeNull();
  });

  it("records every read and write as a registered, body-free activity line", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = start();
    await handlePutCodingModelChoice(context("PUT", { modelId: "chat-a" }), deps);
    expect(choiceOf(deps)).toBe("chat-a");
    const lines = sink.events.filter((event) => event.op === "coding.model-choice.persistence");
    expect(lines.map((line) => [line.extra?.action, line.extra?.outcome])).toEqual([
      ["write", "saved"],
      ["read", "restored"],
    ]);
    expect(lines.every((line) => line.correlationId === "corr-model-choice")).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("chat-a");
    const restored = lines[1];
    if (restored === undefined) throw new TypeError("No read line was recorded");
    expectActivityLogProof(
      "coding.model-choice.persistence.line",
      formatActivityLogProofLine(restored),
    );
  });
});
