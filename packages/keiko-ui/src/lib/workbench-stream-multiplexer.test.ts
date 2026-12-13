import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOriginLocksFixture } from "../test-utils/origin-locks-fixture";
import {
  admitDirectBrowserStream,
  PERSISTENT_STREAM_CONNECTION_CEILING,
  resetBrowserStreamCapacityForTests,
} from "./browser-stream-capacity";
import {
  multiplexedActivityFetch,
  openMultiplexedRunEventSource,
  resetWorkbenchStreamMultiplexerForTests,
  takeSseFrames,
  WorkbenchStreamInterruptedError,
  WorkbenchStreamMultiplexer,
  WORKBENCH_STREAMS_PATH,
} from "./workbench-stream-multiplexer";
import { streamCodingAppSessionChannelSnapshots } from "./coding-app-session-channel-api";

/** One page connection the test serves: its streams, and a way to write and end it. */
interface ServedConnection {
  readonly streams: readonly string[];
  readonly signal: AbortSignal | undefined;
  readonly send: (key: string, text: string) => void;
  readonly end: (key: string, refusal?: { status: number; code?: string }) => void;
  readonly drop: () => void;
  readonly raw: (text: string) => void;
}

// EventSource's ready states; jsdom has no EventSource to read them from.
const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

const served: ServedConnection[] = [];
let refuseWith: number | undefined;

const encoder = new TextEncoder();

const connectionFetch: typeof fetch = (input, init) => {
  const url = new URL(String(input), "http://127.0.0.1");
  const signal = init?.signal ?? undefined;
  if (refuseWith !== undefined) {
    return Promise.resolve(
      new Response(JSON.stringify({ error: { code: "BROWSER_SESSION_REQUIRED" } }), {
        status: refuseWith,
      }),
    );
  }
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller): void => {
      body = controller;
      signal?.addEventListener("abort", () => {
        controller.error(new DOMException("aborted", "AbortError"));
      });
    },
  });
  const write = (event: string, data: unknown): void => {
    body?.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  served.push({
    streams: url.searchParams.getAll("stream"),
    signal,
    send: (key, text) => {
      write("mux", { key, text });
    },
    end: (key, refusal) => {
      write("mux-end", { key, ...refusal });
    },
    drop: () => {
      body?.close();
    },
    raw: (text) => {
      body?.enqueue(encoder.encode(text));
    },
  });
  expect(url.pathname).toBe(WORKBENCH_STREAMS_PATH);
  return Promise.resolve(new Response(stream, { status: 200 }));
};

function live(): ServedConnection {
  const open = served.filter((connection) => connection.signal?.aborted !== true);
  expect(open).toHaveLength(1);
  const [connection] = open;
  if (connection === undefined) throw new Error("expected one open connection");
  return connection;
}

async function settle(ms = 0): Promise<void> {
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(ms);
  for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
}

function statusFrame(runId: string, sequence: number): string {
  const cursor = `${runId}:${String(sequence)}`;
  return `id: ${cursor}\nevent: status\ndata: ${JSON.stringify({ runId, cursor, sequence })}\n\n`;
}

beforeEach(() => {
  served.length = 0;
  refuseWith = undefined;
  vi.useFakeTimers();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: createOriginLocksFixture(),
  });
  resetBrowserStreamCapacityForTests();
  resetWorkbenchStreamMultiplexerForTests(new WorkbenchStreamMultiplexer(connectionFetch));
});

afterEach(() => {
  resetWorkbenchStreamMultiplexerForTests();
  Reflect.deleteProperty(navigator, "locks");
  resetBrowserStreamCapacityForTests();
  vi.useRealTimers();
});

describe("takeSseFrames", () => {
  it("returns complete frames and keeps the unfinished rest", () => {
    const taken = takeSseFrames(
      ': open\n\nevent: mux\ndata: {"key":"a"}\n\nevent: mux-end\r\ndata: {"key":"b"}\r\n\r\nevent: mu',
    );
    expect(taken.frames).toEqual([
      { event: "mux", data: '{"key":"a"}' },
      { event: "mux-end", data: '{"key":"b"}' },
    ]);
    expect(taken.rest).toBe("event: mu");
  });
});

describe("the page's Workbench stream connection", () => {
  it("carries every run and activity stream of the page on one connection", async () => {
    const first = openMultiplexedRunEventSource("run-a");
    const second = openMultiplexedRunEventSource("run-b", "run-b:3");
    const statuses: string[] = [];
    first.addEventListener("status", (event) => {
      statuses.push(`a:${(event as MessageEvent<string>).lastEventId}`);
    });
    second.addEventListener("status", (event) => {
      statuses.push(`b:${(event as MessageEvent<string>).lastEventId}`);
    });
    const opened = vi.fn();
    first.onopen = opened;
    const activity = multiplexedActivityFetch(1)("/ignored", {});
    await settle();

    const connection = live();
    expect(connection.streams).toEqual(["run:run-a", "run:run-b@run-b:3", "activity:1"]);
    expect(first.readyState).toBe(CONNECTING);
    connection.send("run:run-a", ": open\n\n");
    connection.send("run:run-a", statusFrame("run-a", 1));
    connection.send("run:run-b", statusFrame("run-b", 4).slice(0, 10));
    connection.send("run:run-b", statusFrame("run-b", 4).slice(10));
    connection.send("activity:1", "event: snapshot\ndata: {}\n\n");
    await settle();

    expect(opened).toHaveBeenCalledOnce();
    expect(first.readyState).toBe(OPEN);
    expect(statuses).toEqual(["a:run-a:1", "b:run-b:4"]);
    const response = await activity;
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    const chunk = await reader?.read();
    expect(new TextDecoder().decode(chunk?.value)).toBe("event: snapshot\ndata: {}\n\n");
    first.close();
    second.close();
    await reader?.cancel();
    await settle();
    expect(connection.signal?.aborted).toBe(true);
  });

  it("reopens with each run's latest cursor when a stream joins", async () => {
    const first = openMultiplexedRunEventSource("run-a");
    await settle();
    live().send("run:run-a", statusFrame("run-a", 7));
    await settle();

    const second = openMultiplexedRunEventSource("run-b");
    await settle();

    expect(served[0]?.signal?.aborted).toBe(true);
    expect(live().streams).toEqual(["run:run-a@run-a:7", "run:run-b"]);
    first.close();
    second.close();
  });

  it("closes a refused run stream and resumes one the server ended from its cursor", async () => {
    const refused = openMultiplexedRunEventSource("run-gone");
    const ended = openMultiplexedRunEventSource("run-a");
    const refusedError = vi.fn();
    const endedError = vi.fn();
    refused.onerror = refusedError;
    ended.onerror = endedError;
    await settle();
    const connection = live();
    connection.send("run:run-a", statusFrame("run-a", 2));
    connection.end("run:run-gone", { status: 404, code: "NOT_FOUND" });
    connection.end("run:run-a");
    await settle();

    expect(refused.readyState).toBe(CLOSED);
    expect(refusedError).toHaveBeenCalledOnce();
    expect(ended.readyState).toBe(CONNECTING);
    expect(endedError).toHaveBeenCalledOnce();
    await settle(1_000);
    expect(live().streams).toEqual(["run:run-a@run-a:2"]);
    ended.close();
  });

  it("reports a dropped connection as a reconnect and reopens it on a bounded backoff", async () => {
    const source = openMultiplexedRunEventSource("run-a");
    const errors = vi.fn();
    source.onerror = errors;
    await settle();
    live().send("run:run-a", statusFrame("run-a", 1));
    await settle();
    live().drop();
    await settle();

    expect(source.readyState).toBe(CONNECTING);
    expect(errors).toHaveBeenCalledOnce();
    expect(served).toHaveLength(1);
    await settle(1_000);
    expect(served).toHaveLength(2);
    expect(served[1]?.streams).toEqual(["run:run-a@run-a:1"]);
    // A connection that answers and closes at once is asked again later each time, never in a loop.
    served[1]?.send("run:run-a", ": open\n\n");
    served[1]?.drop();
    await settle(1_000);
    expect(served).toHaveLength(2);
    await settle(1_000);
    expect(served).toHaveLength(3);
    source.close();
  });

  it("ends every stream of a connection whose unfinished frame outgrows its bound, without reconnecting", async () => {
    const source = openMultiplexedRunEventSource("run-a");
    const errors = vi.fn();
    source.onerror = errors;
    const activity = multiplexedActivityFetch(0)("/ignored");
    await settle();
    const connection = live();
    connection.send("activity:0", ": open\n\n");
    const response = await activity;
    const body = response.body?.getReader();
    // An unfinished frame past the bound would arrive the same way from a reopened connection, so
    // its streams end as refused and the connection is never asked for again.
    connection.raw(`event: mux\ndata: ${"x".repeat(16 * 1024 * 1024 + 1)}`);
    await settle();

    expect(connection.signal?.aborted).toBe(true);
    expect(source.readyState).toBe(CLOSED);
    expect(errors).toHaveBeenCalledOnce();
    // An errored body drops what it still held, so the next read is the refusal itself.
    await expect(body?.read()).rejects.toMatchObject({
      code: "WORKBENCH_STREAM_FRAME_TOO_LARGE",
      status: 413,
    });
    await settle(60_000);
    expect(served).toHaveLength(1);
    source.close();
  });

  it("lets a connection whose streams all ended finish without reporting a drop", async () => {
    const source = openMultiplexedRunEventSource("run-a");
    const errors = vi.fn();
    source.onerror = errors;
    await settle();
    const connection = live();
    connection.end("run:run-a");
    connection.drop();
    await settle();

    // The stream's own end is its one reconnect; the finished connection adds no second one.
    expect(source.readyState).toBe(CONNECTING);
    expect(errors).toHaveBeenCalledOnce();
    await settle(1_000);
    expect(served).toHaveLength(2);
    expect(served[1]?.streams).toEqual(["run:run-a"]);
    source.close();
  });

  it("answers a refused connection to every stream it carried", async () => {
    refuseWith = 401;
    const source = openMultiplexedRunEventSource("run-a");
    const activity = multiplexedActivityFetch(0)("/ignored", {});
    await settle();

    expect(source.readyState).toBe(CLOSED);
    const response = await activity;
    expect(response.status).toBe(401);
    // A lost browser session keeps its own code, so the reader can repair the session.
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "BROWSER_SESSION_REQUIRED" },
    });
  });

  it("ends an open activity stream with an interruption when the connection drops", async () => {
    const activity = multiplexedActivityFetch(0)("/ignored", {});
    await settle();
    live().send("activity:0", "event: snapshot\ndata: {}\n\n");
    const response = await activity;
    const reader = response.body?.getReader();
    await reader?.read();
    live().drop();
    await settle();
    await expect(reader?.read()).rejects.toBeInstanceOf(WorkbenchStreamInterruptedError);
  });

  it("fails an answered activity stream that is refused afterwards instead of ending it quietly", async () => {
    const activity = multiplexedActivityFetch(0)("/ignored", {});
    await settle();
    live().send("activity:0", "event: snapshot\ndata: {}\n\n");
    const response = await activity;
    const reader = response.body?.getReader();
    await reader?.read();
    live().end("activity:0", { status: 500, code: "WORKBENCH_STREAM_FAILED" });
    await settle();
    await expect(reader?.read()).rejects.toMatchObject({
      code: "WORKBENCH_STREAM_FAILED",
      status: 500,
    });
  });

  it("pauses longer each time a stream keeps ending without an event, and never doubles a timer", async () => {
    const source = openMultiplexedRunEventSource("run-a");
    await settle();
    live().end("run:run-a");
    await settle();
    await settle(1_000);
    expect(served).toHaveLength(2);
    live().send("run:run-a", ": open\n\n");
    live().end("run:run-a");
    await settle(1_000);
    expect(served).toHaveLength(2);
    await settle(1_000);
    expect(served).toHaveLength(3);
    source.close();
  });

  it("resumes a stream with two readers only from a cursor both stand at", async () => {
    const first = openMultiplexedRunEventSource("run-a", "run-a:2");
    const second = openMultiplexedRunEventSource("run-a", "run-a:5");
    await settle();
    expect(live().streams).toEqual(["run:run-a"]);
    first.close();
    second.close();
  });

  it("removes an aborted activity read and gives the connection up once nothing is left", async () => {
    const controller = new AbortController();
    const activity = multiplexedActivityFetch(0)("/ignored", { signal: controller.signal });
    await settle();
    const connection = live();
    controller.abort();
    await expect(activity).rejects.toMatchObject({ name: "AbortError" });
    await settle();
    expect(connection.signal?.aborted).toBe(true);
  });

  it("opens one connection and gives every browser connection back without Web Locks", async () => {
    Reflect.deleteProperty(navigator, "locks");
    resetBrowserStreamCapacityForTests();
    const source = openMultiplexedRunEventSource("run-a");
    await settle();
    // The admission is granted synchronously here; it must still lead to exactly one connection.
    expect(served).toHaveLength(1);
    expect(live().streams).toEqual(["run:run-a"]);
    source.close();
    await settle();

    const admitted: boolean[] = [];
    const leases = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING }, (_, index) =>
      admitDirectBrowserStream(() => {
        admitted[index] = true;
      }),
    );
    await settle();
    expect(admitted.filter(Boolean)).toHaveLength(PERSISTENT_STREAM_CONNECTION_CEILING);
    for (const lease of leases) lease.release();
  });

  // A reader that rejects a snapshot leaves its stream: the multiplexer stops writing into a body
  // nobody reads, and the connection (with its browser lease) goes once no reader is left.
  it("removes an activity reader whose consumer fails and keeps delivering to a healthy sibling", async () => {
    const failing = streamCodingAppSessionChannelSnapshots({
      signal: new AbortController().signal,
      onSnapshot: vi.fn(),
      fetchImpl: multiplexedActivityFetch(0),
      workbenchSlot: 0,
    });
    const sibling = multiplexedActivityFetch(1)("/ignored", {});
    await settle();
    expect(live().streams).toEqual(["activity:0", "activity:1"]);
    live().send("activity:1", "event: snapshot\ndata: {}\n\n");
    live().send("activity:0", 'event: snapshot\ndata: {"incompatible":true}\n\n');
    await expect(failing).rejects.toMatchObject({ code: "CONTRACT_VALIDATION_FAILED" });
    await settle();
    const reader = (await sibling).body?.getReader();
    await reader?.read();
    // The connection is opened again for the sibling alone, which keeps receiving.
    const connection = live();
    expect(connection.streams).toEqual(["activity:1"]);
    connection.send("activity:1", "event: snapshot\ndata: {}\n\n");
    await settle();
    await expect(reader?.read()).resolves.toMatchObject({ done: false });
    await reader?.cancel();
    await settle();
    // The last reader gone, the page's connection is given up.
    expect(connection.signal?.aborted).toBe(true);
  });

  it("gives the connection up when its only activity reader fails", async () => {
    const failing = streamCodingAppSessionChannelSnapshots({
      signal: new AbortController().signal,
      onSnapshot: vi.fn(),
      fetchImpl: multiplexedActivityFetch(0),
      workbenchSlot: 0,
    });
    await settle();
    const connection = live();
    connection.send("activity:0", 'event: snapshot\ndata: {"incompatible":true}\n\n');
    await expect(failing).rejects.toMatchObject({ code: "CONTRACT_VALIDATION_FAILED" });
    await settle();
    expect(connection.signal?.aborted).toBe(true);
  });
});
