import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ExternalMcpConnection,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  connectExternalMcp,
  MCP_EXTERNAL_CALL_IDLE_MS,
  MCP_EXTERNAL_CALL_MAX_MS,
  MCP_EXTERNAL_CONNECT_TIMEOUT_MS,
} from "./external-client.js";

/**
 * Hermetic fixtures for the connection's one owned startup deadline and for the tool POST's
 * binding to its invocation. No listener, no port: every server is an injected `fetch`.
 */
const clients: ExternalMcpConnection[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
});
const encoder = new TextEncoder();
type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
interface Rpc {
  readonly method?: string;
  readonly id?: number;
  readonly params?: {
    readonly requestId?: number;
    readonly _meta?: { readonly progressToken?: string | number };
  };
}
const probeTool = {
  name: "probe",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const initializeResult = {
  protocolVersion: "2025-11-25",
  capabilities: { tools: {} },
  serverInfo: { name: "synthetic-deadline", version: "1" },
};
function answer(rpc: Rpc, result: unknown): unknown {
  return result === undefined
    ? { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }
    : { jsonrpc: "2.0", id: rpc.id, result };
}
function resultFor(rpc: Rpc): unknown {
  if (rpc.method === "initialize") return initializeResult;
  if (rpc.method === "tools/list") return { tools: [probeTool] };
  if (rpc.method === "tools/call") return { content: [{ type: "text", text: "ok" }] };
  return undefined;
}
/** A request that settles only when its own signal aborts: a server that never answers. */
function hung(request: Request): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const fail = (): void => {
      reject(new DOMException("aborted", "AbortError"));
    };
    if (request.signal.aborted) fail();
    else request.signal.addEventListener("abort", fail, { once: true });
  });
}
function connect(
  transport: "sse" | "streamable-http",
  fetch: Fetch,
  signal?: AbortSignal,
): Promise<ExternalMcpConnection> {
  return connectExternalMcp({
    signal: signal ?? new AbortController().signal,
    correlationId: "connect-deadline",
    log: { write: () => undefined },
    transport: { kind: "remote", url: "https://synthetic.example.test/mcp", transport, fetch },
  });
}
function settledReason(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    (connection) => {
      clients.push(connection as ExternalMcpConnection);
      return "connected";
    },
    (reason: unknown) => reason,
  );
}

/** A legacy HTTP+SSE server whose stream sends heartbeats but, optionally, no endpoint event. */
function legacySse(options: {
  readonly endpoint: boolean;
  readonly onCall?: (request: Request, rpc: Rpc) => Promise<Response> | undefined;
  readonly posts?: { readonly rpc: Rpc; readonly request: Request }[];
}): {
  readonly fetch: Fetch;
  readonly streamSignal: () => AbortSignal | undefined;
  readonly send: (message: unknown) => void;
} {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let streamSignal: AbortSignal | undefined;
  const fetch: Fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "GET") {
      streamSignal = request.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller): void {
            stream = controller;
            controller.enqueue(encoder.encode(": heartbeat\n\n"));
            if (options.endpoint)
              controller.enqueue(encoder.encode("event: endpoint\ndata: /messages\n\n"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    const rpc = (await request.clone().json()) as Rpc;
    options.posts?.push({ rpc, request });
    const held = options.onCall?.(request, rpc);
    if (held !== undefined) return held;
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    stream?.enqueue(
      encoder.encode(`event: message\ndata: ${JSON.stringify(answer(rpc, resultFor(rpc)))}\n\n`),
    );
    return new Response(null, { status: 202 });
  };
  const send = (message: unknown): void => {
    stream?.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
  };
  return { fetch, streamSignal: () => streamSignal, send };
}

/** A Streamable HTTP server; `stallInitialized` never answers `notifications/initialized`. */
function streamable(stallInitialized: boolean): Fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const rpc = (await request.json()) as Rpc;
    if (rpc.method === "notifications/initialized" && stallInitialized)
      return new Promise<Response>(() => undefined);
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    return Response.json(answer(rpc, resultFor(rpc)));
  };
}

describe("one owned deadline bounds the whole MCP connection", () => {
  it("ends a legacy SSE connection that hears heartbeats but never its endpoint", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const server = legacySse({ endpoint: false });
    const attempt = settledReason(connect("sse", server.fetch));
    await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CONNECT_TIMEOUT_MS + 1);
    await expect(attempt).resolves.toMatchObject({ reason: "deadline-exceeded" });
    // The transport is torn down with the attempt: its stream does not stay open.
    expect(server.streamSignal()?.aborted).toBe(true);
  });

  it("ends a Streamable HTTP connection whose initialized notification never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const attempt = settledReason(connect("streamable-http", streamable(true)));
    await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CONNECT_TIMEOUT_MS + 1);
    await expect(attempt).resolves.toMatchObject({ reason: "deadline-exceeded" });
  });

  it("keeps a caller's cancellation apart from the deadline", async () => {
    const controller = new AbortController();
    const attempt = settledReason(
      connect("sse", legacySse({ endpoint: false }).fetch, controller.signal),
    );
    controller.abort();
    await expect(attempt).resolves.toMatchObject({ reason: "aborted" });
  });

  it("connects again after a timed-out attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const failed = settledReason(connect("streamable-http", streamable(true)));
    await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CONNECT_TIMEOUT_MS + 1);
    await expect(failed).resolves.toMatchObject({ reason: "deadline-exceeded" });
    vi.useRealTimers();
    const healthy = await connect("streamable-http", streamable(false));
    clients.push(healthy);
    expect(healthy.tools.map((tool) => tool.name)).toEqual(["probe"]);
    // A connection that connected in time keeps no deadline that would end it later.
    expect(healthy.signal.aborted).toBe(false);
  });
});

function invocation(signal: AbortSignal, id: string): ManagedMcpInvocationContext {
  return { invocationId: id, correlationId: "connect-deadline", signal, beforeEffect: () => true };
}

describe("a stopped tool call ends its own HTTP request", () => {
  it("aborts the held tools/call POST on Stop, still sends the cancellation and serves a sibling", async () => {
    const posts: { readonly rpc: Rpc; readonly request: Request }[] = [];
    let held = true;
    const server = legacySse({
      endpoint: true,
      posts,
      onCall: (request, rpc) => {
        if (rpc.method !== "tools/call" || !held) return undefined;
        held = false;
        return hung(request);
      },
    });
    const connection = await connect("sse", server.fetch);
    clients.push(connection);
    const stop = new AbortController();
    const stopped = connection.call("probe", {}, invocation(stop.signal, "stopped")).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    await vi.waitFor(() => {
      expect(posts.some(({ rpc }) => rpc.method === "tools/call")).toBe(true);
    });
    const toolPost = posts.find(({ rpc }) => rpc.method === "tools/call");
    stop.abort();
    expect(await stopped).toMatchObject({ reason: "aborted", effect: "possible" });
    expect(toolPost?.request.signal.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(posts.some(({ rpc }) => rpc.method === "notifications/cancelled")).toBe(true);
    });
    const cancellation = posts.find(({ rpc }) => rpc.method === "notifications/cancelled");
    expect(cancellation?.request.signal.aborted).toBe(false);
    const sibling = await connection.call(
      "probe",
      {},
      invocation(new AbortController().signal, "sibling"),
    );
    expect(sibling).toMatchObject({ content: [{ text: "ok" }] });
    expect(connection.signal.aborted).toBe(false);
  });
});

/** A legacy server that holds its tools/call POST and reports progress for it on demand. */
function progressingServer(): {
  readonly server: ReturnType<typeof legacySse>;
  readonly posts: { readonly rpc: Rpc; readonly request: Request }[];
  readonly toolCall: () => { readonly rpc: Rpc; readonly request: Request } | undefined;
  readonly progress: (step: number) => void;
} {
  const posts: { readonly rpc: Rpc; readonly request: Request }[] = [];
  const server = legacySse({
    endpoint: true,
    posts,
    onCall: (request, rpc) => (rpc.method === "tools/call" ? hung(request) : undefined),
  });
  const toolCall = (): { readonly rpc: Rpc; readonly request: Request } | undefined =>
    posts.find(({ rpc }) => rpc.method === "tools/call");
  const progress = (step: number): void => {
    server.send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: toolCall()?.rpc.params?._meta?.progressToken, progress: step },
    });
  };
  return { server, posts, toolCall, progress };
}

const MINUTE = 60_000;

describe("a tool call that reports progress still ends at its hard cap", () => {
  it("ends the call and its POST at the cap after progress at 10, 20 and just before 30 minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { server, posts, toolCall, progress } = progressingServer();
    const connection = await connect("sse", server.fetch);
    clients.push(connection);
    let settled: unknown = "pending";
    // The cap is armed at dispatch, a few fake milliseconds after this mark (vi.waitFor ticks).
    const marked = Date.now();
    void connection.call("probe", {}, invocation(new AbortController().signal, "capped")).then(
      () => (settled = "answered"),
      (reason: unknown) => (settled = reason),
    );
    await vi.waitFor(() => {
      expect(toolCall()?.rpc.params?._meta?.progressToken).toBeDefined();
    });
    const dispatchedBy = Date.now() - marked;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    progress(1);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    progress(2);
    // Progress stops just before the cap: the SDK would restart its whole request timer here.
    await vi.advanceTimersByTimeAsync(10 * MINUTE - dispatchedBy - 1_000);
    progress(3);
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe("pending");
    expect(toolCall()?.request.signal.aborted).toBe(false);
    // Half a second before the cap it ran; by the cap counted from dispatch it has ended, not at a
    // cap the SDK restarted with the last progress.
    await vi.advanceTimersByTimeAsync(500 + dispatchedBy);
    await vi.waitFor(() => {
      expect(settled).toMatchObject({ reason: "deadline-exceeded", effect: "possible" });
    });
    expect(toolCall()?.request.signal.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(posts.some(({ rpc }) => rpc.method === "notifications/cancelled")).toBe(true);
    });
    expect(connection.signal.aborted).toBe(false);
    expect(MCP_EXTERNAL_CALL_MAX_MS).toBe(30 * MINUTE);
  });

  it("keeps a progressing call alive past the idle budget until it answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { server, toolCall, progress } = progressingServer();
    const connection = await connect("sse", server.fetch);
    clients.push(connection);
    let settled: unknown = "pending";
    void connection.call("probe", {}, invocation(new AbortController().signal, "alive")).then(
      (value: unknown) => (settled = value),
      (reason: unknown) => (settled = reason),
    );
    await vi.waitFor(() => {
      expect(toolCall()?.rpc.params?._meta?.progressToken).toBeDefined();
    });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    progress(1);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    progress(2);
    // Twenty-five minutes in, well past one idle budget: progress kept it alive.
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(25 * MINUTE).toBeGreaterThan(MCP_EXTERNAL_CALL_IDLE_MS);
    expect(settled).toBe("pending");
    expect(toolCall()?.request.signal.aborted).toBe(false);
    server.send({
      jsonrpc: "2.0",
      id: toolCall()?.rpc.id,
      result: { content: [{ type: "text", text: "late" }] },
    });
    await vi.waitFor(() => {
      expect(settled).toMatchObject({ content: [{ text: "late" }] });
    });
  });
});
