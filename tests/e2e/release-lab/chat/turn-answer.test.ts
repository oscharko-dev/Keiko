// The lab reads a turn's answer from two deliveries: the request's own response up to 1.8.0, and
// the page's stream after it. The carried turns here run through the product's own routes over a
// loopback server, so their frames are the ones a browser receives. Only the browser is a double:
// it hands those bytes on as Chromium's DevTools protocol does.
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest, type ClientRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  carryChatTurn,
  CHAT_TURN_PAGE_ROUTES,
} from "../../../../packages/keiko-server/src/chat-turn-page.js";
import {
  createServerLogger,
  setServerLogger,
} from "../../../../packages/keiko-server/src/observability/index.js";
import { STREAMING } from "../../../../packages/keiko-server/src/route-outcome.js";
import type { RouteContext } from "../../../../packages/keiko-server/src/routes.js";
import { openSseResponse } from "../../../../packages/keiko-server/src/sse.js";
import { resetServerLogger } from "../../../support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../support/buffered-server-log.js";
import {
  answerToChatTurn,
  carriedTurnRequests,
  chatTurnAnswer,
  chatTurnClosures,
  chatTurnLeft,
  isCarriedAnswer,
  observeChatTurnPages,
  onChatTurnAnswer,
  waitForChatTurn,
  type ChatTurnAnswer,
  type ChatTurnRequest,
} from "../../../../scripts/testing/release-lab/chat/turn-answer.mjs";

// The lab's deadlines run on `node:timers`; routed to the globals, a test can drive them.
vi.mock("node:timers", () => ({
  setTimeout: (work: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> =>
    globalThis.setTimeout(work, ms),
  clearTimeout: (timer: ReturnType<typeof globalThis.setTimeout>): void => {
    globalThis.clearTimeout(timer);
  },
}));

const TURN_PATH = "/api/desktop/chat/stream";
const CORRELATION = "x-keiko-correlation-id";
const PAGE_KEY = "page-0123456789abcdef";
// The product opens every event stream with a comment, before the route's own events.
const OPENED = ": open\n\n";
const STREAM = 'event: token\ndata: {"text":"Grüße 🌧"}\n\nevent: done\ndata: {"ok":true}\n\n';

let server: Server | undefined;
let origin = "";
let sink: BufferedServerLogSink;
const clients: ClientRequest[] = [];
const held = new Map<string, () => void>();

/** What a turn's route does, chosen by the turn's `x-play` header. */
const plays: Record<string, (ctx: RouteContext) => void> = {
  stream(ctx) {
    openSseResponse(ctx.res, { correlationId: ctx.correlationId });
    ctx.res.end(STREAM);
  },
  refuse(ctx) {
    ctx.res.statusCode = 400;
    ctx.res.setHeader("content-type", "application/json; charset=utf-8");
    ctx.res.end(JSON.stringify({ error: { code: "CONVERSATION_MODEL_NOT_READY" } }));
  },
  cut(ctx) {
    openSseResponse(ctx.res, { correlationId: ctx.correlationId });
    ctx.res.write("event: token\ndata: {}\n\n");
    ctx.res.destroy();
  },
  begin(ctx) {
    openSseResponse(ctx.res, { correlationId: ctx.correlationId });
    ctx.res.write("event: token\ndata: {}\n\n");
    held.set(ctx.correlationId ?? "", () => {
      ctx.res.end();
    });
  },
  hold(ctx) {
    held.set(ctx.correlationId ?? "", () => {
      plays.stream?.(ctx);
    });
  },
};

async function route(ctx: RouteContext): Promise<void> {
  const page = CHAT_TURN_PAGE_ROUTES.find(({ pattern }) => pattern === ctx.url.pathname);
  if (page !== undefined) {
    const outcome = await page.handler(ctx, {} as Parameters<typeof page.handler>[1]);
    if (outcome === STREAMING) return;
    ctx.res.statusCode = outcome.status;
    ctx.res.end(JSON.stringify(outcome.body));
    return;
  }
  ctx.res.setHeader(CORRELATION, ctx.correlationId ?? "");
  const carriage = carryChatTurn(ctx, ctx.url.pathname);
  if (carriage.kind === "refused") {
    ctx.res.statusCode = carriage.result.status;
    for (const [name, value] of Object.entries(carriage.result.headers ?? {}))
      ctx.res.setHeader(name, value);
    ctx.res.end();
    return;
  }
  const turn = carriage.kind === "carried" ? carriage.ctx : ctx;
  turn.req.resume();
  const name = String(ctx.req.headers["x-play"]);
  if (Object.hasOwn(plays, name)) plays[name]?.(turn);
}

beforeEach(async () => {
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  server = createServer((req, res) => {
    const correlationId = String(req.headers[CORRELATION]);
    void route({ req, res, url: new URL(req.url ?? "/", origin), params: {}, correlationId });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterEach(async () => {
  resetServerLogger();
  for (const client of clients.splice(0)) client.destroy();
  held.clear();
  await new Promise((resolve) => server?.close(resolve));
});

/** One page's DevTools session: a body streams to it only after it asked for that body. */
class DevToolsSession extends EventEmitter {
  private readonly bodies = new Map<string, { early: Buffer[]; subscribed: boolean }>();
  /** Everything the browser received, whether or not the lab was subscribed. */
  public received = "";
  /** When the browser acts on a subscription, and when its reply reaches the lab. */
  public subscribing: Promise<void> = Promise.resolve();
  public replying: Promise<void> = Promise.resolve();

  public async send(method: string, params?: { requestId: string }): Promise<object> {
    const body = this.bodies.get(params?.requestId ?? "");
    if (method !== "Network.streamResourceContent" || body === undefined) return {};
    await this.subscribing;
    const bufferedData = Buffer.concat(body.early).toString("base64");
    body.subscribed = true;
    // Later chunks overtake this reply, as events may.
    await this.replying;
    return { bufferedData };
  }

  public open(requestId: string, url: string, status: number): void {
    this.bodies.set(requestId, { early: [], subscribed: false });
    this.emit("Network.responseReceived", { requestId, response: { url, status } });
  }

  /** Splits what arrived into pieces of seven bytes: inside frames, line ends and characters. */
  public data(requestId: string, chunk: Buffer): void {
    for (let at = 0; at < chunk.length; at += 7) this.piece(requestId, chunk.subarray(at, at + 7));
    this.received += chunk.toString("latin1");
  }

  public piece(requestId: string, piece: Buffer): void {
    const body = this.bodies.get(requestId);
    if (body?.subscribed !== true) body?.early.push(piece);
    this.emit("Network.dataReceived", {
      requestId,
      ...(body?.subscribed === true ? { data: piece.toString("base64") } : {}),
    });
  }
}

interface Sent {
  readonly request: ChatTurnRequest;
  readonly client: ClientRequest;
}

class TestPage extends EventEmitter {
  public readonly session = new DevToolsSession();
  private requests = 0;

  public url(): string {
    return origin + "/";
  }

  public waitForResponse(
    matches: (response: ChatTurnAnswer) => boolean,
    { timeout }: { readonly timeout: number },
  ): Promise<ChatTurnAnswer> {
    return vi.waitFor(
      () => {
        const found = this.responses.find(matches);
        if (found === undefined) throw new Error("no such response");
        return found;
      },
      { timeout },
    );
  }

  private readonly responses: ChatTurnAnswer[] = [];

  /** Sends one request as the page does; `streamed` hands its body to the DevTools session. */
  public send(
    method: "GET" | "POST",
    path: string,
    headers: Record<string, string>,
    body?: object,
  ): Sent {
    const id = `request-${String((this.requests += 1))}`;
    let settle: (response: ChatTurnAnswer | null) => void = () => undefined;
    const settled = new Promise<ChatTurnAnswer | null>((resolve) => {
      settle = resolve;
    });
    let failure: { readonly errorText: string } | null = null;
    const request: ChatTurnRequest & { postDataJSON(): unknown } = {
      method: () => method,
      url: () => origin + path,
      headers: () => headers,
      failure: () => failure,
      frame: () => ({ page: () => this }),
      response: () => settled,
      postDataJSON: () => body,
    };
    this.emit("request", request);
    const client = httpRequest(origin + path, { method, headers }, (reply) => {
      const chunks: Buffer[] = [];
      const ended = new Promise<string>((resolve) => {
        reply.on("end", () => {
          resolve(Buffer.concat(chunks).toString());
        });
      });
      if (path === CHAT_TURN_PAGE_PATH) this.session.open(id, origin + path, reply.statusCode ?? 0);
      reply.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        if (path === CHAT_TURN_PAGE_PATH) this.session.data(id, chunk);
      });
      reply.on("error", () => undefined);
      // Chromium reports a body that broke off as failed, not as finished.
      reply.on("close", () => {
        const ending = reply.complete ? "Network.loadingFinished" : "Network.loadingFailed";
        this.session.emit(ending, { requestId: id });
      });
      const response = playwrightResponse(request, reply.statusCode ?? 0, reply.headers, ended);
      this.responses.push(response);
      this.emit("response", response);
      settle(response);
    });
    client.on("error", () => {
      failure = { errorText: "net::ERR_ABORTED" };
      this.emit("requestfailed", request);
      settle(null);
    });
    client.end(body === undefined ? undefined : JSON.stringify(body));
    clients.push(client);
    return { request, client };
  }
}

function playwrightResponse(
  request: ChatTurnRequest,
  status: number,
  headers: object,
  ended: Promise<string>,
): ChatTurnAnswer {
  const values = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, String(value)]),
  );
  return {
    request: () => request,
    url: () => request.url(),
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => values,
    headerValue: (name) => Promise.resolve(values[name.toLowerCase()] ?? null),
    text: () => ended,
    json: async () => JSON.parse(await ended) as unknown,
  };
}

function observedPage(): TestPage {
  const page = new TestPage();
  const context = Object.assign(new EventEmitter(), {
    newCDPSession: (target: TestPage) => Promise.resolve(target.session),
  });
  observeChatTurnPages(context);
  context.emit("page", page);
  return page;
}

async function openedPage(page = observedPage()): Promise<{ page: TestPage; stream: Sent }> {
  const stream = page.send("GET", CHAT_TURN_PAGE_PATH, {
    [CORRELATION]: "page-request",
    [CHAT_TURN_PAGE_HEADER]: PAGE_KEY,
  });
  await stream.request.response();
  return { page, stream };
}

interface Gate {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

function gate(): Gate {
  const settlers: Pick<Gate, "resolve" | "reject">[] = [];
  const promise = new Promise<void>((resolve, reject) => settlers.push({ resolve, reject }));
  const [settler] = settlers;
  if (settler === undefined) throw new Error("a promise runs its executor at once");
  return { promise, ...settler };
}

/** One frame the server would not send here, on the page's own stream unless named otherwise. */
function inject(page: TestPage, event: string, value: object, requestId = "request-1"): void {
  const frame = `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
  page.session.piece(requestId, Buffer.from(frame));
}

function sendTurn(page: TestPage, turn: string, play: string, carried = true): Sent {
  const headers = {
    [CORRELATION]: turn,
    "x-play": play,
    ...(carried ? { [CHAT_TURN_PAGE_HEADER]: PAGE_KEY } : {}),
  };
  return page.send("POST", TURN_PATH, headers, { content: "Hello" });
}

describe.each([
  { delivery: "the request itself, as up to 1.8.0", carried: false },
  { delivery: "the page's stream", carried: true },
])("a turn answered on $delivery", ({ carried }) => {
  it("reads the same status, headers and whole body", async () => {
    const { page } = await openedPage();
    const answered = waitForChatTurn(page, (request) => request.url().endsWith(TURN_PATH));
    sendTurn(page, "streamed-turn", "stream", carried);
    const answer = await answered;
    expect(isCarriedAnswer(answer)).toBe(carried);
    expect([answer.status(), answer.ok()]).toEqual([200, true]);
    expect(await answer.headerValue("X-Keiko-Correlation-Id")).toBe("streamed-turn");
    expect(answer.headers()["content-type"]).toContain("text/event-stream");
    expect(await answer.text()).toBe(OPENED + STREAM);
  });

  it("reads a refusal as a refusal, not as an accepted turn", async () => {
    const { page } = await openedPage();
    const { request } = sendTurn(page, "refused-turn", "refuse", carried);
    const answer = await answerToChatTurn(request);
    expect([answer.status(), answer.ok()]).toEqual([400, false]);
    expect(await answer.json()).toEqual({ error: { code: "CONVERSATION_MODEL_NOT_READY" } });
  });

  it("reports the answer's own status to an observer until it stops", async () => {
    const { page } = await openedPage();
    const seen: number[] = [];
    const stop = onChatTurnAnswer(page, {
      answered: (answer) => {
        if (answer.request().method() === "POST") seen.push(answer.status());
      },
    });
    await answerToChatTurn(sendTurn(page, "observed-turn", "refuse", carried).request);
    await vi.waitFor(() => {
      expect(seen).toEqual([400]);
    });
    stop();
    await answerToChatTurn(sendTurn(page, "unobserved-turn", "stream", carried).request);
    expect(seen).toEqual([400]);
  });
});

describe("what the page's stream sent around the subscription to it", () => {
  it("is read in the order the browser received it", async () => {
    const page = observedPage();
    const [subscribed, replied] = [gate(), gate()];
    page.session.subscribing = subscribed.promise;
    page.session.replying = replied.promise;
    await openedPage(page);
    const answersReceived = (count: number): Promise<void> =>
      vi.waitFor(() => {
        expect(page.session.received.split("event: mux-end")).toHaveLength(count + 1);
      });
    const before = sendTurn(page, "early-turn", "refuse").request;
    await answersReceived(1);
    subscribed.resolve();
    await subscribed.promise;
    const between = sendTurn(page, "early-turn", "stream").request;
    await answersReceived(2);
    replied.resolve();
    expect((await answerToChatTurn(before)).status()).toBe(400);
    expect(await (await answerToChatTurn(between)).text()).toBe(OPENED + STREAM);
  });

  it("fails when the browser refuses the subscription", async () => {
    const page = observedPage();
    const subscribed = gate();
    page.session.subscribing = subscribed.promise;
    await openedPage(page);
    const { request } = sendTurn(page, "unread-turn", "stream");
    await request.response();
    const answered = expect(answerToChatTurn(request)).rejects.toThrow("chat-turn-answer-lost");
    subscribed.reject(new Error("No resource with given identifier found"));
    await answered;
  });
});

describe("a turn whose answer cannot be told apart", () => {
  it("fails when two answers claim one request", async () => {
    const { page } = await openedPage();
    const answer = await answerToChatTurn(sendTurn(page, "claimed-turn", "begin").request);
    inject(page, "mux-head", { key: "claimed-turn", status: 200, headers: {} });
    await expect(answer.text()).rejects.toThrow("chat-turn-answer-ambiguous");
  });

  it("fails after a request of its name ended without a response", async () => {
    const { page } = await openedPage();
    const { request } = sendTurn(page, "doubtful-turn", "refuse");
    await request.response();
    page.emit("requestfailed", request);
    await expect(answerToChatTurn(request)).rejects.toThrow("chat-turn-answer-ambiguous");
  });

  it("fails on an answer longer than the lab holds", async () => {
    const { page } = await openedPage();
    const answer = await answerToChatTurn(sendTurn(page, "long-turn", "begin").request);
    inject(page, "mux", { key: "long-turn", text: "x".repeat(8 * 1024 ** 2) });
    await expect(answer.text()).rejects.toThrow("chat-turn-answer-oversized");
  });

  it("ignores a stream of the same path on another origin", async () => {
    const { page } = await openedPage();
    const { request } = sendTurn(page, "own-turn", "hold");
    await request.response();
    page.session.open("foreign", "https://elsewhere.invalid" + CHAT_TURN_PAGE_PATH, 200);
    await page.session.send("Network.streamResourceContent", { requestId: "foreign" });
    inject(page, "mux-head", { key: "own-turn", status: 500, headers: {} }, "foreign");
    held.get("own-turn")?.();
    expect((await answerToChatTurn(request)).status()).toBe(200);
  });
});

describe("a turn carried on the page's stream", () => {
  it("does not report an answer that arrives after its observer stopped", async () => {
    const { page } = await openedPage();
    const seen: number[] = [];
    const stop = onChatTurnAnswer(page, { answered: (answer) => seen.push(answer.status()) });
    const { request } = sendTurn(page, "late-turn", "hold");
    await request.response();
    stop();
    held.get("late-turn")?.();
    await (await answerToChatTurn(request)).text();
    expect(seen).toEqual([]);
  });

  it("reports an answer to an observer however late it arrives", async () => {
    const { page } = await openedPage();
    const seen: number[] = [];
    const failures: string[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      onChatTurnAnswer(page, {
        answered: (answer) => seen.push(answer.status()),
        failed: (_request, error) => failures.push(error.message),
      });
      await sendTurn(page, "slow-turn", "hold").request.response();
      await vi.advanceTimersByTimeAsync(60_000);
      held.get("slow-turn")?.();
      await vi.waitFor(() => {
        expect([seen, failures]).toEqual([[200], []]);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a direct send that follows an accepted one as another request", async () => {
    const { page } = await openedPage();
    const answer = await answerToChatTurn(sendTurn(page, "resent-turn", "stream").request);
    await sendTurn(page, "resent-turn", "stream", false).request.response();
    expect(carriedTurnRequests(answer)).toBe(2);
  });

  it("counts a direct retry only on the accepted route of that name", async () => {
    const { page } = await openedPage();
    const answer = await answerToChatTurn(sendTurn(page, "shared-key", "stream").request);
    const headers = { [CORRELATION]: "shared-key", "x-play": "refuse" };
    await page.send("POST", "/api/chats", headers, {}).request.response();
    expect(carriedTurnRequests(answer)).toBe(1);
    await page.send("POST", TURN_PATH, headers, {}).request.response();
    expect(carriedTurnRequests(answer)).toBe(2);
  });

  it("does not count the direct send that follows a refusal to carry", async () => {
    const page = observedPage();
    const first = sendTurn(page, "resent-after-refusal", "stream").request;
    await first.response();
    sendTurn(page, "resent-after-refusal", "stream", false);
    await openedPage(page);
    const answer = await answerToChatTurn(sendTurn(page, "resent-after-refusal", "stream").request);
    expect(carriedTurnRequests(answer)).toBe(1);
  });

  it("keeps the end of an answer it gave up on away from the next attempt", async () => {
    const { page } = await openedPage();
    const first = await answerToChatTurn(sendTurn(page, "given-up-turn", "begin").request);
    inject(page, "mux", { key: "given-up-turn", text: "x".repeat(8 * 1024 ** 2) });
    await expect(first.text()).rejects.toThrow("chat-turn-answer-oversized");
    // The server ends the turn the lab no longer reads, and only then runs its name again.
    held.get("given-up-turn")?.();
    await vi.waitFor(() => {
      expect(page.session.received).toContain("event: mux-end");
    });
    const second = await answerToChatTurn(sendTurn(page, "given-up-turn", "stream").request);
    expect(await second.text()).toBe(OPENED + STREAM);
  });

  it("does not take a later attempt of a left turn as left", async () => {
    const { page } = await openedPage();
    const first = sendTurn(page, "left-again-turn", "hold").request;
    await first.response();
    const leave = page.send(
      "POST",
      CHAT_TURN_PAGE_LEAVE_PATH,
      { [CORRELATION]: "leave-again", [CHAT_TURN_PAGE_HEADER]: PAGE_KEY },
      { turn: "left-again-turn" },
    );
    await leave.request.response();
    const second = sendTurn(page, "left-again-turn", "hold").request;
    await second.response();
    expect([chatTurnLeft(first), chatTurnLeft(second)]).toEqual([true, false]);
  });

  it("is not answered by the empty response of its request", async () => {
    const { page } = await openedPage();
    const { request } = sendTurn(page, "held-turn", "hold");
    const accepted = await request.response();
    // What a case saw that read the response itself.
    expect([accepted?.status(), await accepted?.text()]).toEqual([202, ""]);
    await expect(answerToChatTurn(request, { timeout: 40 })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    held.get("held-turn")?.();
    expect(await (await answerToChatTurn(request)).text()).toBe(OPENED + STREAM);
  });

  it("keeps parallel turns apart", async () => {
    const { page } = await openedPage();
    const first = sendTurn(page, "parallel-first", "hold");
    await first.request.response();
    const second = await answerToChatTurn(sendTurn(page, "parallel-second", "refuse").request);
    held.get("parallel-first")?.();
    expect((await answerToChatTurn(first.request)).status()).toBe(200);
    expect(second.status()).toBe(400);
  });

  it("gives each attempt of a repeated turn its own answer", async () => {
    const { page } = await openedPage();
    const refused = sendTurn(page, "repeated-turn", "refuse").request;
    await answerToChatTurn(refused);
    const repeated = sendTurn(page, "repeated-turn", "stream").request;
    const answer = await answerToChatTurn(repeated);
    expect([answer.status(), carriedTurnRequests(answer)]).toEqual([200, 2]);
    expect((await answerToChatTurn(refused)).status()).toBe(400);
  });

  it("fails on an answer that the server cut", async () => {
    const { page } = await openedPage();
    const answer = await answerToChatTurn(sendTurn(page, "cut-turn", "cut").request);
    expect(answer.status()).toBe(200);
    await expect(answer.text()).rejects.toThrow("chat-turn-answer-cut");
  });

  it("fails on an answer that the page's stream lost", async () => {
    const { page, stream } = await openedPage();
    const { request } = sendTurn(page, "lost-turn", "hold");
    await request.response();
    const answered = expect(answerToChatTurn(request)).rejects.toThrow("chat-turn-answer-lost");
    stream.client.destroy();
    await answered;
  });

  it("does not read a turn the page could not carry, and skips to the one sent instead", async () => {
    const page = observedPage();
    const refused: string[] = [];
    onChatTurnAnswer(page, {
      answered: () => undefined,
      refused: (request) => refused.push(request.headers()[CORRELATION] ?? ""),
    });
    const answered = waitForChatTurn(page, () => true);
    const first = await sendTurn(page, "uncarried-turn", "stream").request.response();
    expect(first?.headers()[CHAT_TURN_CARRIED_HEADER]).toBe("0");
    if (first === null) throw new Error("the refused turn has no response");
    await expect(chatTurnAnswer(first)).rejects.toThrow("chat-turn-not-started");
    sendTurn(page, "uncarried-turn", "stream", false);
    expect(await (await answered).text()).toBe(OPENED + STREAM);
    expect(refused).toEqual(["uncarried-turn"]);
  });

  it("tells an observer why an answer was never reported", async () => {
    const { page, stream } = await openedPage();
    const failures: string[] = [];
    onChatTurnAnswer(page, {
      answered: () => undefined,
      failed: (request, error) => {
        failures.push(`${request.headers()[CORRELATION] ?? ""} ${error.message}`);
      },
    });
    await sendTurn(page, "unreported-turn", "hold").request.response();
    stream.client.destroy();
    await vi.waitFor(() => {
      expect(failures).toEqual(["unreported-turn chat-turn-answer-lost"]);
    });
  });

  it("fails when nobody observes its page", async () => {
    const page = new TestPage();
    const stream = page.send("GET", CHAT_TURN_PAGE_PATH, { [CHAT_TURN_PAGE_HEADER]: PAGE_KEY });
    await stream.request.response();
    const { request } = sendTurn(page, "unwatched-turn", "stream");
    await expect(answerToChatTurn(request)).rejects.toThrow("chat-turn-page-unobserved");
  });

  it("tells a turn its reader left from one that still runs", async () => {
    const { page } = await openedPage();
    const { request } = sendTurn(page, "left-turn", "hold");
    await request.response();
    expect(chatTurnLeft(request)).toBe(false);
    const leave = page.send(
      "POST",
      CHAT_TURN_PAGE_LEAVE_PATH,
      { [CORRELATION]: "leave-request", [CHAT_TURN_PAGE_HEADER]: PAGE_KEY },
      { turn: "left-turn" },
    );
    expect(await (await leave.request.response())?.json()).toEqual({ left: true });
    expect(chatTurnLeft(request)).toBe(true);
    await expect(answerToChatTurn(request)).rejects.toThrow("chat-turn-answer-cut");
  });
});

it("gives each request of a repeated turn its own closing line", () => {
  const request = { op: "request", method: "POST", path: TURN_PATH, status: 202 };
  const closing = { op: "chat.turn.carried", correlationId: "repeated-turn" };
  const rows = [
    { ...request, correlationId: "repeated-turn" },
    { ...closing, status: 503, ending: "cut" },
    { ...request, correlationId: "repeated-turn" },
    { ...closing, status: 200, ending: "answered" },
  ];
  const closures = chatTurnClosures(rows, TURN_PATH);
  expect(closures.map(({ status, aborted }) => [status, aborted])).toEqual([
    [503, true],
    [200, false],
  ]);
});

it("reads how a turn closed from the log of either delivery", async () => {
  const { page } = await openedPage();
  await answerToChatTurn(sendTurn(page, "answered-turn", "refuse").request);
  await (await answerToChatTurn(sendTurn(page, "cut-turn", "cut").request)).text().catch(() => "");
  const request = (correlationId: string, status: number): object => ({
    op: "request",
    method: "POST",
    path: TURN_PATH,
    aborted: false,
    correlationId,
    status,
  });
  const rows = [
    request("direct-turn", 200),
    request("answered-turn", 202),
    request("cut-turn", 202),
    request("running-turn", 202),
    { ...request("other-route", 200), path: "/api/chats" },
    ...sink.events.map((event) => ({ ...event, ...event.extra })),
  ] as Parameters<typeof chatTurnClosures>[0];
  expect(
    chatTurnClosures(rows, TURN_PATH).map(({ correlationId, status, aborted }) => ({
      correlationId,
      status,
      aborted,
    })),
  ).toEqual([
    { correlationId: "direct-turn", status: 200, aborted: false },
    { correlationId: "answered-turn", status: 400, aborted: false },
    { correlationId: "cut-turn", status: 200, aborted: true },
  ]);
});

it("does not read a refusal to carry as the closing of a turn", async () => {
  const page = observedPage();
  await sendTurn(page, "unopened-turn", "stream").request.response();
  const request = {
    op: "request",
    method: "POST",
    path: TURN_PATH,
    correlationId: "unopened-turn",
  };
  const rows = [
    ...sink.events.map((event) => ({ ...event, ...event.extra })),
    { ...request, status: 409 },
    // The direct send's own answer, here a conflict of the route's.
    { ...request, status: 409 },
  ] as Parameters<typeof chatTurnClosures>[0];
  expect(chatTurnClosures(rows, TURN_PATH)).toEqual([{ ...request, status: 409 }]);
});
