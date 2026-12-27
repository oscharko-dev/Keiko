import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
// The route table first: this module sits inside its import cycle.
import "./routes.js";
import { SSE_STALLED_READER_TIMEOUT_MS } from "./sse-write.js";
import type { UiHandlerDeps } from "./deps.js";
import type { RouteContext } from "./routes.js";
import type { CodingRunHost, CodingRunOperations } from "./coding-runtime/codingRunHost.js";
import { bindDepsRoot } from "./request-deps-root.js";
import { STREAMING } from "./route-outcome.js";
import {
  handleWorkbenchStreamMultiplex,
  parseWorkbenchStreamRequests,
  WORKBENCH_STREAM_MULTIPLEX_PATH,
} from "./workbench-stream-multiplex.js";
import { MultiplexedStreamResponse } from "./multiplexed-stream-response.js";

/** The page's connection: it buffers every frame above its mark until it is told to drain. */
class PageConnection extends EventEmitter {
  public destroyed = false;
  public writableEnded = false;
  public writableFinished = false;
  public writableNeedDrain = false;
  public headersSent = false;
  public statusCode = 200;
  public readonly frames: string[] = [];
  public accepting = true;

  public writeHead(status: number): this {
    this.statusCode = status;
    this.headersSent = true;
    return this;
  }

  public flushHeaders(): void {
    this.headersSent = true;
  }

  public write(frame: string): boolean {
    this.frames.push(frame);
    return this.accepting;
  }

  public destroy(): this {
    this.destroyed = true;
    this.emit("close");
    return this;
  }

  public end(): this {
    this.writableEnded = true;
    this.writableFinished = true;
    this.emit("finish");
    return this;
  }
}

function stream(page: PageConnection): MultiplexedStreamResponse {
  return new MultiplexedStreamResponse(page as unknown as ServerResponse, "run:run-a", "corr-1");
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
}

function context(page: PageConnection): RouteContext {
  const req = Object.assign(new EventEmitter(), { headers: {}, socket: {} }) as IncomingMessage;
  return {
    req,
    res: page as unknown as ServerResponse,
    params: {},
    url: new URL(
      `http://127.0.0.1${WORKBENCH_STREAM_MULTIPLEX_PATH}?stream=run:run-target&stream=activity:1`,
    ),
    correlationId: "mux-test",
  };
}

function runtimeSnapshot(): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    runId: "run-target",
    state: "running",
    revision: 1,
    updatedAt: "2026-12-13T00:00:00.000Z",
    requestedMode: "supervised-coding",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
  };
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

describe("multiplexed stream admission", () => {
  it("resolves run streams on the root graph while an activity sibling opens independently", async () => {
    const snapshotGate = deferred<CodingWorkbenchRuntimeSnapshot | undefined>();
    let runSignal: AbortSignal | undefined;
    const snapshotRead = vi.fn((_runId: string, signal?: AbortSignal) => {
      runSignal = signal;
      return snapshotGate.promise;
    });
    const detach = vi.fn();
    const operations = { getSnapshot: snapshotRead } as unknown as CodingRunOperations;
    const events = {
      subscribe: vi.fn(() => ({ ok: true as const, detach })),
    };
    const host: CodingRunHost = { operations, events };
    const activityDeps = {} as UiHandlerDeps;
    const selectActivity = vi.fn((slot: number) => (slot === 1 ? activityDeps : undefined));
    const root = {
      resolveCodingRun: vi.fn((runId: string) =>
        runId === "run-target" ? { host, orchestrator: undefined, record: undefined } : undefined,
      ),
      workbenchSelection: selectActivity,
    } as unknown as UiHandlerDeps;
    const requestDeps = bindDepsRoot({ ...root, resolveCodingRun: undefined }, root);
    const page = new PageConnection();
    const result = handleWorkbenchStreamMultiplex(context(page), requestDeps);

    expect(result).toBe(STREAMING);
    expect(root.resolveCodingRun).toHaveBeenCalledExactlyOnceWith("run-target");
    expect(snapshotRead).toHaveBeenCalledOnce();
    expect(selectActivity).toHaveBeenCalledExactlyOnceWith(1);
    expect(page.frames.some((frame) => frame.includes('"key":"activity:1"'))).toBe(true);
    expect(page.frames.some((frame) => frame.includes('"key":"run:run-target"'))).toBe(false);
    expect(page.frames.some((frame) => frame.includes('"key":"run:run-target","status"'))).toBe(
      false,
    );

    page.destroy();
    expect(runSignal?.aborted).toBe(true);
    snapshotGate.resolve(runtimeSnapshot());
    await flushMicrotasks();
    expect(events.subscribe).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
  });

  it("aborts a pending run subscription and detaches when readiness arrives after disconnect", async () => {
    const subscribeGate = deferred<{
      readonly ok: true;
      readonly detach: () => void;
    }>();
    let subscriptionSignal: AbortSignal | undefined;
    const detach = vi.fn();
    const host: CodingRunHost = {
      operations: {
        getSnapshot: () => Promise.resolve(runtimeSnapshot()),
      } as unknown as CodingRunOperations,
      events: {
        subscribe: (_runId, _cursor, _subscriber, signal) => {
          subscriptionSignal = signal;
          return subscribeGate.promise;
        },
      },
    };
    const deps = {
      resolveCodingRun: (runId: string) => (runId === "run-target" ? { host } : undefined),
    } as unknown as UiHandlerDeps;
    const page = new PageConnection();

    expect(handleWorkbenchStreamMultiplex(context(page), deps)).toBe(STREAMING);
    await flushMicrotasks();
    expect(subscriptionSignal).toBeDefined();
    expect(page.frames.some((frame) => frame.includes('"key":"run:run-target"'))).toBe(true);
    expect(page.frames.some((frame) => frame.includes('"key":"run:run-target","status"'))).toBe(
      false,
    );

    page.destroy();
    expect(subscriptionSignal?.aborted).toBe(true);
    subscribeGate.resolve({ ok: true, detach });
    await flushMicrotasks();
    expect(detach).toHaveBeenCalledOnce();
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
