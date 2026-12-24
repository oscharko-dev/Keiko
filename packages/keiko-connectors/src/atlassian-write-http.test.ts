// Hermetic tests for the write-lane transport helper (Issue #2244, ADR-0128 D3): method-aware
// retry eligibility, bounded backoff with recorded sleeps (no wall clock), request-body byte
// gate, and the closed status classification. No network anywhere — the port is a scripted
// fixture.

import { describe, expect, it } from "vitest";
import {
  ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES,
  ATLASSIAN_HTTP_UPLOAD_MAX_BYTES,
  type AtlassianHttpBodyPort,
  type AtlassianHttpBodyRequest,
  type AtlassianHttpBodyResult,
} from "./atlassian-http-port.js";
import {
  ATLASSIAN_SYNC_RETRY_MAX_ATTEMPTS,
  ATLASSIAN_SYNC_RETRY_MAX_DELAY_MS,
  retryDelayMs,
} from "./atlassian-sync-lane.js";
import {
  ATLASSIAN_READ_RESPONSE_MAX_BYTES,
  ATLASSIAN_WRITE_ACTION_TOTAL_TIMEOUT_MS,
  executeAtlassianWriteRequest,
  type AtlassianWriteHttpRequest,
} from "./atlassian-write-http.js";

function response(
  status: number,
  bodyText = "{}",
  extra: Partial<Extract<AtlassianHttpBodyResult, { kind: "response" }>> = {},
): AtlassianHttpBodyResult {
  return {
    kind: "response",
    status,
    bodyText,
    bodyBytes: bodyText.length,
    truncated: false,
    ...extra,
  };
}

interface ScriptedPort {
  readonly port: AtlassianHttpBodyPort;
  readonly requests: AtlassianHttpBodyRequest[];
}

function scriptedPort(results: readonly AtlassianHttpBodyResult[]): ScriptedPort {
  const requests: AtlassianHttpBodyRequest[] = [];
  const queue = [...results];
  const port: AtlassianHttpBodyPort = (request) => {
    requests.push(request);
    const next = queue.shift();
    if (next === undefined) throw new Error("scripted port exhausted");
    return Promise.resolve(next);
  };
  return { port, requests };
}

function recordedSleep(delays: number[]): (ms: number) => Promise<void> {
  return (ms: number): Promise<void> => {
    delays.push(ms);
    return Promise.resolve();
  };
}

const URL = "https://example.atlassian.net/rest/api/3/issue";

function request(over: Partial<AtlassianWriteHttpRequest> = {}): AtlassianWriteHttpRequest {
  return { method: "PUT", url: URL, bodyJson: "{}", expect: "none", ...over };
}

describe("executeAtlassianWriteRequest — classification", () => {
  it("never treats an upstream JSON claim as server-owned authentication evidence", async () => {
    const { port } = scriptedPort([response(401, '{"authentication":"confirmed"}')]);
    expect(await executeAtlassianWriteRequest({ http: port }, request())).toMatchObject({
      ok: false,
      reason: "auth-failed",
      httpStatus: 401,
    });
  });
  it.each([
    [401, "confirmed", "permission-denied"],
    [401, undefined, "auth-failed"],
    [403, "confirmed", "permission-denied"],
    [404, "confirmed", "not-found"],
  ] as const)(
    "classifies status %s with server identity proof %s without rewriting its status",
    async (status, authentication, reason) => {
      const { port, requests } = scriptedPort([
        response(status, "{}", authentication === undefined ? {} : { authentication }),
      ]);
      expect(
        await executeAtlassianWriteRequest(
          { http: port },
          request({ method: "GET", bodyJson: undefined }),
        ),
      ).toMatchObject({ ok: false, reason, httpStatus: status });
      expect(requests).toHaveLength(1);
    },
  );
  it("classifies 2xx with a parsed JSON body", async () => {
    const { port } = scriptedPort([response(201, '{"id":"10001","key":"PROJ-9"}')]);
    const outcome = await executeAtlassianWriteRequest({ http: port }, request({ expect: "json" }));
    expect(outcome).toEqual({ ok: true, status: 201, body: { id: "10001", key: "PROJ-9" } });
  });

  it.each([
    { status: 400, reason: "field-validation" },
    { status: 401, reason: "auth-failed" },
    { status: 403, reason: "permission-denied" },
    { status: 404, reason: "not-found" },
    { status: 409, reason: "conflict" },
    { status: 302, reason: "unavailable" },
  ])("maps $status to $reason without retrying", async ({ status, reason }) => {
    const delays: number[] = [];
    const { port, requests } = scriptedPort([response(status)]);
    const outcome = await executeAtlassianWriteRequest(
      { http: port, sleep: recordedSleep(delays) },
      request(),
    );
    expect(outcome).toEqual({ ok: false, reason, httpStatus: status });
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("returns Jira's own bounded client-error explanation with the closed reason (#4176)", async () => {
    const body = JSON.stringify({
      errorMessages: ["Issue does not exist", "  ", 7],
      errors: {
        customfield_10105: "Number value expected as the Sprint id.",
        summary: `bad\u0000value ${"x".repeat(400)}`,
        "not a field": "dropped",
      },
    });
    const outcome = await executeAtlassianWriteRequest(
      { http: scriptedPort([response(400, body)]).port },
      request({ method: "POST" }),
    );
    expect(outcome).toMatchObject({
      ok: false,
      reason: "field-validation",
      httpStatus: 400,
      remote: {
        // #4357 AC3: the closed fact that Jira, not Keiko, refused: set where its document is parsed.
        fromJira: true,
        fieldErrors: [
          { fieldId: "customfield_10105", message: "Number value expected as the Sprint id." },
          { fieldId: "summary" },
        ],
        messages: ["Issue does not exist"],
      },
    });
    if (outcome.ok || outcome.remote?.fieldErrors === undefined) throw new Error("Expected detail");
    expect(outcome.remote.fieldErrors[1]?.message).toMatch(/^bad value x+…$/u);
    expect(outcome.remote.fieldErrors[1]?.message).toHaveLength(198);
  });

  it.each([
    response(400, "not json"),
    response(400, '{"errors":{}}'),
    response(400, '{"errorMessages":["x"]}', { truncated: true }),
    response(503, '{"errorMessages":["server side"]}'),
  ])("omits an absent, empty, truncated or server-side explanation", async (result) => {
    const outcome = await executeAtlassianWriteRequest(
      { http: scriptedPort([result]).port },
      request(),
    );
    expect(outcome).not.toHaveProperty("remote");
  });

  it("classifies transport failures as typed timeout/unavailable", async () => {
    const timeout = await executeAtlassianWriteRequest(
      { http: scriptedPort([{ kind: "timeout" }]).port },
      request({ method: "POST" }),
    );
    expect(timeout).toEqual({ ok: false, reason: "timeout" });
    const network = await executeAtlassianWriteRequest(
      { http: scriptedPort([{ kind: "network-error" }]).port },
      request({ method: "POST" }),
    );
    expect(network).toEqual({ ok: false, reason: "unavailable" });
  });

  // A read may be large: a big instance answers its project list, field catalog or a search with far
  // more than a write ever returns. The cap for reads is its own, bounded one.
  describe("response cap by effect", () => {
    const capped =
      (bodyText: string): ScriptedPort["port"] =>
      (request) =>
        Promise.resolve(
          response(200, bodyText.slice(0, request.maxBodyBytes), {
            truncated: bodyText.length > request.maxBodyBytes,
          }),
        );
    const large = JSON.stringify(
      Array.from({ length: 450 }, (_, id) => ({ id: String(id), name: "P".repeat(800) })),
    );

    it.each([
      ["GET", "https://jira.example.com/rest/api/2/project"],
      ["POST", "https://jira.example.com/rest/api/2/search"],
      ["POST", "https://jira.example.com/jira/rest/api/2/search"],
    ] as const)(
      "reads a %s answer of %s that is larger than a write answer",
      async (method, url) => {
        const outcome = await executeAtlassianWriteRequest(
          { http: capped(large) },
          request({
            method,
            url,
            expect: "json-array",
            ...(method === "GET" ? { bodyJson: undefined } : {}),
          }),
        );
        expect(outcome).toMatchObject({ ok: true });
      },
    );

    it("asks the transport for no more than the read cap", async () => {
      const { port, requests } = scriptedPort([response(200, "[]")]);
      await executeAtlassianWriteRequest(
        { http: port },
        request({ method: "GET", bodyJson: undefined, expect: "json-array" }),
      );
      expect(requests[0]?.maxBodyBytes).toBe(ATLASSIAN_READ_RESPONSE_MAX_BYTES);
    });

    it("keeps the small cap for the answer of a write", async () => {
      const outcome = await executeAtlassianWriteRequest(
        { http: capped(large) },
        request({
          method: "POST",
          url: "https://jira.example.com/rest/api/2/issue",
          expect: "json-array",
        }),
      );
      expect(outcome).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
    });
  });

  it("classifies truncated and unparseable JSON responses as malformed-payload", async () => {
    const truncated = await executeAtlassianWriteRequest(
      { http: scriptedPort([response(200, "{...", { truncated: true })]).port },
      request({ expect: "json" }),
    );
    expect(truncated).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
    const garbage = await executeAtlassianWriteRequest(
      { http: scriptedPort([response(200, "not json")]).port },
      request({ expect: "json" }),
    );
    expect(garbage).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
  });

  it("rejects an oversized request body before any port call (bounds-exceeded)", async () => {
    const { port, requests } = scriptedPort([]);
    const outcome = await executeAtlassianWriteRequest(
      { http: port },
      request({ bodyJson: "x".repeat(ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES + 1) }),
    );
    expect(outcome).toEqual({ ok: false, reason: "bounds-exceeded" });
    expect(requests).toHaveLength(0);
  });

  it.each(["GET", "DELETE"] as const)(
    "refuses a JSON body on %s before dispatch",
    async (method) => {
      const { port, requests } = scriptedPort([]);
      expect(await executeAtlassianWriteRequest({ http: port }, request({ method }))).toEqual({
        ok: false,
        reason: "malformed-payload",
      });
      expect(requests).toHaveLength(0);
    },
  );
});

describe("executeAtlassianWriteRequest — D3 retry discipline", () => {
  it("retries GET on 5xx with exponential backoff and succeeds", async () => {
    const delays: number[] = [];
    const { port, requests } = scriptedPort([response(503), response(502), response(204, "")]);
    const outcome = await executeAtlassianWriteRequest(
      { http: port, sleep: recordedSleep(delays) },
      request({ method: "GET", bodyJson: undefined }),
    );
    expect(outcome).toEqual({ ok: true, status: 204, body: undefined });
    expect(requests).toHaveLength(3);
    expect(delays).toEqual([500, 1000]);
  });

  it("caps attempts at the D3 maximum: no retry storm on persistent 5xx", async () => {
    const delays: number[] = [];
    const { port, requests } = scriptedPort(
      Array.from({ length: ATLASSIAN_SYNC_RETRY_MAX_ATTEMPTS }, () => response(500)),
    );
    const outcome = await executeAtlassianWriteRequest(
      { http: port, sleep: recordedSleep(delays) },
      request({ method: "GET", bodyJson: undefined }),
    );
    expect(outcome).toEqual({ ok: false, reason: "unavailable", httpStatus: 500 });
    expect(requests).toHaveLength(ATLASSIAN_SYNC_RETRY_MAX_ATTEMPTS);
    expect(delays).toEqual([500, 1000, 2000, 4000]);
    expect(Math.max(...delays)).toBeLessThanOrEqual(ATLASSIAN_SYNC_RETRY_MAX_DELAY_MS);
  });

  it("honors Retry-After on GET 429 and caps it at the backoff ceiling", async () => {
    const delays: number[] = [];
    const { port } = scriptedPort([
      response(429, "{}", { retryAfterMs: 60_000 }),
      response(204, ""),
    ]);
    const outcome = await executeAtlassianWriteRequest(
      { http: port, sleep: recordedSleep(delays) },
      request({ method: "GET", bodyJson: undefined }),
    );
    expect(outcome).toEqual({ ok: true, status: 204, body: undefined });
    expect(delays).toEqual([ATLASSIAN_SYNC_RETRY_MAX_DELAY_MS]);
  });

  it("NEVER retries POST on 5xx (non-idempotent: the mutation may have committed)", async () => {
    const delays: number[] = [];
    const { port, requests } = scriptedPort([response(500)]);
    const outcome = await executeAtlassianWriteRequest(
      { http: port, sleep: recordedSleep(delays) },
      request({ method: "POST" }),
    );
    expect(outcome).toEqual({ ok: false, reason: "unavailable", httpStatus: 500 });
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("NEVER retries POST on a 429 without Retry-After", async () => {
    const { port, requests } = scriptedPort([response(429)]);
    const outcome = await executeAtlassianWriteRequest({ http: port }, request({ method: "POST" }));
    expect(outcome).toEqual({ ok: false, reason: "rate-limited", httpStatus: 429 });
    expect(requests).toHaveLength(1);
  });

  it("does not resend POST after a Retry-After-bearing 429", async () => {
    const delays: number[] = [];
    const { port, requests } = scriptedPort([
      response(429, "{}", { retryAfterMs: 1_500 }),
      response(201, '{"id":"1"}'),
    ]);
    const outcome = await executeAtlassianWriteRequest(
      { http: port, sleep: recordedSleep(delays) },
      request({ method: "POST", expect: "json" }),
    );
    expect(outcome).toEqual({ ok: false, reason: "rate-limited", httpStatus: 429 });
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("issues every attempt with the 30s write timeout and the bounded response cap", async () => {
    const { port, requests } = scriptedPort([response(204, "")]);
    await executeAtlassianWriteRequest({ http: port }, request());
    expect(requests[0]).toMatchObject({ timeoutMs: 30_000, maxBodyBytes: 262_144, method: "PUT" });
  });

  // KEIKO-0318: `deps.signal` was accepted and checked between retry attempts, but never
  // forwarded into the transport call itself, so aborting mid-request never cancelled the
  // in-flight request — the caller stayed blocked for up to the full per-request timeout. Every
  // port call (initial attempt and every retry) must carry the EXACT AbortSignal instance passed
  // in, so the adapter can compose it with its own timeout and tear the request down immediately.
  it.each(["GET", "PUT", "POST", "DELETE"] as const)(
    "forwards cancellation into every $method call and GET retry (KEIKO-0318)",
    async (method) => {
      const controller = new AbortController();
      const delays: number[] = [];
      const { port, requests } = scriptedPort([response(503), response(204, "")]);
      const outcome = await executeAtlassianWriteRequest(
        { http: port, sleep: recordedSleep(delays), signal: controller.signal },
        request({
          method,
          ...(method === "GET" || method === "DELETE" ? { bodyJson: undefined } : {}),
        }),
      );
      expect(outcome).toEqual(
        method === "GET"
          ? { ok: true, status: 204, body: undefined }
          : { ok: false, reason: "unavailable", httpStatus: 503 },
      );
      expect(requests).toHaveLength(method === "GET" ? 2 : 1);
      for (const issued of requests) {
        expect(issued.signal).toBe(controller.signal);
      }
    },
  );

  it.each([
    {
      kind: "response",
      status: 429,
      bodyText: "{}",
      bodyBytes: 2,
      truncated: false,
      retryAfterMs: 500,
    },
    response(503),
    { kind: "network-error" },
    { kind: "timeout" },
  ] satisfies readonly AtlassianHttpBodyResult[])(
    "never repeats DELETE after an uncertain $kind response",
    async (result) => {
      const { port, requests } = scriptedPort([result, response(204, "")]);
      const delays: number[] = [];
      expect(
        await executeAtlassianWriteRequest(
          { http: port, sleep: recordedSleep(delays) },
          request({ method: "DELETE", bodyJson: undefined }),
        ),
      ).toMatchObject({ ok: false });
      expect(requests).toHaveLength(1);
      expect(delays).toEqual([]);
    },
  );

  // KEIKO-0318: the retry loop must respect an aggregate deadline across attempts. Without it a
  // hostile upstream that hangs at the per-request timeout ceiling for every attempt holds the
  // governed write action for minutes. With an injected clock and injected sleep that advances
  // it, once the clock crosses the aggregate deadline the executor stops issuing further
  // requests.
  it("stops retrying once the aggregate deadline is crossed (KEIKO-0318)", async () => {
    const START = 1_000_000;
    let clock = START;
    const advancingSleep = (ms: number): Promise<void> => {
      clock += ms;
      return Promise.resolve();
    };
    // Simulate the worst-case hostile server: every request hangs for the full per-request
    // timeout, then answers with a 429 carrying an 8s Retry-After. The port ADVANCES the clock
    // by the actual timeoutMs it was given, matching real-world timeout behaviour.
    const requestCount = { n: 0 };
    const port: AtlassianHttpBodyPort = (req) => {
      requestCount.n += 1;
      clock += req.timeoutMs;
      return Promise.resolve({
        kind: "response",
        status: 429,
        bodyText: "",
        bodyBytes: 0,
        truncated: false,
        retryAfterMs: 8_000,
      });
    };
    const outcome = await executeAtlassianWriteRequest(
      { http: port, sleep: advancingSleep, now: () => clock },
      request({ method: "GET", bodyJson: undefined }),
    );
    expect(outcome).toEqual({ ok: false, reason: "rate-limited", httpStatus: 429 });
    // The executor must have stopped before the D3 max-attempt count. 5 attempts at 30s + 4×8s
    // = 182 s, which is EXACTLY the aggregate deadline — so with any hostile behaviour that
    // pads the per-request time, fewer than 5 attempts must run before the deadline binds.
    expect(requestCount.n).toBeLessThan(ATLASSIAN_SYNC_RETRY_MAX_ATTEMPTS);
    // Total wall-time consumed must not exceed the aggregate ceiling by more than one in-flight
    // request's worth (which is the pre-attempt timeout clamp's floor).
    expect(clock - START).toBeLessThanOrEqual(
      ATLASSIAN_WRITE_ACTION_TOTAL_TIMEOUT_MS + ATLASSIAN_SYNC_RETRY_MAX_DELAY_MS,
    );
  });

  // KEIKO-0247: the D3 backoff formula lives in ONE canonical helper (retryDelayMs, exported from
  // atlassian-sync-lane). This lane's observed sleep delays must equal that helper's outputs so a
  // divergent local copy cannot re-appear silently.
  it("delegates to the canonical retryDelayMs — no local copy of the D3 formula", async () => {
    const delays: number[] = [];
    const { port } = scriptedPort([
      response(500),
      response(500),
      response(500),
      response(500),
      response(204, ""),
    ]);
    await executeAtlassianWriteRequest(
      { http: port, sleep: recordedSleep(delays) },
      request({ method: "GET", bodyJson: undefined }),
    );
    const expected = Array.from({ length: ATLASSIAN_SYNC_RETRY_MAX_ATTEMPTS - 1 }, (_, index) =>
      retryDelayMs(index + 1, undefined),
    );
    expect(delays).toEqual(expected);
  });
});

describe("mutation delivery continuity (#4083/#4081)", () => {
  it.each(
    (["PUT", "POST"] as const).flatMap((method) =>
      [500, 429].map((status) => ({ method, status })),
    ),
  )(
    "never resends $method after a possibly committed $status response",
    async ({ method, status }) => {
      let writes = 0;
      let remoteValue = "initial";
      const delays: number[] = [];
      const port: AtlassianHttpBodyPort = () => {
        writes += 1;
        remoteValue = "requested";
        if (writes === 1) {
          remoteValue = "concurrent-actor-change";
          return Promise.resolve(response(status, "{}", { retryAfterMs: 500 }));
        }
        return Promise.resolve(response(204, ""));
      };
      const outcome = await executeAtlassianWriteRequest(
        { http: port, sleep: recordedSleep(delays) },
        request({ method }),
      );
      expect(writes).toBe(1);
      expect(remoteValue).toBe("concurrent-actor-change");
      expect(delays).toEqual([]);
      expect(outcome.ok).toBe(false);
    },
  );
});

it.each([{ items: [] }, { items: [{ id: "10000", key: "KEIKO" }] }])(
  "reads bounded Jira collection responses without changing object-response callers",
  async ({ items }) => {
    const fixture = scriptedPort([response(200, JSON.stringify(items))]);
    await expect(
      executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: "json-array" },
      ),
    ).resolves.toEqual({ ok: true, status: 200, body: undefined, items });
    expect(fixture.requests).toHaveLength(1);
  },
);

it.each([true, false, 0, -1, 10000, "", "Observed text", null])(
  "preserves the explicit JSON scalar %j without changing record/array modes",
  async (scalar) => {
    const fixture = scriptedPort([response(200, JSON.stringify(scalar))]);
    expect(
      await executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: "json-scalar" },
      ),
    ).toEqual({ ok: true, status: 200, body: undefined, scalar });
    expect(fixture.requests).toHaveLength(1);
  },
);
it.each(["{}", "[]", "", "undefined", "NaN", "1e309", "<html>Unavailable</html>"])(
  "refuses a non-scalar or invalid native JSON response: %s",
  async (bodyText) => {
    const fixture = scriptedPort([response(200, bodyText)]);
    expect(
      await executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: "json-scalar" },
      ),
    ).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
    expect(fixture.requests).toHaveLength(1);
  },
);
it.each([
  ["50", "50"],
  ['"50"', "50"],
  ["metric.a\nmetric.b", "metric.a\nmetric.b"],
  ["", ""],
  ["true", "true"],
])("reads the text/plain scalar %j literally in text-scalar mode", async (bodyText, scalar) => {
  const fixture = scriptedPort([response(200, bodyText)]);
  expect(
    await executeAtlassianWriteRequest(
      { http: fixture.port },
      { method: "GET", url: URL, expect: "text-scalar" },
    ),
  ).toEqual({ ok: true, status: 200, body: undefined, scalar });
});
it.each(["a\u0000b", "a\u001bb"])(
  "refuses control characters and truncation in text-scalar mode: %j",
  async (bodyText) => {
    const fixture = scriptedPort([response(200, bodyText)]);
    expect(
      await executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: "text-scalar" },
      ),
    ).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
    const cut = scriptedPort([response(200, "ok", { truncated: true })]);
    expect(
      await executeAtlassianWriteRequest(
        { http: cut.port },
        { method: "GET", url: URL, expect: "text-scalar" },
      ),
    ).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
  },
);
it("refuses truncated scalar JSON even when its retained prefix is valid", async () => {
  const fixture = scriptedPort([response(200, "true", { truncated: true })]);
  expect(
    await executeAtlassianWriteRequest(
      { http: fixture.port },
      { method: "GET", url: URL, expect: "json-scalar" },
    ),
  ).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
});
it.each(["json", "json-array"] as const)(
  "does not admit a scalar into the existing %s response mode",
  async (expectShape) => {
    const fixture = scriptedPort([response(200, "false")]);
    expect(
      await executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: expectShape },
      ),
    ).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
  },
);
it("retains bounded read retry discipline for scalar responses", async () => {
  const delays: number[] = [];
  const fixture = scriptedPort([
    response(429, "{}", { retryAfterMs: 750 }),
    response(200, "false"),
  ]);
  expect(
    await executeAtlassianWriteRequest(
      { http: fixture.port, sleep: recordedSleep(delays) },
      { method: "GET", url: URL, expect: "json-scalar" },
    ),
  ).toEqual({ ok: true, status: 200, body: undefined, scalar: false });
  expect(fixture.requests).toHaveLength(2);
  expect(delays).toEqual([750]);
});
it("keeps scalar protocol decoding from replaying a mutation", async () => {
  const fixture = scriptedPort([response(503), response(200, "true")]);
  expect(
    await executeAtlassianWriteRequest(
      { http: fixture.port },
      { method: "POST", url: URL, expect: "json-scalar" },
    ),
  ).toMatchObject({ ok: false, reason: "unavailable", httpStatus: 503 });
  expect(fixture.requests).toHaveLength(1);
});

it.each([
  {
    bodyText: '{"columnConfig":"SYSTEM","columnLayoutItems":[]}',
    parsed: { body: { columnConfig: "SYSTEM", columnLayoutItems: [] } },
  },
  {
    bodyText: '[{"value":"summary","label":"Summary"}]',
    parsed: { body: undefined, items: [{ value: "summary", label: "Summary" }] },
  },
])(
  "admits only the explicitly selected versioned object/array format: $bodyText",
  async ({ bodyText, parsed }) => {
    const fixture = scriptedPort([response(200, bodyText)]);
    expect(
      await executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: "json-object-or-array" },
      ),
    ).toEqual({ ok: true, status: 200, ...parsed });
    expect(fixture.requests).toHaveLength(1);
  },
);
it.each(["false", "0", "null", '"text"', "", "["])(
  "rejects scalar or malformed JSON in object/array mode: %s",
  async (bodyText) => {
    const fixture = scriptedPort([response(200, bodyText)]);
    expect(
      await executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: "json-object-or-array" },
      ),
    ).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
  },
);
it("rejects a truncated but otherwise valid object/array response", async () => {
  const fixture = scriptedPort([response(200, "[]", { truncated: true })]);
  expect(
    await executeAtlassianWriteRequest(
      { http: fixture.port },
      { method: "GET", url: URL, expect: "json-object-or-array" },
    ),
  ).toEqual({ ok: false, reason: "malformed-payload", httpStatus: 200 });
});

describe("governed uploads (#4176)", () => {
  const upload = {
    contentType: "multipart/form-data; boundary=keiko-test",
    bytes: new Uint8Array(8),
  };
  it("sends one multipart POST with the upload's own request budget and never retries it", async () => {
    const fixture = scriptedPort([response(503), response(200, "[]")]);
    const outcome = await executeAtlassianWriteRequest(
      { http: fixture.port },
      { method: "POST", url: URL, expect: "json-array", upload },
    );
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable" });
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]).toMatchObject({ method: "POST", upload, timeoutMs: 60_000 });
    expect(fixture.requests[0]?.bodyJson).toBeUndefined();
  });
  it.each([
    ["PUT", { method: "PUT" as const, upload }],
    ["POST with a JSON body", { method: "POST" as const, upload, bodyJson: "{}" }],
  ])("refuses an upload on %s before the port is called", async (_label, extra) => {
    const fixture = scriptedPort([response(200, "[]")]);
    await expect(
      executeAtlassianWriteRequest(
        { http: fixture.port },
        { url: URL, expect: "json-array", ...extra },
      ),
    ).resolves.toEqual({ ok: false, reason: "malformed-payload" });
    expect(fixture.requests).toHaveLength(0);
  });
  it("refuses an upload past the transport ceiling before the port is called", async () => {
    const fixture = scriptedPort([response(200, "[]")]);
    await expect(
      executeAtlassianWriteRequest(
        { http: fixture.port },
        {
          method: "POST",
          url: URL,
          expect: "json-array",
          upload: { ...upload, bytes: new Uint8Array(ATLASSIAN_HTTP_UPLOAD_MAX_BYTES + 1) },
        },
      ),
    ).resolves.toEqual({ ok: false, reason: "bounds-exceeded" });
    expect(fixture.requests).toHaveLength(0);
  });
});

it.each([response(200, "{}"), response(200, "["), response(200, "[]", { truncated: true })])(
  "refuses malformed or truncated collection responses",
  async (reply) => {
    const fixture = scriptedPort([reply]);
    await expect(
      executeAtlassianWriteRequest(
        { http: fixture.port },
        { method: "GET", url: URL, expect: "json-array" },
      ),
    ).resolves.toMatchObject({ ok: false, reason: "malformed-payload" });
  },
);
