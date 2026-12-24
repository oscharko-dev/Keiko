// Which requests share the page's one Chat connection, driven through the functions the interface
// calls: the transport itself is proven in `chat-turn-transport.test.ts`.
import {
  CHAT_TURN_CARRIED,
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_NOT_CARRIED,
  CHAT_TURN_PAGE_HEADER,
  CHAT_TURN_PAGE_PATH,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOriginLocksFixture } from "../test-utils/origin-locks-fixture";
import {
  askGrounded,
  DESKTOP_CHAT_STREAM_IDLE_LIMIT_MS,
  regenerateDesktopChat,
  sendDesktopChat,
  sendDesktopChatStream,
  type StreamHandlers,
} from "./api";
import { CORRELATION_HEADER } from "./bff-correlation";
import {
  admitDirectBrowserStream,
  PERSISTENT_STREAM_CONNECTION_CEILING,
  resetBrowserStreamCapacityForTests,
  STREAM_WAITING_THRESHOLD_MS,
} from "./browser-stream-capacity";
import { setClientDiagnosticWriter, type ClientDiagnosticMeta } from "./client-diagnostics";

const INPUT = { chatId: "c1", projectPath: "/repo", content: "hello" };

interface Sent {
  readonly url: string;
  readonly headers: Headers;
}

let sent: Sent[];
let reports: ClientDiagnosticMeta[];
let page: ReadableStreamDefaultController<Uint8Array> | undefined;
/** What the server does with a turn that names its page. */
let carrying: boolean;
/** Holds the server's refusal to carry a turn back until the test lets it go. */
let refusing: Promise<void>;

function pageStream(signal: AbortSignal | null | undefined): Response {
  const body = new ReadableStream<Uint8Array>({
    start: (controller): void => {
      page = controller;
    },
  });
  signal?.addEventListener("abort", () => page?.error(signal.reason));
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

/** Answers on the page's stream what the route itself would have answered. */
function answerOnPage(key: string): void {
  const frames = [
    ["mux-head", { key, status: 200, headers: { "content-type": "application/json" } }],
    ["mux", { key, text: JSON.stringify({ via: "page" }) }],
    ["mux-end", { key }],
  ] as const;
  for (const [event, data] of frames)
    page?.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
}

const short = (carried: string, status: number): Response =>
  new Response(null, { status, headers: { [CHAT_TURN_CARRIED_HEADER]: carried } });

const DONE = `event: cancelled\ndata: {"correlationId":"c"}\n\n`;

function respond(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  sent.push({ url, headers });
  if (url === CHAT_TURN_PAGE_PATH) return Promise.resolve(pageStream(init.signal));
  if (!headers.has(CHAT_TURN_PAGE_HEADER))
    return Promise.resolve(
      url.endsWith("/stream")
        ? new Response(DONE, { headers: { "Content-Type": "text/event-stream" } })
        : Response.json({ via: "direct" }),
    );
  if (!carrying) return refusing.then(() => short(CHAT_TURN_NOT_CARRIED, 409));
  queueMicrotask(() => {
    answerOnPage(headers.get(CORRELATION_HEADER) ?? "");
  });
  return Promise.resolve(short(CHAT_TURN_CARRIED, 202));
}

const turnsSent = (): Sent[] => sent.filter(({ url }) => url !== CHAT_TURN_PAGE_PATH);

beforeEach(() => {
  sent = [];
  reports = [];
  carrying = true;
  refusing = Promise.resolve();
  vi.stubGlobal("fetch", vi.fn(respond));
  setClientDiagnosticWriter((_message, meta) => {
    if (meta !== undefined) reports.push(meta);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetBrowserStreamCapacityForTests();
});

describe("a Chat turn that is answered in one piece", () => {
  it.each([
    ["a question", "/api/desktop/chat", (): Promise<unknown> => sendDesktopChat(INPUT)],
    [
      "another answer",
      "/api/desktop/chat/regenerate",
      (): Promise<unknown> => regenerateDesktopChat({ ...INPUT, assistantMessageId: "m1" }),
    ],
    [
      "a question about connected sources",
      "/api/chats/messages/grounded",
      (): Promise<unknown> => askGrounded({ chatId: "c1", content: "hello" }),
    ],
  ] as const)("shares the page's connection for %s", async (_name, path, ask) => {
    await expect(ask()).resolves.toEqual({ via: "page" });
    expect(turnsSent().map(({ url }) => url)).toEqual([path]);
    expect(turnsSent()[0]?.headers.get(CHAT_TURN_PAGE_HEADER)).toBeTruthy();
  });

  it("goes directly, reported, when the transport cannot be loaded", async () => {
    vi.resetModules();
    vi.doMock("./chat-turn-transport", () => {
      throw new Error("chunk is gone");
    });
    try {
      const diagnostics = await import("./client-diagnostics");
      diagnostics.setClientDiagnosticWriter((_message, meta) => {
        if (meta !== undefined) reports.push(meta);
      });
      const api = await import("./api");
      await expect(api.sendDesktopChat(INPUT)).resolves.toEqual({ via: "direct" });
      expect(sent).toHaveLength(1);
      expect(reports).toMatchObject([{ errorKind: "unavailable" }]);
    } finally {
      vi.doUnmock("./chat-turn-transport");
      vi.resetModules();
    }
  });
});

describe("a streamed Chat turn the page cannot carry", () => {
  it("may wait for a connection of its own for longer than a silent server may stay silent", async () => {
    await import("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire");
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    carrying = false;
    const handlers = {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onCancelled: vi.fn(),
      onConnectionWaiting: vi.fn(),
    } satisfies StreamHandlers;
    let refuse: () => void = () => undefined;
    refusing = new Promise((resolve) => {
      refuse = resolve;
    });
    const takeSlot = (): ReturnType<typeof admitDirectBrowserStream> =>
      admitDirectBrowserStream(() => undefined);
    // Every slot but one is taken; the page gets the last, and one more stream waits for it.
    const others = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING - 1 }, takeSlot);
    await vi.advanceTimersByTimeAsync(1);
    const pending = sendDesktopChatStream(INPUT, new AbortController().signal, handlers);
    await vi.waitFor(() => {
      expect(turnsSent()).toHaveLength(1);
    });
    others.push(takeSlot());
    await vi.advanceTimersByTimeAsync(1);
    refuse();
    // The refusal is read in real promise steps, which advancing the clock at once would overtake.
    for (let step = 0; step < 50; step += 1) await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(STREAM_WAITING_THRESHOLD_MS);
    expect(handlers.onConnectionWaiting).toHaveBeenCalledOnce();
    expect(handlers.onConnectionWaiting.mock.calls[0]?.[0]).toBe(true);
    await vi.advanceTimersByTimeAsync(DESKTOP_CHAT_STREAM_IDLE_LIMIT_MS * 2);
    expect(turnsSent()).toHaveLength(1);

    others.pop()?.release();
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(turnsSent()).toHaveLength(2);
    expect(handlers.onCancelled).toHaveBeenCalledOnce();
    for (const other of others) other.release();
  });

  it("is cancelled, never sent again, when the person stops it during that wait", async () => {
    await import("@oscharko-dev/keiko-contracts/runtime/desktop-chat-stream-wire");
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    carrying = false;
    const handlers = {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onCancelled: vi.fn(),
      onConnectionWaiting: vi.fn(),
    } satisfies StreamHandlers;
    const stop = new AbortController();
    let refuse: () => void = () => undefined;
    refusing = new Promise((resolve) => {
      refuse = resolve;
    });
    const takeSlot = (): ReturnType<typeof admitDirectBrowserStream> =>
      admitDirectBrowserStream(() => undefined);
    const others = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING - 1 }, takeSlot);
    const pending = sendDesktopChatStream(INPUT, stop.signal, handlers);
    await vi.waitFor(() => {
      expect(turnsSent()).toHaveLength(1);
    });
    others.push(takeSlot());
    refuse();
    for (let step = 0; step < 50; step += 1) await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(STREAM_WAITING_THRESHOLD_MS);
    expect(handlers.onConnectionWaiting).toHaveBeenCalledOnce();
    stop.abort();
    await expect(pending).rejects.toThrow("The chat turn was cancelled before dispatch.");
    expect(turnsSent()).toHaveLength(1);
    expect(handlers.onError).not.toHaveBeenCalled();
    for (const other of others) other.release();
  });
});
