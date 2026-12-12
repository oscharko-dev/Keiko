// Codex review #5 (2026-12-12): a streamed turn queued behind the same chat's running turn opens its
// stream before the browser's 60 s header watchdog would drop it as a dead connection.
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdQueuedChatStream, QUEUED_STREAM_OPEN_MS } from "./chat-stream-queue.js";
import type { RouteContext } from "./routes.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

function response(): ServerResponse & { readonly heads: number[]; readonly writes: string[] } {
  const res = Object.assign(new EventEmitter(), {
    heads: [] as number[],
    writes: [] as string[],
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status: number): unknown {
      res.heads.push(status);
      res.headersSent = true;
      return res;
    },
    write(chunk: string): boolean {
      res.writes.push(chunk);
      return true;
    },
  });
  return res as unknown as ServerResponse & { readonly heads: number[]; readonly writes: string[] };
}

function routeContext(res: ServerResponse): RouteContext {
  return { res, correlationId: "queued-stream" } as unknown as RouteContext;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a streamed Chat turn queued behind the same chat", () => {
  it("opens its stream and keeps it alive while it still waits", async () => {
    vi.useFakeTimers();
    const res = response();
    const hold = holdQueuedChatStream(routeContext(res), new AbortController());
    await vi.advanceTimersByTimeAsync(QUEUED_STREAM_OPEN_MS - 1);
    expect(res.heads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(res.heads).toEqual([200]);
    expect(hold.opened()).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(res.writes.some((frame) => frame.startsWith(":"))).toBe(true);
    hold.settle();
    const written = res.writes.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(res.writes).toHaveLength(written);
  });

  it("records the opened stream on the Activity Log", async () => {
    vi.useFakeTimers();
    const res = response();
    const lines: ServerLogEvent[] = [];
    const hold = holdQueuedChatStream(
      routeContext(res),
      new AbortController(),
      QUEUED_STREAM_OPEN_MS,
      { write: (line: ServerLogEvent): void => void lines.push(line) },
    );
    await vi.advanceTimersByTimeAsync(QUEUED_STREAM_OPEN_MS);
    hold.settle();
    const [line] = lines;
    if (line === undefined) throw new Error("expected one Activity Log line");
    expect(lines).toHaveLength(1);
    expect(line).toEqual(
      expect.objectContaining({ op: "chat.stream.queued", correlationId: "queued-stream" }),
    );
    expect(
      expectActivityLogProof("chat.stream.queued.emitted-line", formatActivityLogProofLine(line)),
    ).toEqual(expect.objectContaining({ state: "opened", waitedMs: QUEUED_STREAM_OPEN_MS }));
  });

  it("records the wait it measured when its timer fires late under load", async () => {
    vi.useFakeTimers();
    const lines: ServerLogEvent[] = [];
    const hold = holdQueuedChatStream(
      routeContext(response()),
      new AbortController(),
      QUEUED_STREAM_OPEN_MS,
      { write: (line: ServerLogEvent): void => void lines.push(line) },
    );
    // A busy event loop: the clock moves on 5 s without the timer getting its turn.
    vi.setSystemTime(Date.now() + 5_000);
    await vi.advanceTimersByTimeAsync(QUEUED_STREAM_OPEN_MS);
    hold.settle();
    const [line] = lines;
    if (line === undefined) throw new Error("expected one Activity Log line");
    expect(
      expectActivityLogProof("chat.stream.queued.emitted-line", formatActivityLogProofLine(line)),
    ).toEqual(expect.objectContaining({ waitedMs: QUEUED_STREAM_OPEN_MS + 5_000 }));
  });

  it("leaves the headers to the turn that starts before the hold's time", async () => {
    vi.useFakeTimers();
    const res = response();
    const hold = holdQueuedChatStream(routeContext(res), new AbortController());
    hold.settle();
    await vi.advanceTimersByTimeAsync(QUEUED_STREAM_OPEN_MS * 2);
    expect(res.heads).toEqual([]);
    expect(hold.opened()).toBe(false);
  });

  it("opens nothing for a request that was cancelled while it waited", async () => {
    vi.useFakeTimers();
    const res = response();
    const controller = new AbortController();
    const hold = holdQueuedChatStream(routeContext(res), controller);
    controller.abort();
    await vi.advanceTimersByTimeAsync(QUEUED_STREAM_OPEN_MS);
    expect(res.heads).toEqual([]);
    expect(hold.opened()).toBe(false);
    hold.settle();
  });
});
