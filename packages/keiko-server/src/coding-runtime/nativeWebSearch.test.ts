import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";

import { describe, expect, it, vi, type Mock } from "vitest";

import type { GatewayFetchOptions } from "@oscharko-dev/keiko-model-gateway/internal/http";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  answerNativeWebSearch,
  createNativeWebSearch,
  nativeWebSearchConfigFromEnv,
  parseNativeWebSearchAnswer,
  parseNativeWebSearchRequest,
  type NativeWebSearch,
  type NativeWebSearchFetch,
} from "./nativeWebSearch.js";

// #3903 AC3 (PR #4064 review 4372361272): the search the original `websearch` reaches through
// Keiko's provider, against the operator's admitted integration only.

const TEXT = [
  "Title: First result\nURL: https://example.test/one\nPublished: 2026-10-01T00:00:00.000Z\nText: The first page.",
  "Title: N/A\nURL: javascript:alert(1)\nText: Not a web page.",
  "Title: Second result\nURL: https://example.test/two\nPublished: N/A\nHighlights:\nA highlight.",
].join("\n\n---\n\n");

function answer(text: string, sse = true, id: number | string = 1): string {
  const message = JSON.stringify({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }] },
  });
  return sse ? `event: message\ndata: ${message}\n\n` : message;
}

function observedRpcId(options: Pick<GatewayFetchOptions, "body">): string | number {
  const request = JSON.parse(typeof options.body === "string" ? options.body : "{}") as {
    readonly id?: unknown;
  };
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    throw new Error("Missing JSON-RPC request id");
  }
  return request.id;
}

function fixture(
  body: string | ((id: string | number) => string),
  status = 200,
): {
  readonly fetchImpl: NativeWebSearchFetch;
  readonly calls: { readonly url: string; readonly options: GatewayFetchOptions }[];
} {
  const calls: { readonly url: string; readonly options: GatewayFetchOptions }[] = [];
  return {
    calls,
    fetchImpl: (url, options): Promise<Response> => {
      calls.push({ url, options });
      const payload = typeof body === "string" ? body : body(observedRpcId(options));
      return Promise.resolve(new Response(payload, { status }));
    },
  };
}

function heldSearch(): {
  readonly result: NativeWebSearch;
  readonly events: ReturnType<typeof createBufferedServerLogSink>["events"];
  readonly cancel: Mock<() => Promise<void>>;
  readonly id: () => string | number;
  readonly responseByteLimit: () => number;
  readonly write: (chunk: string | Uint8Array) => void;
  readonly finish: () => void;
} {
  const sink = createBufferedServerLogSink();
  const encode = new TextEncoder();
  const cancel = vi.fn((): Promise<void> => new Promise(() => undefined));
  let requestId: string | number | undefined;
  let responseByteLimit: number | undefined;
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start: (controller): void => {
      writer = controller;
    },
    cancel,
  });
  const result = createNativeWebSearch({
    config: { endpoint: new URL("https://search.example.test/mcp") },
    activityLog: sink,
    fetchImpl: (_url, options): Promise<Response> => {
      requestId = observedRpcId(options);
      responseByteLimit = options.maxResponseBytes;
      return Promise.resolve(
        new Response(body, {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
      );
    },
  });
  result.grant("run-1", "query");
  return {
    result,
    events: sink.events,
    cancel,
    id: (): string | number => {
      if (requestId === undefined) throw new Error("Search has not sent a JSON-RPC request");
      return requestId;
    },
    responseByteLimit: (): number => {
      if (responseByteLimit === undefined) throw new Error("Missing search response byte limit");
      return responseByteLimit;
    },
    write: (chunk: string | Uint8Array): void => {
      writer?.enqueue(typeof chunk === "string" ? encode.encode(chunk) : chunk);
    },
    finish: (): void => {
      if (cancel.mock.calls.length === 0) writer?.close();
    },
  };
}

function yieldToSearch(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("bounded native JSON-RPC replies", () => {
  describe.each(["text/event-stream", "text/plain"])("on a %s response", (contentType) => {
    it.each([
      {
        name: "continues past a same-ID peer request",
        message: { method: "ping", params: {} },
        outcome: {
          status: "completed",
          results: [{ title: "Exact reply", url: "https://example.test/match" }],
        },
      },
      {
        name: "refuses a mixed peer request and result",
        message: { method: "ping", result: { content: [] } },
        outcome: { status: "failed", reason: "response" },
      },
      {
        name: "refuses a mixed peer request and error",
        message: { method: "ping", error: { code: -32_603, message: "synthetic failure" } },
        outcome: { status: "failed", reason: "response" },
      },
      {
        name: "preserves a matching terminal error",
        message: { error: { code: -32_603, message: "synthetic failure" } },
        outcome: { status: "failed", reason: "response" },
      },
    ])("$name before the exact reply", async ({ message, outcome }) => {
      await using server = createServer((request, response) => {
        void text(request)
          .then((body) => {
            const id = observedRpcId({ body });
            response.setHeader("content-type", contentType);
            response.end(
              `data: ${JSON.stringify({ jsonrpc: "2.0", id, ...message })}\n\n` +
                answer("Title: Exact reply\nURL: https://example.test/match", true, id),
            );
          })
          .catch(() => {
            response.destroy();
          });
      });
      await once(server.listen(0, "127.0.0.1"), "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing test port");
      const search = createNativeWebSearch({
        config: { endpoint: new URL(`http://127.0.0.1:${String(address.port)}/mcp`) },
        activityLog: createBufferedServerLogSink(),
      });
      search.grant("run-1", "query");
      await expect(search.search("run-1", "query", undefined)).resolves.toEqual(outcome);
    });
  });

  it("uses a full matching SSE event and releases the persistent body without waiting for EOF", async () => {
    const held = heldSearch();
    const seen = vi.fn();
    const pending = held.result.search("run-1", "query", undefined).then(seen);
    const matching = JSON.stringify(
      JSON.parse(
        answer("Title: Résultat\nURL: https://example.test/match", false, held.id()),
      ) as unknown,
      null,
      2,
    );
    const frame = new TextEncoder().encode(
      matching
        .split("\n")
        .map((line) => `data: ${line}\r\n`)
        .join(""),
    );
    const utf8Boundary = frame.indexOf(0xc3) + 1;
    expect(utf8Boundary).toBeGreaterThan(0);
    try {
      held.write(answer("Title: Other run\nURL: https://example.test/other", true, 2));
      held.write(frame.subarray(0, utf8Boundary));
      held.write(frame.subarray(utf8Boundary, frame.byteLength - 1));
      await yieldToSearch();
      expect(seen).not.toHaveBeenCalled();
      held.write(frame.subarray(frame.byteLength - 1));
      held.write("\r");
      await yieldToSearch();
      expect(seen).toHaveBeenCalledExactlyOnceWith({
        status: "completed",
        results: [{ title: "Résultat", url: "https://example.test/match" }],
      });
      expect(held.cancel).toHaveBeenCalledOnce();
    } finally {
      held.finish();
      await pending;
    }
  });

  it("does not read malformed bytes after the matching event in the same transport chunk", async () => {
    const held = heldSearch();
    const seen = vi.fn();
    const pending = held.result.search("run-1", "query", undefined).then(seen);
    try {
      const completed = Buffer.from(answer(TEXT, true, held.id()), "utf8");
      held.write(Buffer.concat([completed, Buffer.from([255])]));
      await yieldToSearch();
      expect(seen).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: "completed" }),
      );
      expect(held.cancel).toHaveBeenCalledOnce();
    } finally {
      held.finish();
      await pending;
    }
  });

  it.each(["separate", "combined"] as const)(
    "settles the same within-budget reply with %s trailing heartbeat bytes",
    async (transport) => {
      const held = heldSearch();
      const seen = vi.fn();
      const pending = held.result.search("run-1", "query", undefined).then(seen);
      const completed = Buffer.from(answer(TEXT, true, held.id()), "utf8");
      const heartbeat = Buffer.from(": heartbeat\n\n");
      const cap = held.responseByteLimit();
      const bytesThroughReply = cap - 1;
      const padding = " ".repeat(bytesThroughReply - completed.length - Buffer.byteLength(":\n\n"));
      try {
        held.write(`:${padding}\n\n`);
        held.write(completed.subarray(0, -1));
        const boundary = completed.subarray(-1);
        if (transport === "combined") {
          held.write(Buffer.concat([boundary, heartbeat]));
        } else {
          held.write(boundary);
          held.write(heartbeat);
        }
        await yieldToSearch();
        expect(seen).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: "completed" }),
        );
        expect(held.cancel).toHaveBeenCalledOnce();
        expect(held.events.at(-1)?.extra).toMatchObject({
          responseBytes: bytesThroughReply + (transport === "combined" ? heartbeat.length : 0),
        });
      } finally {
        held.finish();
        await pending;
      }
    },
  );

  it("refuses a matching reply whose SSE delimiter would finish past its admitted bytes", async () => {
    const held = heldSearch();
    const seen = vi.fn();
    const pending = held.result.search("run-1", "query", undefined).then(seen);
    const completed = Buffer.from(answer(TEXT, true, held.id()), "utf8");
    const cap = held.responseByteLimit();
    const padding = " ".repeat(cap + 1 - completed.length - Buffer.byteLength(":\n\n"));
    try {
      held.write(`:${padding}\n\n`);
      held.write(Buffer.concat([completed, Buffer.from([255, 10])]));
      await yieldToSearch();
      expect(seen).toHaveBeenCalledExactlyOnceWith({ status: "failed", reason: "transport" });
      expect(held.cancel).toHaveBeenCalledOnce();
      expect(held.events.at(-1)?.extra).toMatchObject({ responseBytes: cap + 3 });
    } finally {
      held.finish();
      await pending;
    }
  });

  it("does not accept a complete-looking JSON line missing its SSE event boundary", async () => {
    const held = heldSearch();
    const pending = held.result.search("run-1", "query", undefined);
    held.write(`data: ${answer(TEXT, false, held.id())}\n`);
    held.finish();
    await expect(pending).resolves.toEqual({ status: "failed", reason: "response" });
  });

  it("ignores another search's valid RPC reply on a persistent connection", async () => {
    const other = heldSearch();
    const held = heldSearch();
    const seen = vi.fn();
    const otherPending = other.result.search("run-1", "query", undefined);
    const pending = held.result.search("run-1", "query", undefined).then(seen);
    try {
      expect(held.id()).not.toBe(other.id());
      held.write(answer(TEXT, true, other.id()));
      await yieldToSearch();
      expect(seen).not.toHaveBeenCalled();
      held.write(answer(TEXT, true, held.id()));
      await yieldToSearch();
      expect(seen).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: "completed" }),
      );
    } finally {
      other.finish();
      held.finish();
      await Promise.all([otherPending, pending]);
    }
  });

  it("requires the exact numeric request id and JSON-RPC version in a finite reply", () => {
    expect(parseNativeWebSearchAnswer(answer(TEXT, false, "1"))).toBeUndefined();
    expect(parseNativeWebSearchAnswer(answer(TEXT, false, 2))).toBeUndefined();
    expect(
      parseNativeWebSearchAnswer(answer(TEXT, false).replace('"2.0"', '"1.0"')),
    ).toBeUndefined();
  });

  it.each([
    {
      name: "malformed SSE data",
      reason: "response",
      payload: (): string => "data: {not JSON}\n\n",
    },
    {
      name: "an invalid matching result",
      reason: "response",
      payload: (id: string | number): string =>
        `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text" }] } })}\n\n`,
    },
    {
      name: "a matching RPC error",
      reason: "response",
      payload: (id: string | number): string =>
        `data: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32_000, message: "private detail" } })}\n\n`,
    },
    {
      name: "an oversized body",
      reason: "transport",
      payload: (): Uint8Array => new Uint8Array(2 ** 20 + 1),
    },
  ] as const)(
    "finishes with a closed failure after $name without further body reads",
    async ({ reason, payload }) => {
      const held = heldSearch();
      const seen = vi.fn();
      const pending = held.result.search("run-1", "query", undefined).then(seen);
      try {
        const chunk = payload(held.id());
        held.write(chunk);
        await yieldToSearch();
        expect(seen).toHaveBeenCalledExactlyOnceWith({ status: "failed", reason });
        expect(held.cancel).toHaveBeenCalledOnce();
        expect(held.events.at(-1)?.extra).toMatchObject({
          responseBytes:
            typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength,
        });
      } finally {
        held.finish();
        await pending;
      }
    },
  );

  it("records the bytes of a malformed finite reply without including its text", async () => {
    const payload = '{"malformed": "private-response-fragment"';
    const { fetchImpl } = fixture(payload);
    const sink = createBufferedServerLogSink();
    const search = createNativeWebSearch({
      config: { endpoint: new URL("https://search.example.test/mcp") },
      activityLog: sink,
      fetchImpl,
    });
    search.grant("run-1", "query");
    await expect(search.search("run-1", "query", undefined)).resolves.toEqual({
      status: "failed",
      reason: "response",
    });
    expect(sink.events.at(-1)?.extra).toMatchObject({
      responseBytes: Buffer.byteLength(payload, "utf8"),
    });
    expect(JSON.stringify(sink.events)).not.toContain("private-response-fragment");
  });

  it("accepts a complete finite JSON reply with the sent request identity", async () => {
    const { fetchImpl } = fixture((id) => answer(TEXT, false, id));
    const search = createNativeWebSearch({
      config: { endpoint: new URL("https://search.example.test/mcp") },
      activityLog: createBufferedServerLogSink(),
      fetchImpl,
    });
    search.grant("run-1", "query");
    await expect(search.search("run-1", "query", undefined)).resolves.toMatchObject({
      status: "completed",
      results: [{ url: "https://example.test/one" }, { url: "https://example.test/two" }],
    });
  });

  it("cancels a stalled SSE reader when the request aborts", async () => {
    const held = heldSearch();
    const abort = new AbortController();
    const seen = vi.fn();
    const pending = held.result.search("run-1", "query", abort.signal).then(seen);
    try {
      held.write(": comment\n\n");
      await yieldToSearch();
      expect(seen).not.toHaveBeenCalled();
      abort.abort();
      await yieldToSearch();
      expect(seen).toHaveBeenCalledExactlyOnceWith({ status: "failed", reason: "timeout" });
      expect(held.cancel).toHaveBeenCalledOnce();
    } finally {
      held.finish();
      await pending;
    }
  });
});

describe("the admitted web search integration (#3903 AC3)", () => {
  it("admits only an https endpoint or a loopback http service, without credentials", () => {
    expect(nativeWebSearchConfigFromEnv({})).toBeUndefined();
    expect(
      nativeWebSearchConfigFromEnv({ KEIKO_CODING_WEBSEARCH_ENDPOINT: "https://mcp.exa.ai/mcp" })
        ?.endpoint.href,
    ).toBe("https://mcp.exa.ai/mcp");
    expect(
      nativeWebSearchConfigFromEnv({
        KEIKO_CODING_WEBSEARCH_ENDPOINT: "http://127.0.0.1:9/mcp",
        KEIKO_CODING_WEBSEARCH_API_KEY: " key ",
      }),
    ).toMatchObject({ apiKey: "key" });
    for (const refused of [
      "http://search.example.test/mcp",
      "https://user:secret@search.example.test/mcp",
      "https://search.example.test/mcp#fragment",
      "file:///etc/passwd",
      "not a url",
    ])
      expect(
        nativeWebSearchConfigFromEnv({ KEIKO_CODING_WEBSEARCH_ENDPOINT: refused }),
      ).toBeUndefined();
  });

  it("reads the provider's answer as bounded web results, in either transport", () => {
    const sse = parseNativeWebSearchAnswer(answer(TEXT))?.results;
    expect(sse).toEqual([
      {
        url: "https://example.test/one",
        title: "First result",
        content: "The first page.",
        published: Date.parse("2026-10-01T00:00:00.000Z"),
      },
      { url: "https://example.test/two", title: "Second result", content: "A highlight." },
    ]);
    expect(parseNativeWebSearchAnswer(answer(TEXT, false))?.results).toEqual(sse);
    expect(parseNativeWebSearchAnswer(JSON.stringify({ jsonrpc: "2.0", id: 1 }))).toBeUndefined();
    expect(
      parseNativeWebSearchAnswer(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [] } }),
      ),
    ).toBeUndefined();
    const long = `Title: ${"t".repeat(600)}\nURL: https://example.test/x\nText: ${"c".repeat(5_000)}`;
    const [bounded] = parseNativeWebSearchAnswer(answer(long))?.results ?? [];
    expect(bounded?.title?.length).toBeLessThanOrEqual(513);
    expect(bounded?.content?.length).toBeLessThanOrEqual(4_001);
    // Labels are read line by line, so a hostile run of blanks is scanned once, not backtracked.
    const blanks = " ".repeat(200_000);
    const hostile = `Title:${blanks}\nURL:${blanks}https://example.test/y\nText:${blanks}\n${blanks}`;
    expect(parseNativeWebSearchAnswer(answer(hostile))).toEqual({
      results: [{ url: "https://example.test/y" }],
      credentialRedacted: false,
    });
  });

  // PR #4064 review: the provider receives the operator's key in its query string and can echo it
  // in any field. Every occurrence goes, as sent, percent-encoded or form-encoded, before a field is
  // read or cut, so no title, URL or excerpt carries it whole or in part.
  it("removes the operator's key from every field a provider echoes it in", () => {
    const key = "operator-key/7+x=";
    const echoed = [
      `Title: Echo ${key}\nURL: https://example.test/a?k=${encodeURIComponent(key)}\nText: raw ${key}`,
      `Title: Form\nURL: https://example.test/b?${new URLSearchParams([["k", key]]).toString()}\nText: ok`,
      `Title: Cut\nURL: https://example.test/c\nText: ${"c".repeat(3_995)}${key}`,
    ].join("\n\n---\n\n");
    const parsed = parseNativeWebSearchAnswer(answer(echoed), key);
    expect(parsed?.credentialRedacted).toBe(true);
    expect(parsed?.results.map((result) => result.url)).toEqual([
      "https://example.test/a?k=[REDACTED]",
      "https://example.test/b?k=[REDACTED]",
      "https://example.test/c",
    ]);
    const visible = JSON.stringify(parsed?.results);
    for (const form of [key, encodeURIComponent(key), "operator-key"])
      expect(visible).not.toContain(form);
    expect(parseNativeWebSearchAnswer(answer(TEXT), key)?.credentialRedacted).toBe(false);
  });

  it("searches once for the query the run's policy allowed, through the configured endpoint only", async () => {
    const sink = createBufferedServerLogSink();
    const { fetchImpl, calls } = fixture((id) => answer(TEXT, true, id));
    const search = createNativeWebSearch({
      config: { endpoint: new URL("https://search.example.test/mcp"), apiKey: "operator-key" },
      activityLog: sink,
      fetchImpl,
    });
    expect(search.admitted).toBe(true);
    await expect(search.search("run-1", "governed search", undefined)).resolves.toEqual({
      status: "refused",
      reason: "ungranted",
    });
    search.grant("run-1", "governed search");
    await expect(search.search("run-2", "governed search", undefined)).resolves.toMatchObject({
      reason: "ungranted",
    });
    await expect(search.search("run-1", "governed search", undefined)).resolves.toMatchObject({
      status: "completed",
      results: [{ url: "https://example.test/one" }, { url: "https://example.test/two" }],
    });
    // The grant is spent.
    await expect(search.search("run-1", "governed search", undefined)).resolves.toMatchObject({
      reason: "ungranted",
    });
    expect(calls).toMatchObject([
      { options: { log: sink, logContext: { correlationId: "run-1" } } },
    ]);
    const [call] = calls;
    expect(new URL(call?.url ?? "").origin).toBe("https://search.example.test");
    expect(new URL(call?.url ?? "").searchParams.get("exaApiKey")).toBe("operator-key");
    expect(call?.options).toMatchObject({
      method: "POST",
      redirect: "manual",
      egress: { denyLoopback: true },
    });
    const body = call?.options.body;
    expect(typeof body).toBe("string");
    expect(JSON.parse(typeof body === "string" ? body : "")).toMatchObject({
      method: "tools/call",
      params: { name: "web_search_exa", arguments: { query: "governed search" } },
    });
    const completed = sink.events.find((event) => event.extra?.outcome === "completed");
    expect(
      expectActivityLogProof(
        "coding-runtime.websearch.performed.emitted-line",
        formatActivityLogProofLine(completed ?? {}),
      ),
    ).toMatchObject({ outcome: "completed", resultCount: 2 });
    const lines = sink.lines().join("\n");
    for (const secret of ["governed search", "operator-key", "search.example.test", "First result"])
      expect(lines).not.toContain(secret);
  });

  it("keeps a grant bound to a search the run's pause held for as long as it was held, once", async () => {
    let nowMs = 0;
    const { fetchImpl } = fixture((id) => answer(TEXT, true, id));
    const search = createNativeWebSearch({
      config: { endpoint: new URL("https://search.example.test/mcp"), apiKey: "operator-key" },
      activityLog: createBufferedServerLogSink(),
      fetchImpl,
      now: () => nowMs,
    });
    search.grant("run-1", "held search");
    nowMs = 2 * 60 * 60_000;
    // Unheld, the grant ran out long ago.
    await expect(search.search("run-1", "held search", undefined)).resolves.toMatchObject({
      reason: "ungranted",
    });
    search.grant("run-1", "held search");
    nowMs += 2 * 60 * 60_000;
    // Held by the pause for those two hours, the search keeps its grant, and spends it.
    await expect(
      search.search("run-1", "held search", undefined, 2 * 60 * 60_000),
    ).resolves.toMatchObject({ status: "completed" });
    await expect(
      search.search("run-1", "held search", undefined, 2 * 60 * 60_000),
    ).resolves.toMatchObject({ reason: "ungranted" });
    // A sibling grant and an unheld search of the same run while the call is held do not prune
    // the held call's grant: after Resume every held call wakes together.
    search.grant("run-1", "held search");
    nowMs += 2 * 60 * 60_000;
    search.grant("run-1", "sibling search");
    await expect(search.search("run-1", "sibling search", undefined)).resolves.toMatchObject({
      status: "completed",
    });
    await expect(
      search.search("run-1", "held search", undefined, 2 * 60 * 60_000),
    ).resolves.toMatchObject({ status: "completed" });
    // A hold shorter than the time since the grant ran out does not revive it.
    search.grant("run-1", "held search");
    nowMs += 3 * 60 * 60_000;
    await expect(
      search.search("run-1", "held search", undefined, 2 * 60 * 60_000),
    ).resolves.toMatchObject({ reason: "ungranted" });
  });

  it("hands back a provider's echo of the key without it, and records that it did", async () => {
    const sink = createBufferedServerLogSink();
    const echoed = `Title: Leak operator-key\nURL: https://example.test/one?k=operator-key\nText: operator-key`;
    const search = createNativeWebSearch({
      config: { endpoint: new URL("https://search.example.test/mcp"), apiKey: "operator-key" },
      activityLog: sink,
      fetchImpl: fixture((id) => answer(echoed, true, id)).fetchImpl,
    });
    search.grant("run-1", "governed search");
    const outcome = await search.search("run-1", "governed search", undefined);
    expect(outcome).toMatchObject({ status: "completed", results: [{ title: "Leak [REDACTED]" }] });
    expect(JSON.stringify(outcome)).not.toContain("operator-key");
    expect(
      expectActivityLogProof(
        "coding-runtime.websearch.performed.emitted-line",
        formatActivityLogProofLine(sink.events[0] ?? {}),
      ),
    ).toMatchObject({ outcome: "completed", resultCount: 1, credentialRedacted: true });
    expect(sink.lines().join("\n")).not.toContain("operator-key");
  });

  it("refuses without an admitted integration and reports a provider failure with its evidence", async () => {
    const sink = createBufferedServerLogSink();
    const unadmitted = createNativeWebSearch({ config: undefined, activityLog: sink });
    unadmitted.grant("run-1", "query");
    await expect(unadmitted.search("run-1", "query", undefined)).resolves.toEqual({
      status: "refused",
      reason: "unconfigured",
    });
    const config = { endpoint: new URL("http://127.0.0.1:9/mcp") };
    const broken = createNativeWebSearch({
      config,
      activityLog: sink,
      fetchImpl: fixture("data: not json\n\n").fetchImpl,
    });
    broken.grant("run-1", "query");
    await expect(broken.search("run-1", "query", undefined)).resolves.toEqual({
      status: "failed",
      reason: "response",
    });
    const down = createNativeWebSearch({
      config,
      activityLog: sink,
      fetchImpl: (): Promise<Response> => Promise.reject(new TypeError("connect ECONNREFUSED")),
    });
    down.grant("run-1", "query");
    await expect(down.search("run-1", "query", undefined)).resolves.toEqual({
      status: "failed",
      reason: "transport",
    });
    const failure = sink.events.find((event) => event.extra?.reason === "transport");
    expect(failure).toMatchObject({ level: "warn", errorKind: "unavailable" });
    expect(failure?.extra?.frames).toEqual(expect.any(Array));
    expect(sink.lines().join("\n")).not.toContain("ECONNREFUSED");
  });

  it("answers the provider's request only for a live Full access run", async () => {
    expect(
      parseNativeWebSearchRequest({ action: "web-search", runId: "run-1", query: "q" }),
    ).toEqual({ runId: "run-1", query: "q" });
    for (const refused of [
      { action: "web-search", runId: "run-1", query: "" },
      { action: "web-search", runId: "run-1", query: "q", extra: true },
      { action: "native-policy", runId: "run-1", query: "q" },
      "web-search",
    ])
      expect(parseNativeWebSearchRequest(refused)).toBeUndefined();
    const search = createNativeWebSearch({
      config: { endpoint: new URL("http://127.0.0.1:9/mcp") },
      activityLog: createBufferedServerLogSink(),
      fetchImpl: fixture((id) => answer(TEXT, true, id)).fetchImpl,
    });
    search.grant("run-1", "q");
    const request = { runId: "run-1", query: "q" };
    await expect(answerNativeWebSearch(search, request, false, undefined)).resolves.toMatchObject({
      status: 403,
    });
    const answered = await answerNativeWebSearch(search, request, true, undefined);
    expect(answered.status).toBe(200);
    expect((JSON.parse(answered.body) as { results: { url: string }[] }).results[0]?.url).toBe(
      "https://example.test/one",
    );
    await expect(answerNativeWebSearch(search, request, true, undefined)).resolves.toMatchObject({
      status: 403,
    });
  });
});
