// Issue #2241 — gatewayFetch-backed AtlassianHttpPort adapter tests. Hermetic: an injected
// fetchImpl fake replaces the platform fetch, so no request leaves the process. Asserts the
// ADR-0128 D2/D3 posture directly: the Authorization header is materialised only at the outbound
// hop, only the connector's configured host is contacted, redirects are surfaced (never
// followed), and every transport failure classifies into the closed, content-free result union.

import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  AtlassianCredentialCustodyError,
  atlassianAuthorizationHeaderValue,
  type AtlassianCredentialExecutionResolver,
  type AtlassianResolvedCredential,
  type AtlassianHttpRequest,
  type AtlassianHttpBodyRequest,
} from "@oscharko-dev/keiko-connectors";
import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  createGatewayAtlassianHttpBodyPort,
  createGatewayAtlassianHttpPort,
  exceedsBodyByteCeiling,
} from "./httpComposition.js";

const SYNTHETIC_TOKEN = ["ATATT", "port", "test", "0123456789", "abcdefghij"].join("");
const SYNTHETIC_EMAIL = ["port-tester", "@", "example", ".", "com"].join("");
const AUTH_REF = `atlassian-cred:${"Cc3-_".repeat(4)}Xx`;

const CREDENTIAL: AtlassianResolvedCredential = {
  scheme: "basic-api-token",
  accountEmail: SYNTHETIC_EMAIL,
  apiToken: SYNTHETIC_TOKEN,
};

it.each([429, 503])(
  "does not retry a server-owned one-shot identity GET after HTTP %s",
  async (status) => {
    const { fetchImpl, calls } = fetchFake(status);
    const options = {
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials: resolver(),
      fetchImpl,
      singleAttempt: true as const,
    };
    const request = {
      method: "GET",
      url: "https://acme.example/rest/api/2/myself",
      timeoutMs: 1000,
      maxBodyBytes: 4096,
    } as const;
    expect(await createGatewayAtlassianHttpBodyPort(options)(request)).toMatchObject({
      kind: "response",
      status,
    });
    expect(calls).toHaveLength(1);
    expect(await createGatewayAtlassianHttpPort(options)(request)).toEqual({
      kind: "response",
      status,
    });
    expect(calls).toHaveLength(2);
  },
);

function resolver(): AtlassianCredentialExecutionResolver & { readonly resolvedRefs: string[] } {
  const resolvedRefs: string[] = [];
  return {
    resolvedRefs,
    resolveForExecution: (authRef: string): AtlassianResolvedCredential => {
      resolvedRefs.push(authRef);
      return CREDENTIAL;
    },
  };
}

interface RecordedFetch {
  readonly url: string;
  readonly authorization: string | null;
}

function fetchUrlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

function fetchFake(
  status: number,
  headers: Record<string, string> = {},
): { readonly fetchImpl: typeof fetch; readonly calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: fetchUrlOf(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return Promise.resolve(new Response(null, { status, headers }));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function port(
  fetchImpl: typeof fetch,
  credentials: AtlassianCredentialExecutionResolver,
): ReturnType<typeof createGatewayAtlassianHttpPort> {
  return createGatewayAtlassianHttpPort({
    baseUrl: "https://acme.example",
    authRef: AUTH_REF,
    credentials,
    fetchImpl,
  });
}

describe("createGatewayAtlassianHttpPort", () => {
  it("refuses escape from the configured context path before credential resolution", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = fetchFake(200);
    const scoped = createGatewayAtlassianHttpPort({
      baseUrl: "https://acme.example/jira",
      authRef: AUTH_REF,
      credentials,
      fetchImpl,
    });
    await expect(
      scoped({ method: "GET", url: "https://acme.example/admin", timeoutMs: 100 }),
    ).rejects.toThrow(AtlassianCredentialCustodyError);
    expect(calls).toHaveLength(0);
    expect(credentials.resolvedRefs).toHaveLength(0);
  });
  it("materialises Basic auth from the execution resolver only at the outbound hop", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = fetchFake(200);
    const result = await port(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/rest/api/3/myself",
      timeoutMs: 30_000,
    });
    expect(result).toEqual({ kind: "response", status: 200 });
    expect(credentials.resolvedRefs).toEqual([AUTH_REF]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://acme.example/rest/api/3/myself");
    expect(calls[0]?.authorization).toBe(atlassianAuthorizationHeaderValue(CREDENTIAL));
    // The result union physically cannot carry the credential.
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC_TOKEN);
  });

  it("refuses a request URL off the connector's configured host before any fetch", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = fetchFake(200);
    const boundPort = port(fetchImpl, credentials);
    await expect(
      boundPort({ method: "GET", url: "https://evil.example/rest/api/3/myself", timeoutMs: 100 }),
    ).rejects.toThrow(AtlassianCredentialCustodyError);
    await expect(
      boundPort({ method: "GET", url: "http://acme.example/rest/api/3/myself", timeoutMs: 100 }),
    ).rejects.toThrow(AtlassianCredentialCustodyError);
    await expect(
      boundPort({ method: "GET", url: "https://u:p@acme.example/x", timeoutMs: 100 }),
    ).rejects.toThrow(AtlassianCredentialCustodyError);
    expect(calls).toHaveLength(0);
    expect(credentials.resolvedRefs).toHaveLength(0);
  });

  it("rejects an unsafe base URL at construction time", () => {
    expect(() =>
      createGatewayAtlassianHttpPort({
        baseUrl: "http://acme.example",
        authRef: AUTH_REF,
        credentials: resolver(),
      }),
    ).toThrow(AtlassianCredentialCustodyError);
  });

  it("surfaces a redirect as its status without following it (fail closed, D3)", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = fetchFake(302, { location: "https://elsewhere.example/login" });
    const result = await port(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/rest/api/user/current",
      timeoutMs: 30_000,
    });
    expect(result).toEqual({ kind: "response", status: 302 });
    expect(calls).toHaveLength(1);
  });

  it("classifies an aborted request as timeout", async () => {
    const credentials = resolver();
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation timed out.", "TimeoutError"));
        });
      })) as typeof fetch;
    const result = await port(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/rest/api/3/myself",
      timeoutMs: 5,
    });
    expect(result).toEqual({ kind: "timeout" });
  });

  it("classifies a network refusal as network-error without leaking the cause", async () => {
    const credentials = resolver();
    const fetchImpl = ((): Promise<Response> =>
      Promise.reject(
        new TypeError(`fetch failed: token ${SYNTHETIC_TOKEN} must not surface`),
      )) as typeof fetch;
    const result = await port(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/rest/api/3/myself",
      timeoutMs: 100,
    });
    expect(result).toEqual({ kind: "network-error" });
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC_TOKEN);
  });

  it.each(["CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "TLS_CA_FAILURE"])(
    "classifies %s without exposing certificate or endpoint data",
    async (code) => {
      const fetchImpl = (): Promise<Response> =>
        Promise.reject(
          new TypeError("synthetic transport failure", {
            cause: Object.assign(new Error("synthetic certificate"), { code }),
          }),
        );
      const result = await bodyPort(
        fetchImpl,
        resolver(),
      )({
        method: "GET",
        url: "https://acme.example/rest/api/2/serverInfo",
        timeoutMs: 100,
        maxBodyBytes: 65536,
      });
      expect(result).toEqual({ kind: "network-error", reason: "tls" });
    },
  );

  it("clamps a hostile timeout budget instead of honoring it", async () => {
    const credentials = resolver();
    const { fetchImpl } = fetchFake(200);
    const result = await port(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/rest/api/3/myself",
      timeoutMs: Number.POSITIVE_INFINITY,
    });
    expect(result).toEqual({ kind: "response", status: 200 });
  });
});

// ─── Bounded-body ingestion channel (Issue #2242, ADR-0128 D3/D5) ─────────────
function bodyFetchFake(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): { readonly fetchImpl: typeof fetch; readonly calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: fetchUrlOf(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return Promise.resolve(new Response(body, { status, headers }));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function bodyPort(
  fetchImpl: typeof fetch,
  credentials: AtlassianCredentialExecutionResolver,
): ReturnType<typeof createGatewayAtlassianHttpBodyPort> {
  return createGatewayAtlassianHttpBodyPort({
    baseUrl: "https://acme.example",
    authRef: AUTH_REF,
    credentials,
    fetchImpl,
  });
}

describe("createGatewayAtlassianHttpBodyPort", () => {
  it("reads the body up to the cap, decodes UTF-8, and reports exact byte counts", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = bodyFetchFake(200, '{"results":[]}');
    const result = await bodyPort(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/spaces",
      timeoutMs: 60_000,
      maxBodyBytes: 1_000,
    });
    expect(result).toEqual({
      kind: "response",
      status: 200,
      bodyText: '{"results":[]}',
      bodyBytes: 14,
      truncated: false,
    });
    expect(calls[0]?.authorization).toBe(atlassianAuthorizationHeaderValue(CREDENTIAL));
  });

  it("stops reading at the cap (truncated, never buffered past it) — boundary exact", async () => {
    const credentials = resolver();
    const exactly = await bodyPort(
      bodyFetchFake(200, "abcdefgh").fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/pages/1",
      timeoutMs: 60_000,
      maxBodyBytes: 8,
    });
    // A body exactly at the cap reads fully but reports truncated (the reader cannot know the
    // stream ended without asking for more) — the caller treats it as capped, fail closed.
    expect(exactly).toMatchObject({ bodyBytes: 8, bodyText: "abcdefgh" });
    const over = await bodyPort(
      bodyFetchFake(200, "abcdefgh-overflow").fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/pages/1",
      timeoutMs: 60_000,
      maxBodyBytes: 8,
    });
    expect(over).toMatchObject({ truncated: true, bodyBytes: 8, bodyText: "abcdefgh" });
  });

  it("parses Retry-After delay-seconds and HTTP-dates into bounded milliseconds", async () => {
    const credentials = resolver();
    const seconds = await bodyPort(
      bodyFetchFake(429, "", { "retry-after": "3" }).fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/spaces",
      timeoutMs: 60_000,
      maxBodyBytes: 100,
    });
    expect(seconds).toMatchObject({ status: 429, retryAfterMs: 3_000 });
    const invalid = await bodyPort(
      bodyFetchFake(429, "", { "retry-after": "not-a-delay" }).fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/spaces",
      timeoutMs: 60_000,
      maxBodyBytes: 100,
    });
    expect("retryAfterMs" in invalid).toBe(false);
    const past = await bodyPort(
      bodyFetchFake(429, "", { "retry-after": "Tue, 01 Jan 1980 00:00:00 GMT" }).fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/spaces",
      timeoutMs: 60_000,
      maxBodyBytes: 100,
    });
    // An HTTP-date in the past clamps to zero rather than going negative.
    expect(past).toMatchObject({ retryAfterMs: 0 });
  });

  it("re-checks the single-host allowlist before any fetch, exactly like the body-less channel", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = bodyFetchFake(200, "{}");
    await expect(
      bodyPort(
        fetchImpl,
        credentials,
      )({
        method: "GET",
        url: "https://evil.example/wiki/api/v2/spaces",
        timeoutMs: 100,
        maxBodyBytes: 100,
      }),
    ).rejects.toThrow(AtlassianCredentialCustodyError);
    expect(calls).toHaveLength(0);
    expect(credentials.resolvedRefs).toHaveLength(0);
  });

  it("classifies thrown transport failures without leaking the cause text", async () => {
    const credentials = resolver();
    const fetchImpl = ((): Promise<Response> =>
      Promise.reject(new TypeError(`fetch failed: token ${SYNTHETIC_TOKEN}`))) as typeof fetch;
    const result = await bodyPort(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/spaces",
      timeoutMs: 100,
      maxBodyBytes: 100,
    });
    expect(result).toEqual({ kind: "network-error" });
    expect(JSON.stringify(result)).not.toContain(SYNTHETIC_TOKEN);
  });

  it("honors an external abort signal as a timeout classification", async () => {
    const credentials = resolver();
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      return Promise.reject(
        Object.assign(new Error("aborted"), {
          name: init?.signal?.aborted === true ? "AbortError" : "TypeError",
        }),
      );
    }) as typeof fetch;
    const result = await bodyPort(
      fetchImpl,
      credentials,
    )({
      method: "GET",
      url: "https://acme.example/wiki/api/v2/spaces",
      timeoutMs: 60_000,
      maxBodyBytes: 100,
      signal: controller.signal,
    });
    expect(result).toEqual({ kind: "timeout" });
  });
});

// ─── Issue #2244: write channel (POST/PUT + bounded JSON request bodies) ────────

interface RecordedWriteFetch {
  readonly url: string;
  readonly method: string | undefined;
  readonly contentType: string | null;
  readonly body: string | undefined;
}

function writeFetchFake(
  status: number,
  body: string,
): { readonly fetchImpl: typeof fetch; readonly calls: RecordedWriteFetch[] } {
  const calls: RecordedWriteFetch[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: fetchUrlOf(input),
      method: init?.method,
      contentType: new Headers(init?.headers).get("content-type"),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return Promise.resolve(new Response(body, { status }));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("createGatewayAtlassianHttpBodyPort — write channel (Issue #2244)", () => {
  it("forwards a POST JSON body with the content-type header and reads the bounded response", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = writeFetchFake(201, '{"id":"10001","key":"PROJ-9"}');
    const result = await bodyPort(
      fetchImpl,
      credentials,
    )({
      method: "POST",
      url: "https://acme.example/rest/api/3/issue",
      timeoutMs: 30_000,
      maxBodyBytes: 1_000,
      bodyJson: '{"fields":{"summary":"S"}}',
    });
    expect(result).toMatchObject({ kind: "response", status: 201 });
    expect(calls[0]).toEqual({
      url: "https://acme.example/rest/api/3/issue",
      method: "POST",
      contentType: "application/json",
      body: '{"fields":{"summary":"S"}}',
    });
  });

  it.each(["PUT", "DELETE"] as const)(
    "issues %s without a body or content-type",
    async (method) => {
      const credentials = resolver();
      const { fetchImpl, calls } = writeFetchFake(204, "");
      await bodyPort(
        fetchImpl,
        credentials,
      )({
        method,
        url: "https://acme.example/rest/api/3/issue/PROJ-9",
        timeoutMs: 30_000,
        maxBodyBytes: 1_000,
      });
      expect(calls[0]).toMatchObject({ method, contentType: null, body: undefined });
    },
  );

  it.each(["GET", "DELETE"] as const)(
    "fails closed on a %s carrying a request body",
    async (method) => {
      const credentials = resolver();
      const { fetchImpl, calls } = writeFetchFake(200, "{}");
      await expect(
        bodyPort(
          fetchImpl,
          credentials,
        )({
          method,
          url: "https://acme.example/rest/api/3/issue",
          timeoutMs: 30_000,
          maxBodyBytes: 1_000,
          bodyJson: "{}",
        }),
      ).rejects.toBeInstanceOf(AtlassianCredentialCustodyError);
      expect(calls).toHaveLength(0);
    },
  );

  it("fails closed on an oversized request body before any outbound call", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = writeFetchFake(200, "{}");
    await expect(
      bodyPort(
        fetchImpl,
        credentials,
      )({
        method: "POST",
        url: "https://acme.example/rest/api/3/issue",
        timeoutMs: 30_000,
        maxBodyBytes: 1_000,
        bodyJson: "x".repeat(1_000_001),
      }),
    ).rejects.toBeInstanceOf(AtlassianCredentialCustodyError);
    expect(calls).toHaveLength(0);
  });

  it("keeps the single-host allowlist on writes: an off-host POST never leaves the process", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = writeFetchFake(200, "{}");
    await expect(
      bodyPort(
        fetchImpl,
        credentials,
      )({
        method: "POST",
        url: "https://evil.example/rest/api/3/issue",
        timeoutMs: 30_000,
        maxBodyBytes: 1_000,
        bodyJson: "{}",
      }),
    ).rejects.toBeInstanceOf(AtlassianCredentialCustodyError);
    expect(calls).toHaveLength(0);
  });
});

describe("createGatewayAtlassianHttpBodyPort — governed upload (#4176)", () => {
  const upload = {
    contentType: "multipart/form-data; boundary=keiko-0123456789abcdef",
    bytes: new TextEncoder().encode(
      "--keiko-0123456789abcdef\r\nbody\r\n--keiko-0123456789abcdef--",
    ),
  };
  const request: AtlassianHttpBodyRequest = {
    method: "POST",
    url: "https://acme.example/rest/api/2/issue/PROJ-9/attachments",
    timeoutMs: 30_000,
    maxBodyBytes: 1_000,
    upload,
  };
  function recordingFetch(): {
    readonly fetchImpl: typeof fetch;
    readonly seen: { headers: Headers; body: unknown; method: string | undefined }[];
  } {
    const seen: { headers: Headers; body: unknown; method: string | undefined }[] = [];
    const fetchImpl = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      seen.push({ headers: new Headers(init?.headers), body: init?.body, method: init?.method });
      return Promise.resolve(new Response("[]", { status: 200 }));
    }) as typeof fetch;
    return { fetchImpl, seen };
  }
  it("sends the exact bytes as multipart with Jira's XSRF opt-out and no JSON content type", async () => {
    const { fetchImpl, seen } = recordingFetch();
    const result = await bodyPort(fetchImpl, resolver())(request);
    expect(result).toMatchObject({ kind: "response", status: 200 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.headers.get("content-type")).toBe(upload.contentType);
    expect(seen[0]?.headers.get("x-atlassian-token")).toBe("no-check");
    expect(Buffer.from(seen[0]?.body as Uint8Array).equals(Buffer.from(upload.bytes))).toBe(true);
  });
  it.each(["POST", "PUT", "DELETE"] as const)(
    "adds Jira's XSRF opt-out to a bodiless %s write and never to a read",
    async (method) => {
      const { fetchImpl, seen } = recordingFetch();
      const { upload: _upload, ...bodiless } = request;
      await bodyPort(fetchImpl, resolver())({ ...bodiless, method });
      await bodyPort(fetchImpl, resolver())({ ...bodiless, method: "GET" });
      expect(seen[0]?.headers.get("x-atlassian-token")).toBe("no-check");
      expect(seen[0]?.headers.get("content-type")).toBeNull();
      expect(seen[1]?.headers.get("x-atlassian-token")).toBeNull();
    },
  );
  it("asks for text/plain on bulk archive only, which Jira refuses as application/json", async () => {
    const { fetchImpl, seen } = recordingFetch();
    const { upload: _upload, ...bodiless } = request;
    const archive = "https://acme.example/rest/api/2/issue/archive?notifyUsers=true";
    await bodyPort(fetchImpl, resolver())({ ...bodiless, url: archive, bodyJson: '["PROJ-1"]' });
    await bodyPort(fetchImpl, resolver())({ ...bodiless, bodyJson: '["PROJ-1"]' });
    expect(seen[0]?.headers.get("accept")).toBe("text/plain");
    expect(seen[0]?.headers.get("content-type")).toBe("application/json");
    expect(seen[1]?.headers.get("accept")).toBe("application/json");
  });
  it("never adds the opt-out header to an ordinary JSON write", async () => {
    const { fetchImpl, seen } = recordingFetch();
    await bodyPort(fetchImpl, resolver())({ ...request, upload: undefined, bodyJson: "{}" });
    expect(seen[0]?.headers.get("x-atlassian-token")).toBeNull();
    expect(seen[0]?.headers.get("content-type")).toBe("application/json");
  });
  it.each([
    ["a PUT", { method: "PUT" as const }],
    ["a GET", { method: "GET" as const }],
    ["a DELETE", { method: "DELETE" as const }],
    ["a JSON body beside it", { bodyJson: "{}" }],
    ["a content type that is not multipart", { upload: { ...upload, contentType: "text/html" } }],
    [
      "a boundary with header-breaking characters",
      { upload: { ...upload, contentType: "multipart/form-data; boundary=a\r\nX: y" } },
    ],
  ])("fails closed on an upload with %s before any outbound call", async (_label, override) => {
    const { fetchImpl, seen } = recordingFetch();
    await expect(
      bodyPort(fetchImpl, resolver())({ ...request, ...override }),
    ).rejects.toBeInstanceOf(AtlassianCredentialCustodyError);
    expect(seen).toHaveLength(0);
  });
  it("fails closed on an upload past the transport ceiling", async () => {
    const { fetchImpl, seen } = recordingFetch();
    await expect(
      bodyPort(
        fetchImpl,
        resolver(),
      )({
        ...request,
        upload: { ...upload, bytes: new Uint8Array(24 * 1024 * 1024 + 1) },
      }),
    ).rejects.toBeInstanceOf(AtlassianCredentialCustodyError);
    expect(seen).toHaveLength(0);
  });
});

// ─── Connector egress posture (KEIKO-0316, #3156) ────────────────────────────
// The connector lane must never inherit the model gateway's private-network opt-ins. Those
// flags exist for an operator's own approved, customer-hosted MODEL provider; an Atlassian
// connector base URL is client-supplied through the connector-management routes, so inheriting
// them would turn the `/verify` probe into an internal-reconnaissance oracle. Both port
// factories therefore derive their own egress config: proxy/CA transport settings are honoured,
// `denyLoopback` and `pinProxiedConnectTarget` are now pinned on (#3156 — see httpPort.ts's
// connectorEgressConfig comment for why both, together, close the proxied-DNS-rebinding gap
// without reintroducing the blanket proxy refusal an earlier, denyLoopback-alone attempt caused),
// and `allowPrivateNetwork`/`allowLinkLocalAndMetadata` are never carried over — mirroring
// researchEgressConfig() in coding-runtime/researchEgressPort.ts.

const PERMISSIVE_GATEWAY_EGRESS: OutboundHttpEgressConfig = {
  allowPrivateNetwork: true,
  allowLinkLocalAndMetadata: true,
};

// Loopback is blocked two ways now: the plain hostname-string classification in httpPort.ts
// (classifyOutboundHost, applied unconditionally to the LITERAL base URL, proxied or not) catches
// every base URL in this list directly; `denyLoopback` on the egress config (see above) is the
// second, DNS-resolution-based layer that additionally catches a hostname that only resolves to
// loopback (a rebinding attack) rather than naming it literally — exercised by the dedicated
// "proxied DNS-rebinding refusal" tests further down, not by this literal-hostname list.
const INTERNAL_BASE_URLS = [
  "https://10.0.0.5",
  "https://172.16.4.9",
  "https://192.168.1.20",
  "https://169.254.169.254",
  "https://127.0.0.1",
  "https://localhost",
] as const;

describe("Atlassian connector egress posture", () => {
  it("admits only the saved private origin, port and context path", async () => {
    const { fetchImpl, calls } = fetchFake(200);
    const baseUrl = "https://10.0.0.5:8443/jira";
    const connection = createGatewayAtlassianHttpPort({
      baseUrl,
      authRef: AUTH_REF,
      credentials: resolver(),
      fetchImpl,
      targetAdmission: () => Promise.resolve({ baseUrl, addressClass: "private" }),
    });
    expect(
      await connection({ method: "GET", url: `${baseUrl}/rest/api/2/myself`, timeoutMs: 100 }),
    ).toEqual({ kind: "response", status: 200 });
    for (const otherBaseUrl of [
      "https://10.0.0.5:8444/jira",
      "https://10.0.0.6:8443/jira",
      "https://10.0.0.5:8443/other",
    ]) {
      await expect(
        connection({ method: "GET", url: `${otherBaseUrl}/rest/api/2/myself`, timeoutMs: 100 }),
      ).rejects.toThrow(AtlassianCredentialCustodyError);
    }
    expect(calls).toHaveLength(1);
  });

  it("rechecks revocation on every request and refuses active BFF loopback ports", async () => {
    const { fetchImpl, calls } = fetchFake(200);
    let enabled = true;
    const baseUrl = "https://127.0.0.1:18443/jira";
    const targetAdmission = (): Promise<
      { baseUrl: string; addressClass: "loopback" } | undefined
    > => Promise.resolve(enabled ? { baseUrl, addressClass: "loopback" } : undefined);
    const connection = createGatewayAtlassianHttpPort({
      baseUrl,
      authRef: AUTH_REF,
      credentials: resolver(),
      targetAdmission,
      fetchImpl,
    });
    const request = { method: "GET" as const, url: `${baseUrl}/rest/api/2/myself`, timeoutMs: 100 };
    expect((await connection(request)).kind).toBe("response");
    enabled = false;
    expect((await connection(request)).kind).toBe("network-error");
    enabled = true;
    const blocked = createGatewayAtlassianHttpPort({
      baseUrl,
      authRef: AUTH_REF,
      credentials: resolver(),
      targetAdmission,
      deniedLoopbackPorts: () => [18443],
      fetchImpl,
    });
    expect((await blocked(request)).kind).toBe("network-error");
    expect(calls).toHaveLength(1);
  });

  it.each(INTERNAL_BASE_URLS)(
    "blocks %s even when the shared gateway egress opts into private networks",
    async (baseUrl) => {
      const { fetchImpl, calls } = fetchFake(200);
      const result = await createGatewayAtlassianHttpPort({
        baseUrl,
        authRef: AUTH_REF,
        credentials: resolver(),
        egress: () => PERMISSIVE_GATEWAY_EGRESS,
        fetchImpl,
      })({ method: "GET", url: `${baseUrl}/rest/api/3/myself`, timeoutMs: 30_000 });
      expect(result).toEqual({ kind: "network-error" });
      expect(calls).toHaveLength(0);
    },
  );

  it.each(INTERNAL_BASE_URLS)(
    "blocks %s on the bounded-body channel under the same permissive gateway egress",
    async (baseUrl) => {
      const { fetchImpl, calls } = writeFetchFake(200, "{}");
      const result = await createGatewayAtlassianHttpBodyPort({
        baseUrl,
        authRef: AUTH_REF,
        credentials: resolver(),
        egress: () => PERMISSIVE_GATEWAY_EGRESS,
        fetchImpl,
      })({
        method: "POST",
        url: `${baseUrl}/rest/api/3/issue`,
        timeoutMs: 30_000,
        maxBodyBytes: 1_000,
        bodyJson: "{}",
      });
      expect(result).toEqual({ kind: "network-error" });
      expect(calls).toHaveLength(0);
    },
  );

  it("still reaches the connector's own public host and keeps the operator's proxy/CA settings", async () => {
    const { fetchImpl, calls } = fetchFake(200);
    const result = await createGatewayAtlassianHttpPort({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials: resolver(),
      egress: () => ({ ...PERMISSIVE_GATEWAY_EGRESS, noProxy: ["acme.example"] }),
      fetchImpl,
    })({ method: "GET", url: "https://acme.example/rest/api/3/myself", timeoutMs: 30_000 });
    expect(result).toEqual({ kind: "response", status: 200 });
    expect(calls).toHaveLength(1);
  });

  it("blocks a loopback base URL under plain default config, on both channels, without touching the network", async () => {
    const { fetchImpl, calls } = fetchFake(200);
    const result = await createGatewayAtlassianHttpPort({
      baseUrl: "https://127.0.0.1",
      authRef: AUTH_REF,
      credentials: resolver(),
      fetchImpl,
    })({ method: "GET", url: "https://127.0.0.1/rest/api/3/myself", timeoutMs: 30_000 });
    expect(result).toEqual({ kind: "network-error" });
    expect(calls).toHaveLength(0);

    const { fetchImpl: bodyFetchImpl, calls: bodyCalls } = writeFetchFake(200, "{}");
    const bodyResult = await createGatewayAtlassianHttpBodyPort({
      baseUrl: "https://127.0.0.1",
      authRef: AUTH_REF,
      credentials: resolver(),
      fetchImpl: bodyFetchImpl,
    })({
      method: "POST",
      url: "https://127.0.0.1/rest/api/3/issue",
      timeoutMs: 30_000,
      maxBodyBytes: 1_000,
      bodyJson: "{}",
    });
    expect(bodyResult).toEqual({ kind: "network-error" });
    expect(bodyCalls).toHaveLength(0);
  });

  it("never resolves the credential for a loopback target (rejected before materialisation)", async () => {
    const { fetchImpl, calls } = fetchFake(200);
    const credentials = resolver();
    await createGatewayAtlassianHttpPort({
      baseUrl: "https://localhost",
      authRef: AUTH_REF,
      credentials,
      fetchImpl,
    })({ method: "GET", url: "https://localhost/rest/api/3/myself", timeoutMs: 30_000 });
    expect(credentials.resolvedRefs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

// ─── Proxied DNS-rebinding refusal (#3156) ───────────────────────────────────
// Two independent reviewers flagged the same question from opposite sides: does the proxied path
// actually vet a connector hostname's RESOLVED address, or does it just pin an unvetted one? These
// tests use the REAL gatewayFetch transport (no fetchImpl fake) with "node:dns/promises" mocked, so
// the production dnsLookup call inside enforceOutboundTargetPolicy is fully controlled — matching
// the AUDIT-SEC-001 pattern in keiko-model-gateway/src/http.test.ts. A fetchImpl fake cannot
// exercise this: it makes gatewayFetch treat the request as unproxied (`usesRealTransport` false),
// so neither DNS-pinning path is ever reached and a fake-based test would prove nothing here.

async function listenLocal(server: ReturnType<typeof createHttpServer>): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

function closeServer(server: ReturnType<typeof createHttpServer>): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => {
      resolve();
    });
  });
}

describe("Atlassian connector egress posture — proxied DNS-rebinding refusal (#3156)", () => {
  it("refuses a connector host that DNS-resolves to loopback through a proxy, before the proxy is ever contacted", async () => {
    // "mycompany.atlassian.example" is not literally loopback-shaped (classifyOutboundHost would
    // not flag it), so this only reaches the DNS-resolution-based check — exactly the rebinding
    // scenario the reviewers described: an operator configured a legitimate-looking host, and it
    // now resolves somewhere it should not.
    let proxyContacts = 0;
    const proxy = createHttpServer();
    proxy.on("connect", (_req, clientSocket) => {
      proxyContacts += 1;
      clientSocket.destroy();
    });
    const proxyPort = await listenLocal(proxy);
    try {
      vi.resetModules();
      vi.doMock("node:dns/promises", () => ({
        lookup: vi.fn(() => Promise.resolve([{ address: "127.0.0.1", family: 4 }])),
      }));
      const { createGatewayAtlassianHttpPort: freshPort } = await import("./httpComposition.js");
      const result = await freshPort({
        baseUrl: "https://mycompany.atlassian.example",
        authRef: AUTH_REF,
        credentials: resolver(),
        egress: () => ({
          httpsProxy: `http://127.0.0.1:${String(proxyPort)}`,
          acknowledgeProxiedHostnamePolicy: true,
        }),
      })({
        method: "GET",
        url: "https://mycompany.atlassian.example/rest/api/3/myself",
        // Short: a proxy that swallows the CONNECT with no clean error can otherwise stall this
        // request past vitest's own test timeout before the port's internal abort fires.
        timeoutMs: 5_000,
      });
      expect(result).toEqual({ kind: "network-error" });
      // The load-bearing assertion: without denyLoopback + pinProxiedConnectTarget on the
      // connector's egress config, gatewayFetch never resolves DNS for a proxied request at all,
      // so the request reaches the proxy's CONNECT handler (which this test's fake then destroys,
      // ALSO surfacing as "network-error" — the same outward result for a different reason). Only
      // this count distinguishes "refused before any proxy contact" from "reached the proxy
      // unvetted and failed for an unrelated reason."
      expect(proxyContacts).toBe(0);
    } finally {
      vi.doUnmock("node:dns/promises");
      vi.resetModules();
      await closeServer(proxy);
    }
  });

  it.each([false, true])(
    "refuses mixed private/public DNS before dispatch (proxy=%s)",
    async (proxied) => {
      const proxy = createHttpServer();
      let contacts = 0;
      proxy.on("connect", (_request, socket) => {
        contacts += 1;
        socket.destroy();
      });
      const port = await listenLocal(proxy);
      const baseUrl = "https://jira.operator.test/context";
      try {
        vi.resetModules();
        const lookup = vi.fn(() =>
          Promise.resolve([
            { address: "10.0.0.5", family: 4 },
            { address: "203.0.113.10", family: 4 },
          ]),
        );
        vi.doMock("node:dns/promises", () => ({ lookup }));
        const { createGatewayAtlassianHttpPort: freshPort } = await import("./httpComposition.js");
        const result = await freshPort({
          baseUrl,
          authRef: AUTH_REF,
          credentials: resolver(),
          targetAdmission: () => Promise.resolve({ baseUrl, addressClass: "private" }),
          egress: () => (proxied ? { httpsProxy: `http://127.0.0.1:${String(port)}` } : undefined),
        })({ method: "GET", url: `${baseUrl}/rest/api/2/myself`, timeoutMs: 1000 });
        expect(result).toEqual({ kind: "network-error" });
        expect(lookup).toHaveBeenCalled();
        expect(contacts).toBe(0);
      } finally {
        vi.doUnmock("node:dns/promises");
        vi.resetModules();
        await closeServer(proxy);
      }
    },
  );

  it("does not blanket-refuse ordinary proxied traffic — DNS is actually attempted, not short-circuited", async () => {
    // Proves the fix does not reintroduce the exact regression connectorEgressConfig's own comment
    // warns about: denyLoopback alone, WITHOUT pinProxiedConnectTarget, makes
    // refuseUnpinnableResearchEgress throw synchronously for every proxied request, before DNS is
    // ever attempted — that is what broke every proxied Atlassian deployment the first time
    // denyLoopback was tried here. The mocked address is deliberately public (203.0.113.10, RFC
    // 5737 TEST-NET-3) so a failure downstream of the DNS lookup (this fake proxy returns
    // an explicit CONNECT failure) cannot be mistaken for the
    // blanket-refusal this test exists to rule out. The discriminating signal is that `lookup` was
    // called at all: refuseUnpinnableResearchEgress's throw happens strictly before any DNS work,
    // so reaching the mock proves the request was NOT short-circuited there.
    const proxy = createHttpServer();
    proxy.on("connect", (_req, clientSocket) => {
      clientSocket.end(
        ["HTTP/1.1 502 Bad Gateway", "Content-Length: 0", "Connection: close", "", ""].join("\r\n"),
      );
    });
    const proxyPort = await listenLocal(proxy);
    try {
      vi.resetModules();
      const lookup = vi.fn(() => Promise.resolve([{ address: "203.0.113.10", family: 4 }]));
      vi.doMock("node:dns/promises", () => ({ lookup }));
      const { createGatewayAtlassianHttpPort: freshPort } = await import("./httpComposition.js");
      const result = await freshPort({
        baseUrl: "https://mycompany.atlassian.example",
        authRef: AUTH_REF,
        credentials: resolver(),
        egress: () => ({
          httpsProxy: `http://127.0.0.1:${String(proxyPort)}`,
          acknowledgeProxiedHostnamePolicy: true,
        }),
      })({
        method: "GET",
        url: "https://mycompany.atlassian.example/rest/api/3/myself",
        // Short: a proxy that swallows the CONNECT with no clean error can otherwise stall this
        // request past vitest's own test timeout before the port's internal abort fires.
        timeoutMs: 5_000,
      });
      expect(result).toEqual({ kind: "network-error" });
      expect(lookup).toHaveBeenCalledWith(
        "mycompany.atlassian.example",
        expect.objectContaining({ all: true }),
      );
    } finally {
      vi.doUnmock("node:dns/promises");
      vi.resetModules();
      await closeServer(proxy);
    }
  });
});

describe("Atlassian write-channel body ceiling — fails closed on a non-finite cap (Issue #3246)", () => {
  // dev run 32563378802: the oversized-body test above resolved 200 in coverage shard 1/3 and
  // passed on rerun. The only way `assertValidRequestBody` could let a 1 000 001-byte body
  // through is the imported `ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES` not being a finite number in
  // that worker — `bytes > cap` is false for EVERY comparison against NaN, so the old guard
  // silently passed. These two tests pin both halves of the fix independently: the inverted
  // comparison (a pure, body-free predicate — byte counts only) and the module-load assertion
  // that turns a non-finite imported ceiling into a load-time throw instead of a silent bypass.
  it("rejects when the ceiling is NaN, where the old `bytes > cap` comparison would have silently passed", () => {
    expect(exceedsBodyByteCeiling(0, Number.NaN)).toBe(true);
    expect(exceedsBodyByteCeiling(1_000_000, Number.NaN)).toBe(true);
  });

  it("stays a strict >-cap rejection for finite ceilings: at the cap passes, one byte over rejects", () => {
    expect(exceedsBodyByteCeiling(1_000_000, 1_000_000)).toBe(false);
    expect(exceedsBodyByteCeiling(1_000_001, 1_000_000)).toBe(true);
  });

  it("throws a TypeError naming the ceiling at module load when the imported constant is non-finite", async () => {
    vi.resetModules();
    const actualConnectors = await vi.importActual<typeof import("@oscharko-dev/keiko-connectors")>(
      "@oscharko-dev/keiko-connectors",
    );
    vi.doMock("@oscharko-dev/keiko-connectors", () => ({
      ...actualConnectors,
      ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES: Number.NaN,
    }));
    try {
      let loadError: unknown;
      try {
        await import("./httpComposition.js");
      } catch (error) {
        loadError = error;
      }
      expect(loadError).toBeInstanceOf(TypeError);
      expect((loadError as Error).message).toContain("ATLASSIAN_HTTP_REQUEST_BODY_MAX_BYTES");
    } finally {
      vi.doUnmock("@oscharko-dev/keiko-connectors");
      vi.resetModules();
    }
  });
});

describe("final Atlassian request lifecycle", () => {
  it("refuses final admission before resolving credentials or sending HTTP", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = fetchFake(204);
    const beforeDispatch = vi.fn(() => false);
    const http = createGatewayAtlassianHttpBodyPort({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials,
      fetchImpl,
      beforeDispatch,
    });
    await expect(
      http({
        method: "PUT",
        url: "https://acme.example/rest/api/2/issue/SYN-1",
        bodyJson: "{}",
        timeoutMs: 1000,
        maxBodyBytes: 100,
      }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(credentials.resolvedRefs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("records response acknowledgement before a body stream can fail", async () => {
    const observed: number[] = [];
    const onResponse = vi.fn(
      (_request: AtlassianHttpRequest | AtlassianHttpBodyRequest, status: number): boolean => {
        observed.push(status);
        return true;
      },
    );
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          new ReadableStream(
            {
              pull(controller): void {
                expect(observed).toEqual([201]);
                controller.error(new Error("synthetic-private-body-error"));
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 201 },
        ),
      ),
    );
    const http = createGatewayAtlassianHttpBodyPort({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials: resolver(),
      fetchImpl,
      onResponse,
    });
    expect(
      await http({
        method: "POST",
        url: "https://acme.example/rest/api/2/issue",
        bodyJson: "{}",
        timeoutMs: 1000,
        maxBodyBytes: 100,
      }),
    ).toEqual({ kind: "network-error" });
    expect(onResponse).toHaveBeenCalledOnce();
    expect(observed).toEqual([201]);
  });

  it("does not materialize credentials for a request cancelled before transport admission", async () => {
    const credentials = resolver();
    const controller = new AbortController();
    controller.abort();
    const { fetchImpl, calls } = fetchFake(204);
    const http = createGatewayAtlassianHttpBodyPort({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials,
      fetchImpl,
    });
    expect(
      await http({
        method: "GET",
        url: "https://acme.example/rest/api/2/issue/SYN-1",
        signal: controller.signal,
        timeoutMs: 1000,
        maxBodyBytes: 100,
      }),
    ).toEqual({ kind: "timeout" });
    expect(credentials.resolvedRefs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });
});

describe.each([
  ["status", createGatewayAtlassianHttpPort],
  ["body", createGatewayAtlassianHttpBodyPort],
] as const)("%s port lifecycle failure preservation", (_name, factory) => {
  const request = {
    method: "GET" as const,
    url: "https://acme.example/rest/api/2/myself",
    timeoutMs: 1000,
    maxBodyBytes: 100,
  };

  it("preserves a custody failure without classifying it as a retriable network error", async () => {
    const failure = new AtlassianCredentialCustodyError("invalid-input", [
      "synthetic custody refusal",
    ]);
    const credentials = {
      resolveForExecution: (): AtlassianResolvedCredential => {
        throw failure;
      },
    };
    const { fetchImpl, calls } = fetchFake(200);
    const http = factory({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials,
      fetchImpl,
    });
    await expect(http(request)).rejects.toBe(failure);
    expect(calls).toHaveLength(0);
  });

  it("rejects an asynchronous admission rather than treating its Promise as consent", async () => {
    const credentials = resolver();
    const { fetchImpl, calls } = fetchFake(200);
    const beforeDispatch = (() => Promise.resolve(true)) as unknown as () => boolean;
    const http = factory({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials,
      fetchImpl,
      beforeDispatch,
    });
    await expect(http(request)).rejects.toMatchObject({ code: "invalid-input" });
    expect(credentials.resolvedRefs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("preserves the exact server admission error and never accesses the credential", async () => {
    const failure = new Error("synthetic authority revoked");
    const credentials = resolver();
    const { fetchImpl, calls } = fetchFake(200);
    const beforeDispatch = (): boolean => {
      throw failure;
    };
    const http = factory({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials,
      fetchImpl,
      beforeDispatch,
    });
    await expect(http(request)).rejects.toBe(failure);
    expect(credentials.resolvedRefs).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("cancels the unread body and propagates a response observation failure", async () => {
    const failure = new Error("synthetic observation failure");
    const cancel = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(new ReadableStream({ cancel }), { status: 200 })),
    );
    const onResponse = (): boolean => {
      throw failure;
    };
    const http = factory({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials: resolver(),
      fetchImpl,
      onResponse,
    });
    await expect(http(request)).rejects.toBe(failure);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("rejects asynchronous response observation and releases its unread body", async () => {
    const cancel = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(new ReadableStream({ cancel }), { status: 200 })),
    );
    const onResponse = (() => Promise.resolve(true)) as unknown as () => boolean;
    const http = factory({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials: resolver(),
      fetchImpl,
      onResponse,
    });
    await expect(http(request)).rejects.toMatchObject({ code: "invalid-input" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

it("retains the admitted request snapshot while DNS is pending and resolves no credential on revocation", async () => {
  let releaseLookup: (() => void) | undefined;
  let markLookupReady: (() => void) | undefined;
  const lookupReady = new Promise<void>((resolve) => {
    markLookupReady = resolve;
  });
  const held = new Promise<void>((resolve) => {
    releaseLookup = resolve;
  });
  const lookup = vi.fn(() => {
    markLookupReady?.();
    return held.then(() => [{ address: "203.0.113.10", family: 4 }]);
  });
  const credentials = resolver();
  const original = {
    method: "PUT" as const,
    url: "https://acme.example/rest/api/2/issue/SYN-1",
    bodyJson: "{}",
    timeoutMs: 1000,
    maxBodyBytes: 100,
  };
  const initial = { ...original };
  let enabled = true;
  const beforeDispatch = vi.fn(
    (snapshot: AtlassianHttpRequest | AtlassianHttpBodyRequest): boolean => {
      expect(snapshot).toEqual(initial);
      expect(Object.isFrozen(snapshot)).toBe(true);
      return enabled;
    },
  );
  try {
    vi.resetModules();
    vi.doMock("node:dns/promises", () => ({ lookup }));
    const { createGatewayAtlassianHttpBodyPort: freshPort } = await import("./httpComposition.js");
    const pending = freshPort({
      baseUrl: "https://acme.example",
      authRef: AUTH_REF,
      credentials,
      beforeDispatch,
    })(original);
    await lookupReady;
    expect(credentials.resolvedRefs).toHaveLength(0);
    original.bodyJson = '{"changed":true}';
    original.url = "https://acme.example/rest/api/2/issue/SYN-2";
    enabled = false;
    releaseLookup?.();
    await expect(pending).rejects.toMatchObject({ code: "invalid-input" });
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(credentials.resolvedRefs).toHaveLength(0);
  } finally {
    releaseLookup?.();
    vi.doUnmock("node:dns/promises");
    vi.resetModules();
  }
});
