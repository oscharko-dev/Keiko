import { describe, expect, it, vi } from "vitest";

import { requestLiteLLMRerank, type LiteLLMRerankRequest } from "./rerank-adapter.js";
import { OutboundHttpEgressError } from "./http.js";
import {
  nullModelGatewayLogSink,
  type ModelGatewayLogEvent,
  type ModelGatewayLogSink,
} from "./observability.js";

const SECRET_API_KEY = "sk-rerank-secret-1234567890";
const QUERY = "Which policy mentions alpha?";
const DOCUMENTS = ["alpha document", "beta document", "gamma document"];

function baseRequest(overrides: Partial<LiteLLMRerankRequest> = {}): LiteLLMRerankRequest {
  return {
    endpoint: "https://litellm.local/v1",
    apiKey: SECRET_API_KEY,
    modelId: "qwen3-reranker",
    query: QUERY,
    documents: DOCUMENTS,
    topN: 2,
    log: nullModelGatewayLogSink,
    logContext: { correlationId: "rerank-fixture" },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("requestLiteLLMRerank", () => {
  it("sends the Cohere-compatible model, query, documents, and top_n body", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(jsonResponse({ results: [{ index: 2, relevance_score: 0.91 }] })),
    );

    const outcome = await requestLiteLLMRerank(baseRequest({ fetchImpl }));

    expect(outcome.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://litellm.local/v1/rerank");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${SECRET_API_KEY}`);
    expect(typeof init.body).toBe("string");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "qwen3-reranker",
      query: QUERY,
      documents: DOCUMENTS,
      top_n: 2,
    });
  });

  // #4821: Hugging Face TEI speaks its own shape: `texts` in, a bare array of `{ index, score }` out.
  it("speaks the TEI shape when the reranker is configured with api tei", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          DOCUMENTS.map((_text, index) => ({ index, score: [0.12, 0.93, 0.05][index] })),
        ),
      ),
    );

    const outcome = await requestLiteLLMRerank(baseRequest({ fetchImpl, api: "tei" }));

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://litellm.local/v1/rerank");
    expect(JSON.parse(init.body as string)).toEqual({
      query: QUERY,
      texts: DOCUMENTS,
      truncate: true,
    });
    expect(outcome).toEqual({
      ok: true,
      value: {
        modelId: "qwen3-reranker",
        results: [
          { index: 0, relevanceScore: 0.12 },
          { index: 1, relevanceScore: 0.93 },
          { index: 2, relevanceScore: 0.05 },
        ],
      },
    });
  });

  it("judges a pool larger than TEI's client batch in batches and merges them by score", async () => {
    const documents = Array.from({ length: 40 }, (_, i) => `passage ${String(i)}`);
    const bodies: { readonly texts: readonly string[] }[] = [];
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as { readonly texts: readonly string[] };
      bodies.push(body);
      // First batch: its best passage scores 0.5; second batch: its local index 3 scores 0.9,
      // local index 1 scores 0.2. TEI scores every text it was sent.
      const scores: Readonly<Record<string, number>> =
        bodies.length === 1 ? { 4: 0.5, 0: 0.1 } : { 3: 0.9, 1: 0.2 };
      const answer = body.texts.map((_text, index) => ({
        index,
        score: scores[String(index)] ?? 0,
      }));
      return Promise.resolve(jsonResponse(answer));
    });

    const outcome = await requestLiteLLMRerank(
      baseRequest({ fetchImpl, api: "tei", documents, topN: 3 }),
    );

    expect(bodies.map((body) => body.texts.length)).toEqual([32, 8]);
    expect(outcome).toEqual({
      ok: true,
      value: {
        modelId: "qwen3-reranker",
        results: [
          { index: 35, relevanceScore: 0.9 },
          { index: 4, relevanceScore: 0.5 },
          { index: 33, relevanceScore: 0.2 },
        ],
      },
    });
  });

  it("fails the whole TEI pool when one batch fails", async () => {
    const documents = Array.from({ length: 40 }, (_, i) => `passage ${String(i)}`);
    let calls = 0;
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        api: "tei",
        documents,
        fetchImpl: () => {
          calls += 1;
          return Promise.resolve(
            calls === 1
              ? jsonResponse(documents.slice(0, 32).map((_text, index) => ({ index, score: 0.4 })))
              : jsonResponse({}, 429),
          );
        },
      }),
    );
    expect(outcome).toEqual({ ok: false, kind: "rate-limited" });
  });

  it.each([
    ["a TEI reranker answering in the Cohere shape", "tei", { results: [{ index: 0, score: 1 }] }],
    ["a Cohere reranker answering with a bare array", "cohere", [{ index: 0, relevance_score: 1 }]],
    [
      "a TEI reranker repeating an index",
      "tei",
      [
        { index: 0, score: 1 },
        { index: 0, score: 0.5 },
      ],
    ],
    ["a TEI reranker naming an index outside the texts", "tei", [{ index: 7, score: 1 }]],
    ["a TEI reranker answering without a score", "tei", [{ index: 0 }]],
    ["a TEI reranker answering with bare indices", "tei", [0, 1]],
    ["a TEI reranker answering with no result", "tei", []],
    [
      "a TEI reranker answering for fewer texts than it was sent",
      "tei",
      [
        { index: 0, score: 1 },
        { index: 1, score: 0.5 },
      ],
    ],
  ] as const)("fails closed on %s", async (_name, api, body) => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({ api, fetchImpl: () => Promise.resolve(jsonResponse(body)) }),
    );
    expect(outcome).toEqual({ ok: false, kind: "invalid-response" });
  });

  it.each([
    ["a string score", '{"index":0,"relevance_score":"0.72"}'],
    ["a non-finite score", '{"index":0,"relevance_score":1e309}'],
    ["an absent score", '{"index":0}'],
    ["a null score", '{"index":0,"relevance_score":null}'],
    ["a null score before a valid alias", '{"index":0,"relevance_score":null,"score":0.72}'],
    ["a bare index", "0"],
  ])("rejects %s anywhere in a Cohere-compatible result", async (_name, row) => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        api: "cohere",
        fetchImpl: () =>
          Promise.resolve(new Response(`{"results":[{"index":1,"relevance_score":0.91},${row}]}`)),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind: "invalid-response" });
  });

  it.each(["relevanceScore", "score"])(
    "accepts %s when preferred score fields are absent",
    async (field) => {
      const outcome = await requestLiteLLMRerank(
        baseRequest({
          api: "cohere",
          fetchImpl: () =>
            Promise.resolve(jsonResponse({ results: [{ index: 1, [field]: 0.72 }] })),
        }),
      );

      expect(outcome).toEqual({
        ok: true,
        value: { modelId: "qwen3-reranker", results: [{ index: 1, relevanceScore: 0.72 }] },
      });
    },
  );

  it.each([
    {
      server: "LiteLLM",
      api: "cohere",
      response: {
        id: "rank-litellm-1",
        results: [
          { index: 1, relevance_score: 0.88 },
          { index: 0, relevance_score: 0.23 },
        ],
      },
      expectedResults: [
        { index: 1, relevanceScore: 0.88 },
        { index: 0, relevanceScore: 0.23 },
      ],
    },
    {
      server: "vLLM",
      api: "cohere",
      response: {
        id: "rank-vllm-1",
        model: "local-cross-encoder",
        usage: { prompt_tokens: 19, total_tokens: 19 },
        results: [
          { index: 1, document: { text: "beta document" }, relevance_score: 0.81 },
          { index: 0, document: { text: "alpha document" }, relevance_score: 0.13 },
        ],
      },
      expectedResults: [
        { index: 1, relevanceScore: 0.81 },
        { index: 0, relevanceScore: 0.13 },
      ],
    },
    {
      server: "llama.cpp",
      api: "cohere",
      response: {
        model: "local-ranker.gguf",
        object: "list",
        usage: { prompt_tokens: 27, total_tokens: 27 },
        results: [
          { index: 1, relevance_score: 1.24 },
          { index: 0, relevance_score: -2.35 },
        ],
      },
      expectedResults: [
        { index: 1, relevanceScore: 1.24 },
        { index: 0, relevanceScore: -2.35 },
      ],
    },
    {
      server: "TEI",
      api: "tei",
      response: [
        { index: 1, score: 0.92 },
        { index: 0, score: 0.26 },
        { index: 2, score: 0.04 },
      ],
      expectedResults: [
        { index: 1, relevanceScore: 0.92 },
        { index: 0, relevanceScore: 0.26 },
        { index: 2, relevanceScore: 0.04 },
      ],
    },
  ] as const)(
    "normalizes the $server response fixture",
    async ({ api, response, expectedResults }) => {
      const outcome = await requestLiteLLMRerank(
        baseRequest({ api, fetchImpl: () => Promise.resolve(jsonResponse(response)) }),
      );

      expect(outcome).toEqual({
        ok: true,
        value: {
          modelId: "qwen3-reranker",
          results: expectedResults,
        },
      });
    },
  );

  it("maps response indices back to original candidate positions in provider order", async () => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({
              results: [
                { index: 2, relevance_score: 0.95 },
                { index: 0, relevance_score: 0.7 },
              ],
            }),
          ),
      }),
    );

    expect(outcome).toEqual({
      ok: true,
      value: {
        modelId: "qwen3-reranker",
        results: [
          { index: 2, relevanceScore: 0.95 },
          { index: 0, relevanceScore: 0.7 },
        ],
      },
    });
  });

  it("maps sorted document-text responses back to unique original documents", async () => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({
              results: [
                { document: { text: "beta document" }, relevance_score: 0.8 },
                { document: "alpha document", relevance_score: 0.5 },
              ],
            }),
          ),
      }),
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.results.map((item) => item.index)).toEqual([1, 0]);
    }
  });

  it.each([
    [401, "wrong-header"],
    [403, "wrong-header"],
    [404, "unsupported-model"],
    [429, "rate-limited"],
    // A proxy that gave up waiting for the reranker: it was not answered.
    [408, "timeout"],
    [504, "timeout"],
  ] as const)("maps HTTP %i to %s", async (status, kind) => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({ error: { message: "do not leak provider body" } }, status),
          ),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind });
  });

  it("maps timeout failures to timeout", async () => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () => Promise.reject(new DOMException("deadline", "TimeoutError")),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind: "timeout" });
  });

  it("maps a deadline that passes while the body is still arriving to timeout", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        controller.error(new DOMException("deadline", "TimeoutError"));
      },
    });
    const outcome = await requestLiteLLMRerank(
      baseRequest({ fetchImpl: () => Promise.resolve(new Response(stalled, { status: 200 })) }),
    );

    expect(outcome).toEqual({ ok: false, kind: "timeout" });
  });

  it("maps a caller-cancelled request to cancelled, not timeout", async () => {
    const controller = new AbortController();
    controller.abort();
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        signal: controller.signal,
        fetchImpl: () => Promise.reject(new DOMException("aborted", "AbortError")),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind: "cancelled" });
  });

  it("returns invalid-response when the provider payload contains a duplicate result index", async () => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({
              results: [
                { index: 0, relevance_score: 0.9 },
                { index: 0, relevance_score: 0.5 },
              ],
            }),
          ),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind: "invalid-response" });
  });

  it("returns invalid-response when the provider payload contains an out-of-range result index", async () => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({ results: [{ index: DOCUMENTS.length, relevance_score: 0.9 }] }),
          ),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind: "invalid-response" });
  });

  it.each([
    ["PROXY_UNREACHABLE", "proxy-unreachable"],
    ["PROXY_AUTH_REQUIRED", "proxy-auth-required"],
    ["PROXY_EGRESS_FAILED", "proxy-egress-failed"],
    ["PROXY_BLOCKED_BY_POLICY", "proxy-blocked-by-policy"],
    ["TLS_CA_FAILURE", "tls-ca-failure"],
  ] as const)("maps egress %s to %s", async (code, kind) => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () => Promise.reject(new OutboundHttpEgressError(code, "egress failed")),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind });
  });

  it("returns invalid-response for ambiguous response shapes without guessing", async () => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () => Promise.resolve(jsonResponse({ results: [{ relevance_score: 0.8 }] })),
      }),
    );

    expect(outcome).toEqual({ ok: false, kind: "invalid-response" });
  });

  it("does not leak query, documents, endpoint, API key, or provider body in error outcomes", async () => {
    const outcome = await requestLiteLLMRerank(
      baseRequest({
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse(
              {
                error: {
                  message: `${SECRET_API_KEY} ${QUERY} ${DOCUMENTS[0] ?? ""}`,
                },
              },
              500,
            ),
          ),
      }),
    );

    const serialized = JSON.stringify(outcome);
    expect(outcome).toEqual({ ok: false, kind: "transport" });
    expect(serialized).not.toContain(SECRET_API_KEY);
    expect(serialized).not.toContain(QUERY);
    expect(serialized).not.toContain(DOCUMENTS[0] ?? "");
    expect(serialized).not.toContain("litellm.local");
  });

  // The rerank transport used to call `gatewayFetch` without a sink, so a failing reranker wrote
  // its `http.gateway.fetch.failed` line into the null sink and only bumped `portUnwired`.
  it("writes the transport failure line to the supplied sink under the caller correlation id", async () => {
    const events: ModelGatewayLogEvent[] = [];
    const log: ModelGatewayLogSink = {
      write(event: ModelGatewayLogEvent): void {
        events.push(event);
      },
    };
    const fetchImpl = vi.fn(() => Promise.reject(new Error("no route to reranker")));

    const outcome = await requestLiteLLMRerank(
      baseRequest({ fetchImpl, log, logContext: { correlationId: "rerank-corr-1" } }),
    );

    expect(outcome).toEqual({ ok: false, kind: "transport" });
    const failed = events.find((event) => event.op === "http.gateway.fetch.failed");
    expect(failed).toBeDefined();
    expect(failed?.correlationId).toBe("rerank-corr-1");
    expect(JSON.stringify(events)).not.toContain(SECRET_API_KEY);
  });
});
