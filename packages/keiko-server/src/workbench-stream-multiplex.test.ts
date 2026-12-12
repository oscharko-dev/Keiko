import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The route table first: this module sits inside its import cycle.
import "./routes.js";
import { SSE_STALLED_READER_TIMEOUT_MS } from "./sse-write.js";
import {
  MultiplexedStreamResponse,
  parseWorkbenchStreamRequests,
} from "./workbench-stream-multiplex.js";

/** The page's connection: it buffers every frame above its mark until it is told to drain. */
class PageConnection extends EventEmitter {
  public destroyed = false;
  public writableEnded = false;
  public writableFinished = false;
  public readonly frames: string[] = [];
  public accepting = true;

  public write(frame: string): boolean {
    this.frames.push(frame);
    return this.accepting;
  }

  public destroy(): this {
    this.destroyed = true;
    this.emit("close");
    return this;
  }
}

function stream(page: PageConnection): MultiplexedStreamResponse {
  return new MultiplexedStreamResponse(page as unknown as ServerResponse, "run:run-a", "corr-1");
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a stream carried on the page's Workbench connection", () => {
  it("waits for the page connection's drain before its handler writes again", () => {
    const page = new PageConnection();
    const inner = stream(page);
    const drained = vi.fn();
    inner.on("drain", drained);
    page.accepting = false;

    expect(inner.write("data: one\n\n")).toBe(false);
    expect(inner.writableNeedDrain).toBe(true);
    page.accepting = true;
    page.emit("drain");
    inner.outerDrained();

    expect(drained).toHaveBeenCalledOnce();
    expect(inner.writableNeedDrain).toBe(false);
    expect(page.frames[0]).toContain('"key":"run:run-a"');
  });

  it("gives up a page connection that drains nothing within the stalled-reader bound", () => {
    const page = new PageConnection();
    const inner = stream(page);
    page.accepting = false;
    inner.write("data: one\n\n");

    vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS - 1);
    expect(page.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(page.destroyed).toBe(true);
  });

  it("keeps a page connection that drains in time", () => {
    const page = new PageConnection();
    const inner = stream(page);
    page.accepting = false;
    inner.write("data: one\n\n");
    page.emit("drain");

    vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS);
    expect(page.destroyed).toBe(false);
  });
});

describe("parseWorkbenchStreamRequests", () => {
  const parse = (query: string): ReturnType<typeof parseWorkbenchStreamRequests> =>
    parseWorkbenchStreamRequests(new URL(`http://127.0.0.1/api/coding-workbench/streams?${query}`));

  it("reads a run stream with and without a cursor and an activity stream", () => {
    expect(parse("stream=run:run-a@run-a:4&stream=activity:1")).toEqual([
      { kind: "run", key: "run:run-a", runId: "run-a", cursor: "run-a:4" },
      { kind: "activity", key: "activity:1", slot: 1 },
    ]);
  });

  it.each([
    ["an empty cursor", "stream=run:run-a@"],
    ["a cursor past its bound", `stream=run:run-a@${"x".repeat(257)}`],
    ["a cursor with whitespace", "stream=run:run-a@run-a%204"],
    ["one run twice under two cursors", "stream=run:run-a&stream=run:run-a@run-a:4"],
  ])("refuses %s", (_name, query) => {
    expect(parse(query)).toBeUndefined();
  });

  it("accepts a cursor at its bound", () => {
    expect(parse(`stream=run:run-a@${"x".repeat(256)}`)?.[0]).toMatchObject({
      cursor: "x".repeat(256),
    });
  });
});
