// Every case runs against the REAL `createUiServer` over loopback HTTP: the subject is which
// connections a page's Chat turns hold, and no handler-level double can show that.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { Agent, request, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
  CHAT_TURN_PAGE_UNAVAILABLE,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type {
  GatewayCallRequest,
  GatewayConfig,
  GatewayStreamChunk,
  NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import { CHAT_TURN_PAGE_MAX_TURNS } from "./chat-turn-page.js";
import { CORRELATION_HEADER } from "./correlation.js";
import { buildCspHeader } from "./csp.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";
import { UI_HOST } from "./server.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";

const MODEL = "page-stream-model";
const PAGE = "page-0123456789abcdef";
const STREAM_PATH = "/api/desktop/chat/stream";
const pairedBrowser = createPairedBrowserFixture();

const CONFIG: GatewayConfig = {
  providers: [
    {
      modelId: MODEL,
      baseUrl: "https://page-provider.example.invalid/v1",
      apiKey: "unused-page-test-key",
      timeoutMs: 5_000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
    },
  ],
  circuitBreaker: { failureThreshold: 5, cooldownMs: 1_000, halfOpenProbes: 1 },
  capabilities: [
    {
      id: MODEL,
      kind: "chat",
      contextWindow: 64_000,
      maxOutputTokens: 4_096,
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      supportsImageInput: false,
      supportsDocumentInput: false,
      workflowEligible: false,
      costClass: "medium",
      latencyClass: "standard",
      throughputHint: "test",
      preferredUseCases: [],
      knownLimitations: [],
    },
  ],
};

function answer(content: string): NormalizedResponse {
  return {
    modelId: MODEL,
    content,
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "page-stream-request",
      promptTokens: 3,
      completionTokens: 2,
      latencyMs: 4,
      costClass: "low",
    },
  };
}

/** A model that works until it is released or its caller leaves. */
function heldModel(): {
  readonly model: ModelPort;
  readonly signals: AbortSignal[];
  readonly release: () => void;
} {
  const signals: AbortSignal[] = [];
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wait = async (signal: AbortSignal): Promise<NormalizedResponse> => {
    signals.push(signal);
    await Promise.race([
      released,
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          resolve();
        });
      }),
    ]);
    signal.throwIfAborted();
    return answer("A finished answer.");
  };
  return {
    signals,
    release: (): void => {
      release();
    },
    model: {
      call: (_request: GatewayCallRequest, signal: AbortSignal) => wait(signal),
      async *callStream(
        _request: GatewayCallRequest,
        signal: AbortSignal,
      ): AsyncGenerator<GatewayStreamChunk> {
        yield { type: "done", response: await wait(signal) };
      },
    },
  };
}

interface Harness {
  readonly port: number;
  readonly store: UiStore;
  readonly projectPath: string;
  readonly sink: BufferedServerLogSink;
}

let server: Server | undefined;
const tempDirs: string[] = [];
const agents: Agent[] = [];

afterEach(async () => {
  resetServerLogger();
  for (const agent of agents.splice(0)) agent.destroy();
  if (server !== undefined) await closeUiTestServer(server);
  server = undefined;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(model: ModelPort, overrides: Partial<UiHandlerDeps> = {}): Promise<Harness> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-turn-page-"));
  tempDirs.push(root);
  const projectPath = join(root, "repo");
  const staticRoot = join(root, "static");
  mkdirSync(projectPath);
  mkdirSync(staticRoot);
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  const store = createInMemoryUiStore();
  store.createProject(projectPath, "repo");
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    activityLog: sink,
    handlerDeps: {
      config: CONFIG,
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => model,
      store,
      codingAppSessionChannel: pairedBrowser.channel,
      ...overrides,
    },
  });
  server = started.server;
  return { port: started.port, store, projectPath, sink };
}

/** Like a browser: a bounded number of connections to one origin, every request queued behind them. */
function connections(maxSockets: number): Agent {
  const agent = new Agent({ keepAlive: true, maxSockets });
  agents.push(agent);
  return agent;
}

interface Sent {
  readonly method?: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

function send(harness: Harness, agent: Agent, path: string, sent: Sent): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: UI_HOST,
        port: harness.port,
        path,
        method: sent.method ?? "GET",
        agent,
        headers: {
          Cookie: pairedBrowser.cookie,
          "X-Keiko-CSRF": "1",
          ...(sent.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...sent.headers,
        },
      },
      resolve,
    );
    outgoing.on("error", reject);
    outgoing.end(sent.body === undefined ? undefined : JSON.stringify(sent.body));
  });
}

async function readAll(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

interface PageFrame {
  readonly event: string;
  readonly data: {
    readonly key: string;
    readonly status?: number;
    readonly headers?: Record<string, string>;
    readonly text?: string;
  };
}

interface CarriedAnswer {
  readonly status: number | undefined;
  readonly type: string;
  readonly text: string;
  readonly ended: boolean;
}

interface OpenPage {
  readonly frames: PageFrame[];
  readonly of: (key: string) => CarriedAnswer;
  readonly close: () => void;
}

async function openPage(
  harness: Harness,
  agent: Agent,
  headers: Record<string, string> = {},
): Promise<OpenPage> {
  const response = await send(harness, agent, CHAT_TURN_PAGE_PATH, {
    headers: { [CHAT_TURN_PAGE_HEADER]: PAGE, ...headers },
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("text/event-stream");
  const frames: PageFrame[] = [];
  let pending = "";
  response.setEncoding("utf8");
  response.on("error", () => undefined);
  response.on("data", (chunk: string) => {
    const blocks = (pending + chunk).split("\n\n");
    pending = blocks.pop() ?? "";
    for (const block of blocks) {
      const event = /^event: (.+)$/mu.exec(block)?.[1];
      const data = /^data: (.+)$/mu.exec(block)?.[1];
      if (event !== undefined && data !== undefined)
        frames.push({ event, data: JSON.parse(data) as PageFrame["data"] });
    }
  });
  return {
    frames,
    of: (key): CarriedAnswer => {
      const own = frames.filter((frame) => frame.data.key === key);
      const head = own.find((frame) => frame.event === "mux-head");
      return {
        status: head?.data.status,
        type: head?.data.headers?.["content-type"] ?? "",
        text: own.map((frame) => frame.data.text ?? "").join(""),
        ended: own.some((frame) => frame.event === "mux-end"),
      };
    },
    close: (): void => {
      response.destroy();
    },
  };
}

function turnBody(harness: Harness, title: string): Record<string, unknown> {
  const chat = harness.store.createChat(harness.projectPath, title, MODEL);
  return { chatId: chat.id, projectPath: harness.projectPath, modelId: MODEL, content: "Hello" };
}

function sendTurn(
  harness: Harness,
  agent: Agent,
  turn: string,
  path = STREAM_PATH,
  headers: Record<string, string> = {},
): Promise<IncomingMessage> {
  return send(harness, agent, path, {
    method: "POST",
    headers: { [CHAT_TURN_PAGE_HEADER]: PAGE, [CORRELATION_HEADER]: turn, ...headers },
    body: turnBody(harness, turn),
  });
}

async function carriedLine(harness: Harness, turn: string): Promise<ServerLogEvent> {
  return vi.waitFor(() => {
    const line = harness.sink.events.find(
      (event) => event.op === "chat.turn.carried" && event.correlationId === turn,
    );
    if (line === undefined) throw new Error("no carried line yet");
    return line;
  });
}

describe("one page stream for every Chat turn", () => {
  it("runs five turns at once on one connection while other requests are answered", async () => {
    const held = heldModel();
    const harness = await boot(held.model);
    // One connection for the page, one for everything else the browser asks.
    const agent = connections(2);
    const page = await openPage(harness, agent);
    const turns = ["turn-one", "turn-two", "turn-three", "turn-four", "turn-five"];
    for (const turn of turns) {
      const response = await sendTurn(harness, agent, turn);
      expect(response.statusCode).toBe(202);
      expect(response.headers[CHAT_TURN_CARRIED_HEADER]).toBe("1");
      await readAll(response);
    }
    await vi.waitFor(() => {
      for (const turn of turns) {
        const receipt = harness.sink.events.find(
          (event) => event.op === "request" && event.correlationId === turn,
        );
        expect(receipt).toMatchObject({ status: 202, extra: { chatTurnCarried: true } });
      }
      expect(held.signals).toHaveLength(5);
    });
    const health = await send(harness, agent, "/api/health", {});
    expect(health.statusCode).toBe(200);
    await readAll(health);

    held.release();
    await vi.waitFor(() => {
      for (const turn of turns) expect(page.of(turn).ended).toBe(true);
    });
    for (const turn of turns) {
      expect(page.of(turn)).toMatchObject({ status: 200 });
      expect(page.of(turn).type).toContain("text/event-stream");
      expect(page.of(turn).text).toContain("A finished answer.");
    }
    const line = await carriedLine(harness, "turn-one");
    expect(
      expectActivityLogProof("chat.turn.carried.line", formatActivityLogProofLine(line)),
    ).toMatchObject({ correlationId: "turn-one", ending: "answered", status: 200 });
  });

  it("replaces a departing fifth turn while four peers keep running", async () => {
    const held = heldModel();
    const harness = await boot(held.model);
    const agent = connections(2);
    const page = await openPage(harness, agent);
    const peers = ["peer-one", "peer-two", "peer-three", "peer-four"];
    for (const turn of peers) await readAll(await sendTurn(harness, agent, turn));
    await vi.waitFor(() => {
      expect(held.signals).toHaveLength(peers.length);
    });
    await readAll(await sendTurn(harness, agent, "turn-five"));
    await vi.waitFor(() => {
      expect(held.signals).toHaveLength(5);
    });
    await readAll(
      await send(harness, agent, CHAT_TURN_PAGE_LEAVE_PATH, {
        method: "POST",
        headers: { [CHAT_TURN_PAGE_HEADER]: PAGE },
        body: { turn: "turn-five" },
      }),
    );
    await vi.waitFor(() => {
      expect(held.signals[4]?.aborted).toBe(true);
    });
    expect((await carriedLine(harness, "turn-five")).extra).toMatchObject({
      ending: "reader-left",
      openTurns: 4,
    });
    const replacement = await sendTurn(harness, agent, "replacement-turn");
    expect(replacement.statusCode).toBe(202);
    await readAll(replacement);
    await vi.waitFor(() => {
      expect(held.signals.filter((signal) => !signal.aborted)).toHaveLength(5);
    });
    const active = [...peers, "replacement-turn"];

    held.release();
    await vi.waitFor(() => {
      for (const turn of active) expect(page.of(turn).ended).toBe(true);
    });
    for (const turn of active) {
      expect(page.of(turn)).toMatchObject({ status: 200 });
      expect(page.of(turn).type).toContain("text/event-stream");
      expect(page.of(turn).text).toContain("A finished answer.");
    }
  });

  it("carries a large answer as text to a browser that accepts compressed ones", async () => {
    const content = "A long answer. ".repeat(200);
    const harness = await boot({ call: () => Promise.resolve(answer(content)) });
    const agent = connections(2);
    const page = await openPage(harness, agent);
    await readAll(
      await sendTurn(harness, agent, "large-answer", "/api/desktop/chat", {
        "Accept-Encoding": "gzip, deflate, br",
      }),
    );
    await vi.waitFor(() => {
      expect(page.of("large-answer").ended).toBe(true);
    });
    expect(JSON.stringify(JSON.parse(page.of("large-answer").text))).toContain(content.trim());
  });

  it("carries a buffered JSON answer and a route's own refusal unchanged", async () => {
    const held = heldModel();
    held.release();
    const harness = await boot(held.model);
    const agent = connections(2);
    const page = await openPage(harness, agent);
    await readAll(await sendTurn(harness, agent, "buffered-turn", "/api/desktop/chat"));
    const invalid = await send(harness, agent, "/api/desktop/chat", {
      method: "POST",
      headers: { [CHAT_TURN_PAGE_HEADER]: PAGE, [CORRELATION_HEADER]: "invalid-turn" },
      body: { chatId: 7 },
    });
    expect(invalid.statusCode).toBe(202);
    await readAll(invalid);
    await vi.waitFor(() => {
      expect(page.of("buffered-turn").ended).toBe(true);
      expect(page.of("invalid-turn").ended).toBe(true);
    });
    expect(page.of("buffered-turn")).toMatchObject({ status: 200 });
    expect(page.of("buffered-turn").type).toContain("application/json");
    expect(JSON.stringify(JSON.parse(page.of("buffered-turn").text))).toContain(
      "A finished answer.",
    );
    expect(page.of("invalid-turn").status).toBe(400);
  });

  it("ends one turn when its reader leaves and keeps the others", async () => {
    const held = heldModel();
    const harness = await boot(held.model);
    const agent = connections(2);
    const page = await openPage(harness, agent);
    await readAll(await sendTurn(harness, agent, "leaving-turn"));
    await vi.waitFor(() => {
      expect(held.signals).toHaveLength(1);
    });
    await readAll(await sendTurn(harness, agent, "staying-turn"));
    await vi.waitFor(() => {
      expect(held.signals).toHaveLength(2);
    });
    const leave = (turn: string): Promise<string> =>
      send(harness, agent, CHAT_TURN_PAGE_LEAVE_PATH, {
        method: "POST",
        headers: { [CHAT_TURN_PAGE_HEADER]: PAGE },
        body: { turn },
      }).then(readAll);
    expect(JSON.parse(await leave("leaving-turn"))).toEqual({ left: true });
    await vi.waitFor(() => {
      expect(held.signals[0]?.aborted).toBe(true);
    });
    expect(held.signals[1]?.aborted).toBe(false);
    expect(JSON.parse(await leave("leaving-turn"))).toEqual({ left: false });
    expect((await carriedLine(harness, "leaving-turn")).extra).toMatchObject({
      ending: "reader-left",
      openTurns: 1,
    });
    held.release();
    await vi.waitFor(() => {
      expect(page.of("staying-turn").text).toContain("A finished answer.");
    });
  });

  it("ends every turn of a page whose stream closes", async () => {
    const held = heldModel();
    const harness = await boot(held.model);
    const agent = connections(2);
    const page = await openPage(harness, agent);
    await readAll(await sendTurn(harness, agent, "closing-one"));
    await readAll(await sendTurn(harness, agent, "closing-two"));
    await vi.waitFor(() => {
      expect(held.signals).toHaveLength(2);
    });
    page.close();
    await vi.waitFor(() => {
      expect(held.signals.every((signal) => signal.aborted)).toBe(true);
    });
    expect((await carriedLine(harness, "closing-two")).extra).toMatchObject({
      ending: "page-closed",
    });
    const late = await sendTurn(harness, agent, "late-turn");
    expect(late.statusCode).toBe(409);
    expect(await readAll(late)).toContain(CHAT_TURN_PAGE_UNAVAILABLE);
  });

  it("never starts a turn for a page it does not hold, or that another session opened", async () => {
    const held = heldModel();
    const harness = await boot(held.model);
    const agent = connections(4);
    const unknown = await sendTurn(harness, agent, "unknown-page");
    expect(unknown.statusCode).toBe(409);
    await readAll(unknown);
    const page = await openPage(harness, agent);
    const foreign = await sendTurn(harness, agent, "foreign-turn", STREAM_PATH, {
      Cookie: pairedBrowser.mintCookie(),
    });
    expect(foreign.statusCode).toBe(409);
    await readAll(foreign);
    expect(held.signals).toHaveLength(0);
    expect(page.frames).toHaveLength(0);
  });

  it("refuses a second stream for a page's key and a malformed key", async () => {
    const harness = await boot(heldModel().model);
    const agent = connections(4);
    await openPage(harness, agent);
    for (const key of [PAGE, "short", "bad key with spaces"]) {
      const response = await send(harness, agent, CHAT_TURN_PAGE_PATH, {
        headers: { [CHAT_TURN_PAGE_HEADER]: key },
      });
      expect(response.statusCode).toBe(400);
      await readAll(response);
    }
  });

  it("refuses the turn after a full page and never repeats a running turn", async () => {
    const held = heldModel();
    const harness = await boot(held.model);
    const agent = connections(2);
    await openPage(harness, agent);
    // Buffered turns: the server streams fewer turns at once than a page may carry.
    for (let index = 0; index < CHAT_TURN_PAGE_MAX_TURNS; index += 1) {
      const response = await sendTurn(
        harness,
        agent,
        `full-turn-${String(index)}`,
        "/api/desktop/chat",
      );
      expect(response.statusCode).toBe(202);
      await readAll(response);
    }
    for (const turn of ["full-turn-0", "one-too-many"]) {
      const response = await sendTurn(harness, agent, turn);
      expect(response.statusCode).toBe(409);
      await readAll(response);
    }
  });

  it("answers a route's unexpected failure on the page, with its correlation", async () => {
    const harness = await boot(heldModel().model, {
      modelPortFactory: () => {
        throw new Error("private detail");
      },
    });
    const agent = connections(2);
    const page = await openPage(harness, agent);
    await readAll(await sendTurn(harness, agent, "throwing-turn", "/api/desktop/chat"));
    await vi.waitFor(() => {
      expect(page.of("throwing-turn").ended).toBe(true);
    });
    expect(page.of("throwing-turn").status).toBeGreaterThanOrEqual(500);
    expect(page.of("throwing-turn").text).toContain("throwing-turn");
    expect(page.of("throwing-turn").text).not.toContain("private detail");
  });

  it("answers a turn without a page as before", async () => {
    const held = heldModel();
    held.release();
    const harness = await boot(held.model);
    const response = await send(harness, connections(1), STREAM_PATH, {
      method: "POST",
      headers: { [CORRELATION_HEADER]: "direct-turn" },
      body: turnBody(harness, "direct"),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers[CHAT_TURN_CARRIED_HEADER]).toBeUndefined();
    expect(await readAll(response)).toContain("A finished answer.");
  });
});
