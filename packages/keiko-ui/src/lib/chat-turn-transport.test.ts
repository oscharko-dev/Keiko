import {
  CHAT_TURN_CARRIED,
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_NOT_CARRIED,
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_LEAVE_PATH,
  CHAT_TURN_PAGE_PATH,
  CHAT_TURN_PAGE_UNAVAILABLE,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOriginLocksFixture } from "../test-utils/origin-locks-fixture";
import { CORRELATION_HEADER } from "./bff-correlation";
import {
  acquirePersistentBrowserStreamCapacity,
  admitDirectBrowserStream,
  PERSISTENT_STREAM_CONNECTION_CEILING,
  resetBrowserStreamCapacityForTests,
} from "./browser-stream-capacity";
import { reportClientDiagnostic } from "./client-diagnostics";
import { openChatTurnLane, sendChatTurn } from "./chat-turn-transport";

vi.mock("./client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const TURN_PATH = "/api/desktop/chat";

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
  readonly headers: Headers;
}

/**
 * The server's side of the contract (keiko-server chat-turn-page.ts): it opens one stream per page
 * key, answers a turn for that page short, and frames the turn's response on the stream. Like
 * `fetch`, it rejects a request whose signal aborts.
 */
class ChatPageServer {
  public readonly sent: Sent[] = [];
  public pageAnswer: () => Response | Promise<Response> = () => this.openStream();
  public turnAnswer: (sent: Sent) => Response | Promise<Response> = () =>
    new Response(null, { status: 202, headers: { [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_CARRIED } });
  public left: boolean[] = [];
  public leaveStatus = 200;
  public openPages = 0;
  private stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  private readonly encoder = new TextEncoder();

  public readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const sent = { url, init, headers: new Headers(init.headers) };
    this.sent.push(sent);
    init.signal?.throwIfAborted();
    if (url === CHAT_TURN_PAGE_PATH) return this.answerPage(init.signal);
    if (url === CHAT_TURN_PAGE_LEAVE_PATH)
      return Response.json({ left: this.left.shift() ?? true }, { status: this.leaveStatus });
    return this.turnAnswer(sent);
  };

  public of(url: string): Sent[] {
    return this.sent.filter((sent) => sent.url === url);
  }

  public frame(event: string, data: Record<string, unknown>): void {
    this.raw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  public raw(text: string): void {
    this.stream?.enqueue(this.encoder.encode(text));
  }

  public answer(key: string, status: number, text: string, contentType = "application/json"): void {
    this.frame("mux-head", {
      key,
      status,
      headers: { "content-type": contentType, "x-keiko-correlation-id": key },
    });
    this.frame("mux", { key, text });
    this.frame("mux-end", { key });
  }

  public dropPage(): void {
    this.stream?.error(new TypeError("connection reset"));
    this.openPages -= 1;
  }

  private async answerPage(signal: AbortSignal | null | undefined): Promise<Response> {
    const response = await this.pageAnswer();
    signal?.addEventListener("abort", () => {
      this.openPages -= 1;
      this.stream?.error(signal.reason);
      this.stream = undefined;
    });
    return response;
  }

  private openStream(): Response {
    this.openPages += 1;
    const body = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        this.stream = controller;
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  }
}

let server: ChatPageServer;

beforeEach(() => {
  server = new ChatPageServer();
  vi.stubGlobal("fetch", server.fetch);
});

afterEach(async () => {
  // A turn a test left open ends with its page, so the next test opens its own.
  if (server.openPages > 0) server.dropPage();
  await new Promise((resolve) => {
    vi.useRealTimers();
    setTimeout(resolve, 0);
  });
  vi.unstubAllGlobals();
  resetBrowserStreamCapacityForTests();
  vi.mocked(reportClientDiagnostic).mockClear();
});

function turn(key: string, signal?: AbortSignal): RequestInit {
  return {
    method: "POST",
    body: "{}",
    headers: { [CORRELATION_HEADER]: key, "X-Keiko-CSRF": "1" },
    signal: signal ?? null,
  };
}

/** Keeps the page's connection open beside the turn a test is about. */
function holdOpen(): ReturnType<typeof openChatTurnLane> {
  return openChatTurnLane(new AbortController().signal, {
    correlationId: "holder",
    onWaiting: () => undefined,
  });
}

async function sentTurns(count: number, url = TURN_PATH): Promise<void> {
  await vi.waitFor(() => {
    expect(server.of(url)).toHaveLength(count);
  });
}

describe("one connection for every Chat turn", () => {
  it("carries five buffered turns on one page stream and gives it back afterwards", async () => {
    const keys = ["turn-1", "turn-2", "turn-3", "turn-4", "turn-5"];
    const answers = keys.map((key) => sendChatTurn(TURN_PATH, turn(key)));
    await sentTurns(5);
    expect(server.of(CHAT_TURN_PAGE_PATH)).toHaveLength(1);
    const pageKey = server.of(CHAT_TURN_PAGE_PATH)[0]?.headers.get(CHAT_TURN_PAGE_HEADER);
    expect(pageKey).toMatch(/^[A-Za-z0-9-]{16,64}$/u);
    for (const sent of server.of(TURN_PATH)) {
      expect(sent.headers.get(CHAT_TURN_PAGE_HEADER)).toBe(pageKey);
      expect(sent.headers.get("X-Keiko-CSRF")).toBe("1");
    }
    // Answered in another order than sent: each caller gets its own answer.
    for (const key of [...keys].reverse()) server.answer(key, 200, JSON.stringify({ key }));
    const responses = await Promise.all(answers);
    await expect(Promise.all(responses.map((response) => response.json()))).resolves.toEqual(
      keys.map((key) => ({ key })),
    );
    expect(responses[0]?.headers.get(CORRELATION_HEADER)).toBe("turn-1");
    await vi.waitFor(() => {
      expect(server.openPages).toBe(0);
    });
    expect(server.of(CHAT_TURN_PAGE_LEAVE_PATH)).toHaveLength(0);
  });

  it("delivers a refusal with its status and body", async () => {
    const pending = sendChatTurn(TURN_PATH, turn("refused"));
    await sentTurns(1);
    server.answer("refused", 429, JSON.stringify({ error: { code: "TOO_MANY_STREAMS" } }));
    const response = await pending;
    expect(response.ok).toBe(false);
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({ error: { code: "TOO_MANY_STREAMS" } });
  });

  it("streams a turn's output as it arrives, across cut frames and multi-byte text", async () => {
    const { signal } = new AbortController();
    const lane = await openChatTurnLane(signal, { correlationId: "s", onWaiting: vi.fn() });
    const pending = lane?.send("/api/desktop/chat/stream", turn("streamed", signal));
    await sentTurns(1, "/api/desktop/chat/stream");
    server.frame("mux-head", {
      key: "streamed",
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    const reader = (await pending)?.body?.pipeThrough(new TextDecoderStream()).getReader();
    const framed = `event: mux\ndata: ${JSON.stringify({ key: "streamed", text: "Grüße" })}\n\n`;
    server.raw(framed.slice(0, 20));
    server.raw(framed.slice(20));
    await expect(reader?.read()).resolves.toEqual({ done: false, value: "Grüße" });
    server.frame("mux-end", { key: "streamed" });
    await expect(reader?.read()).resolves.toMatchObject({ done: true });
    expect(server.openPages).toBe(1);
    lane?.release();
    expect(server.openPages).toBe(0);
  });

  it("ends one cancelled turn on the server and keeps the others", async () => {
    const stop = new AbortController();
    const stopped = sendChatTurn(TURN_PATH, turn("stopped", stop.signal));
    const kept = sendChatTurn(TURN_PATH, turn("kept"));
    await sentTurns(2);
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => {
      expect(server.of(CHAT_TURN_PAGE_LEAVE_PATH)).toHaveLength(1);
    });
    const leave = server.of(CHAT_TURN_PAGE_LEAVE_PATH)[0];
    expect(leave?.init.body).toBe(JSON.stringify({ turn: "stopped" }));
    expect(leave?.headers.get("X-Keiko-CSRF")).toBe("1");
    server.answer("kept", 200, "{}");
    expect((await kept).status).toBe(200);
  });

  it("errors the body of a cancelled stream as fetch does", async () => {
    const stop = new AbortController();
    const pending = sendChatTurn(TURN_PATH, turn("body", stop.signal));
    await sentTurns(1);
    server.frame("mux-head", { key: "body", status: 200, headers: {} });
    const response = await pending;
    const read = response.text();
    stop.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  });

  it("asks again when a cancelled turn had not reached the server yet", async () => {
    vi.useFakeTimers();
    server.left = [false, true];
    server.turnAnswer = ({ init }): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      });
    const stop = new AbortController();
    const pending = sendChatTurn(TURN_PATH, turn("racing", stop.signal));
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    // Another turn keeps the page open while the cancelled one is left.
    const other = sendChatTurn(TURN_PATH, turn("other"));
    other.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(server.of(CHAT_TURN_PAGE_LEAVE_PATH)).toHaveLength(2);
  });

  it("reports a cancelled turn the server refuses to end", async () => {
    vi.useFakeTimers();
    server.leaveStatus = 403;
    const other = sendChatTurn(TURN_PATH, turn("other"));
    other.catch(() => undefined);
    const stop = new AbortController();
    const pending = sendChatTurn(TURN_PATH, turn("kept-running", stop.signal));
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.of(CHAT_TURN_PAGE_LEAVE_PATH)).toHaveLength(4);
    expect(server.of(CHAT_TURN_PAGE_LEAVE_PATH)[0]?.init.keepalive).toBe(true);
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "[keiko] a cancelled chat turn could not be left",
      expect.objectContaining({ errorKind: "authority-denied" }),
    );
  });

  it("leaves a turn whose request failed after it may have arrived", async () => {
    server.turnAnswer = (): Promise<Response> => Promise.reject(new TypeError("reset"));
    const other = holdOpen();
    await expect(sendChatTurn(TURN_PATH, turn("reset"))).rejects.toBeInstanceOf(TypeError);
    await sentTurns(1, CHAT_TURN_PAGE_LEAVE_PATH);
    expect(server.of(TURN_PATH)).toHaveLength(1);
    (await other)?.release();
  });

  it("ends a turn whose answer never began, and drops frames it cannot place", async () => {
    const pending = sendChatTurn(TURN_PATH, turn("no-head"));
    await sentTurns(1);
    server.raw("event: mux\ndata: {broken\n\n");
    server.raw('event: mux\ndata: {"text":"for nobody"}\n\n');
    server.frame("mux", { key: "someone-else", text: "x" });
    server.frame("mux-end", { key: "no-head" });
    await expect(pending).rejects.toBeInstanceOf(TypeError);
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(2);
  });

  it("lets the server settle a turn whose reader stopped at its terminal event", async () => {
    vi.useFakeTimers();
    const pending = sendChatTurn(TURN_PATH, turn("terminal"));
    await vi.advanceTimersByTimeAsync(0);
    server.frame("mux-head", { key: "terminal", status: 200, headers: {} });
    const response = await pending;
    await response.body?.cancel();
    await vi.advanceTimersByTimeAsync(500);
    server.frame("mux-end", { key: "terminal" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.of(CHAT_TURN_PAGE_LEAVE_PATH)).toHaveLength(0);
    expect(server.openPages).toBe(0);
  });

  it("leaves a turn the server keeps running after its reader stopped", async () => {
    vi.useFakeTimers();
    const pending = sendChatTurn(TURN_PATH, turn("abandoned"));
    await vi.advanceTimersByTimeAsync(0);
    server.frame("mux-head", { key: "abandoned", status: 200, headers: {} });
    await (await pending).body?.cancel();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.of(CHAT_TURN_PAGE_LEAVE_PATH)).toHaveLength(1);
  });

  it("fails open turns once when the connection drops, and opens a new one for the next", async () => {
    const first = sendChatTurn(TURN_PATH, turn("first"));
    const second = sendChatTurn(TURN_PATH, turn("second"));
    await sentTurns(2);
    server.dropPage();
    await expect(first).rejects.toBeInstanceOf(TypeError);
    await expect(second).rejects.toBeInstanceOf(TypeError);
    // Never sent again: the server may have run them.
    expect(server.of(TURN_PATH)).toHaveLength(2);
    expect(reportClientDiagnostic).toHaveBeenCalledOnce();
    const next = sendChatTurn(TURN_PATH, turn("next"));
    await sentTurns(3);
    server.answer("next", 200, "{}");
    expect((await next).status).toBe(200);
    expect(server.of(CHAT_TURN_PAGE_PATH)).toHaveLength(2);
  });

  it("never passes a response the server cut for a whole one", async () => {
    const pending = sendChatTurn(TURN_PATH, turn("cut"));
    await sentTurns(1);
    server.frame("mux-head", { key: "cut", status: 200, headers: {} });
    server.frame("mux", { key: "cut", text: "half an answ" });
    const body = (await pending).text();
    server.frame("mux-end", { key: "cut", cut: true });
    await expect(body).rejects.toBeInstanceOf(TypeError);
  });

  it("reads a frame that arrives in pieces, split anywhere", async () => {
    const pending = sendChatTurn(TURN_PATH, turn("pieces"));
    await sentTurns(1);
    server.frame("mux-head", { key: "pieces", status: 200, headers: {} });
    const text = "x".repeat(50);
    const frames = `event: mux\r\ndata: ${JSON.stringify({ key: "pieces", text })}\r\n\r\nevent: mux-end\r\ndata: {"key":"pieces"}\r\n\r\n`;
    for (const character of frames) server.raw(character);
    await expect((await pending).text()).resolves.toBe(text);
  });

  it("gives up a silent connection after four checks and keeps one that beats", async () => {
    vi.useFakeTimers();
    const pending = sendChatTurn(TURN_PATH, turn("silent"));
    const outcome = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(45_000);
    server.raw(": heartbeat\n\n");
    await vi.advanceTimersByTimeAsync(45_000);
    expect(server.openPages).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toBeInstanceOf(TypeError);
    expect(server.openPages).toBe(0);
  });
});

describe("a Chat turn the page cannot carry", () => {
  it("goes directly, once, when the server offers no page stream", async () => {
    server.pageAnswer = (): Response => new Response(null, { status: 404 });
    server.turnAnswer = (): Response => Response.json({ direct: true });
    const init = turn("direct");
    await expect((await sendChatTurn(TURN_PATH, init)).json()).resolves.toEqual({ direct: true });
    expect(server.of(TURN_PATH)).toHaveLength(1);
    expect(server.of(TURN_PATH)[0]?.init).toBe(init);
  });

  it("goes directly when the server refused to carry it, and only then", async () => {
    const refusal = (code: string, headers = {}): Response =>
      Response.json({ error: { code, message: "refused" } }, { status: 409, headers });
    server.turnAnswer = ({ headers }): Response =>
      headers.has(CHAT_TURN_PAGE_HEADER)
        ? refusal(CHAT_TURN_PAGE_UNAVAILABLE, { [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_NOT_CARRIED })
        : Response.json({ direct: true });
    expect((await sendChatTurn(TURN_PATH, turn("page-lost"))).status).toBe(200);
    expect(server.of(TURN_PATH)).toHaveLength(2);

    server.turnAnswer = (): Response => refusal("CHAT_CLOSED");
    const closed = await sendChatTurn(TURN_PATH, turn("closed"));
    expect(closed.status).toBe(409);
    await expect(closed.json()).resolves.toMatchObject({ error: { code: "CHAT_CLOSED" } });
    expect(server.of(TURN_PATH)).toHaveLength(3);
  });

  it("takes a connection slot of its own for a streamed turn the page refused", async () => {
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    server.turnAnswer = ({ headers }): Response =>
      headers.has(CHAT_TURN_PAGE_HEADER)
        ? new Response(null, {
            status: 409,
            headers: { [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_NOT_CARRIED },
          })
        : Response.json({ direct: true });
    const lane = await openChatTurnLane(new AbortController().signal, {
      correlationId: "refused",
      onWaiting: vi.fn(),
    });
    if (lane === null) throw new Error("the lane was not opened");
    await expect(lane.send(TURN_PATH, turn("refused"))).resolves.toBeUndefined();
    const send = await lane.direct();
    expect((await send?.(TURN_PATH, turn("refused")))?.status).toBe(200);
    // Its own slot is held now, and the page gave its slot back.
    expect(server.openPages).toBe(0);
    const others = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING }, () => {
      const started = vi.fn();
      return { started, admission: admitDirectBrowserStream(started) };
    });
    await vi.waitFor(() => {
      expect(others.filter(({ started }) => started.mock.calls.length > 0)).toHaveLength(
        PERSISTENT_STREAM_CONNECTION_CEILING - 1,
      );
    });
    lane.release();
    await vi.waitFor(() => {
      expect(others.every(({ started }) => started.mock.calls.length > 0)).toBe(true);
    });
    for (const { admission } of others) admission.release();
  });

  it("gets a slot for a refused turn at once while the page and other streams hold them all", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    const { signal } = new AbortController();
    // Another chat still answers on the page, so the page keeps its slot.
    const busy = await openChatTurnLane(signal, { correlationId: "busy", onWaiting: vi.fn() });
    const pool = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING - 1 }, () =>
      acquirePersistentBrowserStreamCapacity(vi.fn(), vi.fn()),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const lane = await openChatTurnLane(signal, { correlationId: "own", onWaiting: vi.fn() });
    const opened = vi.fn();
    const direct = lane?.direct().then(opened);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(opened).toHaveBeenCalledOnce();
    await direct;
    lane?.release();
    busy?.release();
    for (const release of pool) release();
  });

  it("does not send a turn that was cancelled while it waited", async () => {
    server.pageAnswer = (): Promise<Response> => new Promise(() => undefined);
    const stop = new AbortController();
    const buffered = sendChatTurn(TURN_PATH, turn("waiting", stop.signal));
    const lane = openChatTurnLane(stop.signal, { correlationId: "w", onWaiting: vi.fn() });
    stop.abort();
    await expect(buffered).rejects.toMatchObject({ name: "AbortError" });
    await expect(lane).resolves.toBeNull();
    expect(server.of(TURN_PATH)).toHaveLength(0);
  });

  it("does not hold a buffered turn back while every connection slot is taken", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    const held = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING }, () =>
      admitDirectBrowserStream(() => undefined),
    );
    let answer: (response: Response) => void = () => undefined;
    server.turnAnswer = (): Promise<Response> =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const pending = sendChatTurn(TURN_PATH, turn("impatient"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.of(TURN_PATH)).toHaveLength(1);
    for (const admission of held) admission.release();
    // While its model works, the page nobody waits for any more takes no slot once one is free.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.of(CHAT_TURN_PAGE_PATH)).toHaveLength(0);
    answer(Response.json({ direct: true }));
    expect((await pending).status).toBe(200);
  });

  it("closes the page it was refused by before the direct turn runs", async () => {
    server.turnAnswer = ({ headers }): Response | Promise<Response> =>
      headers.has(CHAT_TURN_PAGE_HEADER)
        ? new Response(null, {
            status: 409,
            headers: { [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_NOT_CARRIED },
          })
        : new Promise(() => undefined);
    void sendChatTurn(TURN_PATH, turn("refused"));
    await sentTurns(2);
    expect(server.openPages).toBe(0);
  });

  it("goes directly when the page stream is not one, and says so", async () => {
    server.pageAnswer = (): Response => Response.json({}, { status: 500 });
    server.turnAnswer = (): Response => Response.json({ direct: true });
    expect((await sendChatTurn(TURN_PATH, turn("no-page"))).status).toBe(200);
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("(500)"),
      expect.objectContaining({ errorKind: "unavailable" }),
    );
  });

  it("does not send a turn whose caller had already left", async () => {
    const left = AbortSignal.abort(new DOMException("gone", "AbortError"));
    await expect(sendChatTurn(TURN_PATH, turn("left", left))).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(server.of(TURN_PATH)).toHaveLength(0);
  });
});
