import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GatewayConfig,
  GatewayRequest,
  NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import {
  DEFAULT_MODEL_SPEED_THRESHOLDS,
  isActivityLogReadinessSnapshot,
  isServerInstanceId,
  parseParallelSessionLimit,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { SERVER_INSTANCE_ID } from "./server-instance.js";
import {
  currentActivityLogReadiness,
  createServerLogger,
  setServerLogger,
} from "@oscharko-dev/keiko-activity-log";
import {
  buildRedactor,
  createInMemoryUiStore,
  createRunRegistry,
  type UiHandlerDeps,
} from "./index.js";
import {
  computeQueryParamFields,
  createUiServer,
  logRequestOnClose,
  MAX_QUERY_PARAM_NAMES,
  UI_HOST,
  type RequestLogContext,
  type UiServerDeps,
} from "./server.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { matchRoute } from "./routes.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { buildCspHeader } from "./csp.js";
import { resetWorkspaceStateForTests } from "./workspace-state-handlers.js";
import type { EditorHotExitStore } from "./editor/hotExitStore.js";
import { type ServerLogEvent } from "./observability/index.js";

let server: Server;
let staticRoot: string;
let port: number;

let browser: ReturnType<typeof createPairedBrowserFixture>;

function createFixtureServer(options: UiServerDeps): Server {
  const handlerDeps: UiHandlerDeps = options.handlerDeps ?? {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
  };
  return createUiServer({
    ...options,
    handlerDeps: { ...handlerDeps, codingAppSessionChannel: browser.channel },
  });
}

function browserCookieHeaders(method: string, url: URL, init?: HeadersInit): Headers {
  const headers = new Headers(init);
  const match = matchRoute(method, url.pathname);
  if (
    match !== undefined &&
    match !== "method-not-allowed" &&
    match.definition.authority === "human"
  )
    headers.set("Cookie", browser.cookie);
  return headers;
}

function fetchFromBrowser(input: string, init?: RequestInit): Promise<Response> {
  const headers = browserCookieHeaders(init?.method ?? "GET", new URL(input), init?.headers);
  return fetch(input, { ...init, headers });
}

async function listen(): Promise<number> {
  await new Promise<void>((res) => server.listen(0, UI_HOST, res));
  return (server.address() as AddressInfo).port;
}

interface RawResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

async function fetchRaw(path: string): Promise<RawResponse> {
  const response = await fetchFromBrowser(`${baseUrl()}${path}`);
  return { status: response.status, headers: response.headers, text: await response.text() };
}

async function fetchRawWithInit(path: string, init: RequestInit): Promise<RawResponse> {
  const headers = new Headers(init.headers);
  if (path === "/api/workspace/state" && init.method === "PUT") {
    const ownership = JSON.parse((await fetchRaw(path)).text) as {
      workspace: { storageId: string };
    };
    headers.set("X-Keiko-Workspace-Storage", ownership.workspace.storageId);
  }
  const response = await fetchFromBrowser(`${baseUrl()}${path}`, { ...init, headers });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

// Low-level request that can forge the `Host` header (undici/fetch forbids overriding it), needed
// to exercise the DNS-rebinding defense.
async function rawRequestWithHost(
  path: string,
  hostHeader: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolveResult, reject) => {
    const req = request(
      { host: UI_HOST, port, path, method: "GET", headers: { Host: hostHeader } },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8");
        });
        res.on("end", () => {
          resolveResult({ status: res.statusCode ?? 0, text: body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function rawRequest(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[]>; body: Buffer }> {
  return new Promise((resolveResult, reject) => {
    const requestHeaders = browserCookieHeaders("GET", new URL(path, baseUrl()), headers);
    const req = request(
      { host: UI_HOST, port, path, method: "GET", headers: Object.fromEntries(requestHeaders) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolveResult({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[]>,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function closeServer(): Promise<void> {
  await new Promise<void>((res) => {
    server.close(() => {
      res();
    });
  });
}

beforeEach(async () => {
  resetWorkspaceStateForTests();
  browser = createPairedBrowserFixture();
  staticRoot = await mkdtemp(join(tmpdir(), "keiko-ui-static-"));
  await writeFile(join(staticRoot, "index.html"), "<html><body>home</body></html>", "utf8");
  await writeFile(join(staticRoot, "launch.html"), "<html><body>launch</body></html>", "utf8");
  await mkdir(join(staticRoot, "_next"), { recursive: true });
  await writeFile(join(staticRoot, "_next", "app.js"), "console.log(1)", "utf8");
  // Bind on an ephemeral port first, then rebuild the server with that port so the Host/Origin
  // allow-check validates against the actual listening port.
  server = createFixtureServer({ staticRoot, csp: buildCspHeader([]), port: 0 });
  port = await listen();
  await closeServer();
  server = createFixtureServer({ staticRoot, csp: buildCspHeader([]), port });
  await new Promise<void>((res) => server.listen(port, UI_HOST, res));
});

afterEach(async () => {
  await closeServer();
  await rm(staticRoot, { recursive: true, force: true });
  resetWorkspaceStateForTests();
});

describe("GET /api/health", () => {
  it("returns ok with the version, the readiness snapshot and no-store cache control", async () => {
    const res = await fetchRaw("/api/health");
    expect(res.status).toBe(200);
    const body: unknown = JSON.parse(res.text);
    // The in-process server answers from the same readiness module the test reads. The instance
    // identity is regenerated at every process start, so it is checked against its owner and shape
    // instead of being restated here (#4370).
    const { instanceId, ...rest } = body as Record<string, unknown>;
    expect(rest).toEqual({
      status: "ok",
      version: SDK_VERSION,
      diagnostics: currentActivityLogReadiness(),
      // The fixture configures no limit, so health reports the product default.
      parallelSessionLimit: parseParallelSessionLimit(undefined),
      // ...and the default model speed thresholds (owner decision 2026-12-12).
      modelSpeed: DEFAULT_MODEL_SPEED_THRESHOLDS,
    });
    expect(isServerInstanceId(instanceId)).toBe(true);
    expect(instanceId).toBe(SERVER_INSTANCE_ID);
    expect(isActivityLogReadinessSnapshot(Reflect.get(body as object, "diagnostics"))).toBe(true);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("returns 503 for health, API, and static traffic until startup recovery opens readiness", async () => {
    await closeServer();
    let ready = false;
    server = createFixtureServer({
      staticRoot,
      csp: buildCspHeader([]),
      port,
      readiness: () => ready,
    });
    await new Promise<void>((resolve) => server.listen(port, UI_HOST, resolve));

    await expect(fetchRaw("/api/health")).resolves.toMatchObject({ status: 503 });
    await expect(fetchRaw("/api/config")).resolves.toMatchObject({ status: 503 });
    await expect(fetchRaw("/")).resolves.toMatchObject({ status: 503 });

    // Chat keeps the text of a send refused with this code, because no handler has seen it.
    for (const path of [
      "/api/desktop/chat",
      "/api/desktop/chat/stream",
      "/api/chats/messages/grounded",
    ]) {
      const refused = await fetchRawWithInit(path, { method: "POST", body: "{}" });
      expect(refused.status).toBe(503);
      expect(JSON.parse(refused.text)).toMatchObject({
        error: { code: "STARTUP_RECOVERY_PENDING" },
      });
    }

    ready = true;
    await expect(fetchRaw("/api/health")).resolves.toMatchObject({ status: 200 });
  });
});

describe("Coding runtime lifecycle transport guards", () => {
  const path = "/api/coding-workbench/runtime/runs";
  const body = JSON.stringify({
    requestId: "request-guard",
    taskIntent: "bounded intent",
    requestedMode: "supervised-coding",
  });

  it("requires CSRF before dispatching a runtime mutation", async () => {
    const response = await fetchRawWithInit(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(response.status).toBe(403);
  });

  it("requires JSON and rejects a hostile Origin before runtime dispatch", async () => {
    const wrongMedia = await fetchRawWithInit(path, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Keiko-CSRF": "1" },
      body,
    });
    expect(wrongMedia.status).toBe(415);

    const hostileOrigin = await fetchRawWithInit(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Keiko-CSRF": "1",
        Origin: "https://evil.example.test",
      },
      body,
    });
    expect(hostileOrigin.status).toBe(403);
  });
});

describe("GET/PUT /api/workspace/state", () => {
  it("stores a bounded workspace snapshot for another browser to read", async () => {
    const put = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": '"workspace-state-0"',
        "X-Keiko-CSRF": "1",
      },
      body: JSON.stringify({
        windows: [
          { id: "files-1", type: "files", x: 1, y: 2, w: 3, h: 4, z: 5, cfg: {}, max: false },
        ],
        connections: [{ id: "c-1", a: "files-1", b: "chat-1" }],
      }),
    });
    expect(put.status).toBe(200);
    expect(put.headers.get("etag")).toBe('"workspace-state-1"');
    expect(JSON.parse(put.text)).toMatchObject({ workspace: { revision: 1 } });

    const get = await fetchRaw("/api/workspace/state");
    expect(get.status).toBe(200);
    const etag = get.headers.get("etag");
    expect(etag).toBe('"workspace-state-1"');
    const body = JSON.parse(get.text) as {
      workspace: { revision: number; windows: unknown[]; connections: unknown[] };
    };
    expect(body.workspace.revision).toBe(1);
    expect(body.workspace.windows).toHaveLength(1);
    expect(body.workspace.connections).toEqual([{ id: "c-1", a: "files-1", b: "chat-1" }]);

    const notModified = await fetchRawWithInit("/api/workspace/state", {
      headers: { "If-None-Match": etag ?? "" },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.text).toBe("");
  });

  it("rejects malformed workspace state payloads", async () => {
    const res = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": '"workspace-state-0"',
        "X-Keiko-CSRF": "1",
      },
      body: JSON.stringify({ windows: {}, connections: [] }),
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text)).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  });

  it("requires If-Match and rejects stale workspace writes without mutating", async () => {
    const first = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": '"workspace-state-0"',
        "X-Keiko-CSRF": "1",
      },
      body: JSON.stringify({
        windows: [
          { id: "files-1", type: "files", x: 1, y: 2, w: 3, h: 4, z: 5, cfg: {}, max: false },
        ],
        connections: [],
      }),
    });
    expect(first.status).toBe(200);

    const missing = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
      body: JSON.stringify({ windows: [], connections: [] }),
    });
    expect(missing.status).toBe(428);
    expect(JSON.parse(missing.text)).toMatchObject({
      error: { code: "PRECONDITION_REQUIRED" },
    });

    const stale = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": '"workspace-state-0"',
        "X-Keiko-CSRF": "1",
      },
      body: JSON.stringify({ windows: [], connections: [] }),
    });
    expect(stale.status).toBe(412);
    expect(stale.headers.get("etag")).toBe('"workspace-state-1"');
    expect(JSON.parse(stale.text)).toMatchObject({ error: { code: "PRECONDITION_FAILED" } });

    const get = await fetchRaw("/api/workspace/state");
    const body = JSON.parse(get.text) as { workspace: { revision: number; windows: unknown[] } };
    expect(body.workspace.revision).toBe(1);
    expect(body.workspace.windows).toHaveLength(1);
  });

  it("keeps the same revision for identical workspace PUT payloads", async () => {
    const payload = {
      windows: [
        { id: "files-1", type: "files", x: 1, y: 2, w: 3, h: 4, z: 5, cfg: {}, max: false },
      ],
      connections: [],
    };
    const first = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": '"workspace-state-0"',
        "X-Keiko-CSRF": "1",
      },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(200);

    const second = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": '"workspace-state-1"',
        "X-Keiko-CSRF": "1",
      },
      body: JSON.stringify(payload),
    });
    expect(second.status).toBe(200);
    expect(JSON.parse(second.text)).toMatchObject({ workspace: { revision: 1 } });
    expect(second.headers.get("etag")).toBe('"workspace-state-1"');
  });

  it("gzips large JSON API responses when requested", async () => {
    const windows = Array.from({ length: 64 }, (_, index) => ({
      id: `files-${String(index)}`,
      type: "files",
      x: index,
      y: index,
      w: 320,
      h: 240,
      z: index,
      cfg: { label: "workspace-window".repeat(8) },
      max: false,
    }));
    const put = await fetchRawWithInit("/api/workspace/state", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-Match": '"workspace-state-0"',
        "X-Keiko-CSRF": "1",
      },
      body: JSON.stringify({ windows, connections: [] }),
    });
    expect(put.status).toBe(200);

    const res = await rawRequest("/api/workspace/state", { "Accept-Encoding": "gzip" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.headers.vary).toBe("Accept-Encoding");
    const body = JSON.parse(gunzipSync(res.body).toString("utf8")) as {
      workspace: { windows: unknown[] };
    };
    expect(body.workspace.windows).toHaveLength(64);
  });
});

describe("bodyless API responses", () => {
  it("completes a successful hot-exit delete as an empty 204 without a follow-on error", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const snapshotRef = `hot-exit:${"a".repeat(64)}`;
    let deleted = false;
    const editorHotExitStore: EditorHotExitStore = {
      snapshotRefFor: () => snapshotRef,
      write: () => ({ snapshotRef, contentSizeBytes: 0, serverReceivedAt: 1 }),
      read: () => null,
      delete: () => {
        deleted = true;
      },
    };
    const store = createInMemoryUiStore();
    const handlerDeps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      diagnostics: { record: (record) => records.push(record) },
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store,
      editorHotExitStore,
    };
    await closeServer();
    server = createFixtureServer({ staticRoot, csp: buildCspHeader([]), port, handlerDeps });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));

    try {
      const response = await fetchRawWithInit("/api/editor/hot-exit/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
        body: JSON.stringify({
          workspaceRoot: staticRoot,
          relativePath: "index.html",
          snapshotRef,
        }),
      });
      expect(response).toMatchObject({ status: 204, text: "" });
      expect(response.headers.get("content-length")).toBeNull();
      expect(deleted).toBe(true);
      expect(records).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe("security headers", () => {
  it("sets the CSP and hardening headers on every response", async () => {
    const res = await fetchRaw("/api/health");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(res.headers.get("permissions-policy")).toBe(
      "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
    );
  });

  it("refreshes the CSP header from the provider between requests", async () => {
    let csp = buildCspHeader(["'sha256-before'"]);
    await closeServer();
    server = createFixtureServer({
      staticRoot,
      csp: buildCspHeader([]),
      cspProvider: () => csp,
      cspCacheTtlMs: 0,
      port,
    });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));

    const before = await fetchRaw("/");
    expect(before.headers.get("content-security-policy")).toContain("'sha256-before'");

    csp = buildCspHeader(["'sha256-after'"]);
    const after = await fetchRaw("/");
    const header = after.headers.get("content-security-policy") ?? "";
    expect(header).toContain("'sha256-after'");
    expect(header).not.toContain("'sha256-before'");
  });
});

describe("Permissions-Policy microphone scoping (Issue #495)", () => {
  function voiceConfig(): UiHandlerDeps["config"] {
    return {
      providers: [
        {
          modelId: "keiko-stt",
          baseUrl: "https://keiko-stt.invalid",
          apiKey: "voice-secret-token-1234567890",
          timeoutMs: 1000,
          maxRetries: 2,
          retryBaseDelayMs: 10,
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 1000, halfOpenProbes: 1 },
      capabilities: [
        {
          id: "keiko-stt",
          kind: "voice",
          contextWindow: 0,
          maxOutputTokens: 0,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          supportsSpeechInput: true,
          voiceProviderLocality: "azure-foundry",
          workflowEligible: false,
          costClass: "low",
          latencyClass: "fast",
          throughputHint: "stt fixture",
          preferredUseCases: ["Dictation"],
          knownLimitations: [],
        },
      ],
    };
  }

  function depsWith(
    config: UiHandlerDeps["config"],
    env: Record<string, string> = {},
  ): UiHandlerDeps {
    return {
      config,
      configPresent: config !== undefined,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env,
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store: createInMemoryUiStore(),
    };
  }

  async function permissionsPolicyFor(handlerDeps: UiHandlerDeps): Promise<string> {
    await closeServer();
    server = createFixtureServer({ staticRoot, csp: buildCspHeader([]), port, handlerDeps });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));
    const response = await fetchRaw("/");
    return response.headers.get("permissions-policy") ?? "";
  }

  it("emits microphone=(self) when a speech-to-text voice provider is configured", async () => {
    expect(await permissionsPolicyFor(depsWith(voiceConfig()))).toContain("microphone=(self)");
  });

  it("keeps microphone=() when voice is disabled by policy, even with a provider", async () => {
    const policy = await permissionsPolicyFor(
      depsWith(voiceConfig(), { KEIKO_VOICE_DISABLED: "1" }),
    );
    expect(policy).toContain("microphone=()");
    expect(policy).not.toContain("microphone=(self)");
  });

  it("keeps microphone=() in a no-voice deployment", async () => {
    expect(await permissionsPolicyFor(depsWith(undefined))).toContain("microphone=()");
  });
});

describe("DNS-rebinding defense", () => {
  it("rejects a forged non-loopback Host", async () => {
    const res = await rawRequestWithHost("/api/health", "evil.example.com");
    expect(res.status).toBe(403);
    expect(JSON.parse(res.text)).toMatchObject({ error: { code: "FORBIDDEN_HOST" } });
  });

  it("accepts the genuine loopback Host", async () => {
    const res = await rawRequestWithHost("/api/health", `${UI_HOST}:${String(port)}`);
    expect(res.status).toBe(200);
  });
});

describe("static serving", () => {
  it("serves the index for the root path", async () => {
    const res = await fetchRaw("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("home");
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("serves a nested asset with the correct content type", async () => {
    const res = await fetchRaw("/_next/app.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/javascript");
  });

  it.each([
    ["an unknown client route (SPA)", "/some/client/route"],
    // #4103 F1: only the build namespace itself answers a miss with 404.
    ["a client route that only starts like a build path", "/_nextish/route"],
    ["a path that cannot be decoded", "/%E0%A4%A"],
  ])("falls back to index.html for %s", async (_case, path) => {
    const res = await fetchRaw(path);
    expect(res.status).toBe(200);
    expect(res.text).toContain("home");
  });

  it("serves exported static route HTML for deep links before SPA fallback", async () => {
    const res = await fetchRaw("/launch");
    expect(res.status).toBe(200);
    expect(res.text).toContain("launch");
    expect(res.text).not.toContain("home");
  });

  // #4103 F1: a tab still running an older build asks for a chunk the new build does not ship. The
  // HTML shell under 200 made the browser raise ChunkLoadError on HTML instead of seeing a miss.
  it.each([
    "/_next/static/chunks/0-retired-build.js",
    "/_next/static/css/retired.css",
    "/_next/x",
    // Encoded spellings decode to the same namespace the static lookup resolves.
    "/%5Fnext/static/chunks/0-retired-build.js",
    "/_next%2Fstatic%2Fchunks%2Fretired.js",
    "/static/..%2F_next/retired.js",
  ])("answers a missing build asset %s with 404 JSON, never the HTML shell", async (path) => {
    const res = await fetchRaw(path);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.text).not.toContain("home");
    expect(JSON.parse(res.text)).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("does not serve files outside the static root", async () => {
    const res = await fetchRaw("/../../../../etc/hosts");
    // Traversal is refused and the SPA index is served instead; the secret file never leaks.
    expect(res.text).not.toContain("localhost");
    expect(res.text).toContain("home");
  });
});

async function modelRefreshServer(refreshGatewayCatalog: () => void): Promise<void> {
  const handlerDeps: UiHandlerDeps = {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    refreshGatewayCatalog,
  };
  await closeServer();
  server = createFixtureServer({ staticRoot, csp: buildCspHeader([]), port, handlerDeps });
  await new Promise<void>((resolve) => server.listen(port, UI_HOST, resolve));
}

describe("model catalog refresh CSRF boundary", () => {
  it.each([undefined, "0"])(
    "rejects an image-shaped refresh with guard %s before provider work",
    async (guard) => {
      const refresh = vi.fn();
      await modelRefreshServer(refresh);
      const response = await rawRequest("/api/models?refresh=1", {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Dest": "image",
        ...(guard === undefined ? {} : { "X-Keiko-CSRF": guard }),
      });
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body.toString())).toMatchObject({
        error: { code: "FORBIDDEN_CSRF" },
      });
      expect(refresh).not.toHaveBeenCalled();
    },
  );

  it("admits a guarded refresh and keeps ordinary projection reads passive", async () => {
    const refresh = vi.fn();
    await modelRefreshServer(refresh);
    const passive = await rawRequest("/api/models");
    expect(passive.status).toBe(200);
    expect(refresh).not.toHaveBeenCalled();
    const active = await rawRequest("/api/models?refresh=1", { "X-Keiko-CSRF": "1" });
    expect(active.status).toBe(200);
    expect(JSON.parse(active.body.toString())).toEqual({ models: [] });
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe("unknown API routes", () => {
  it("returns 404 for an unknown API path", async () => {
    const res = await fetchRaw("/api/nope");
    expect(res.status).toBe(404);
    expect(JSON.parse(res.text)).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("returns 405 for a known path with the wrong method", async () => {
    const response = await fetchFromBrowser(`${baseUrl()}/api/health`, { method: "DELETE" });
    expect(response.status).toBe(405);
    expect(await response.json()).toMatchObject({ error: { code: "METHOD_NOT_ALLOWED" } });
  });

  it("returns 404 for an unknown run on the events route", async () => {
    const res = await fetchRaw("/api/runs/run-1/events");
    expect(res.status).toBe(404);
    expect(JSON.parse(res.text)).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("serves empty model data to a paired browser when no gateway is configured", async () => {
    const res = await fetchRaw("/api/models");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text) as { models: unknown[] };
    expect(body.models).toEqual([]);
  });

  it("serves health and refuses browser routes when no handler dependencies are composed", async () => {
    await closeServer();
    server = createUiServer({ staticRoot, csp: buildCspHeader([]), port });
    await new Promise<void>((ready) => server.listen(port, UI_HOST, ready));
    expect((await fetchRaw("/api/health")).status).toBe(200);
    expect((await fetchRaw("/api/models")).status).toBe(401);
  });

  it("rejects state-changing API requests without JSON content type", async () => {
    const response = await fetchFromBrowser(`${baseUrl()}/api/runs`, { method: "POST", body: "x" });
    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ error: { code: "UNSUPPORTED_MEDIA_TYPE" } });
  });

  it("rejects state-changing API requests without the CSRF header", async () => {
    const response = await fetchFromBrowser(`${baseUrl()}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: {}, modelId: "m" }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN_CSRF" } });
  });

  it("rejects POST /api/editor/language without the CSRF header (#1198)", async () => {
    const response = await fetchFromBrowser(`${baseUrl()}/api/editor/language`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operation: "diagnostics",
        root: "/tmp/x",
        document: { path: "a.ts", languageId: "typescript", text: "const x = 1;\n" },
      }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN_CSRF" } });
  });

  it("KEIKO-0885/#3390: CSRF-exempt POST route list is pinned to exactly its two entries", async () => {
    // Pin the CSRF-exempt state-changing route allowlist to exactly these two entries so a
    // future maintainer cannot silently add a THIRD route without a compensating auth (see the
    // comment on isCsrfExemptStateChange in server.ts). Every other POST to state-changing
    // routes must continue to fail closed at 403 FORBIDDEN_CSRF. Uses the beforeEach-bound
    // server. Each exempt route's own compensating per-request authenticator is proven in its
    // own coverage: authenticateGatewayRequest (coding-sidecar-gateway.test.ts) and the tool
    // bridge's bearer check (coding-sidecar-tool-facade.test.ts).
    const exemptRoutes: readonly string[] = [
      "/api/coding-sidecar/gateway/chat/completions",
      "/api/coding-sidecar/tool",
    ];
    // Second-place candidates that reviewers might reach for; each is a known state-changing
    // POST route that MUST still require CSRF (proven by the pre-existing tests above).
    const candidates: readonly string[] = [
      "/api/runs",
      "/api/editor/language",
      "/api/repositories/clone",
    ];

    for (const path of candidates) {
      const res = await fetchFromBrowser(`${baseUrl()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "FORBIDDEN_CSRF" } });
    }
    // Every exempt route stays reachable without X-Keiko-CSRF; other checks (bad payload, auth
    // failure) may still reject it later, but not with FORBIDDEN_CSRF.
    for (const path of exemptRoutes) {
      const exempt = await fetchFromBrowser(`${baseUrl()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(exempt.status).not.toBe(403);
      if (exempt.status === 403) {
        const body = (await exempt.json()) as { readonly error?: { readonly code?: string } };
        expect(body.error?.code).not.toBe("FORBIDDEN_CSRF");
      }
    }
  });

  // #3903 AC3: the MCP relay is no CSRF exemption -- the run's binding sends X-Keiko-CSRF itself,
  // and the relay authenticates its own capability before any request reaches a server.
  it("requires X-Keiko-CSRF and the run's relay capability on the MCP relay route", async () => {
    const path = "/api/coding-sidecar/mcp/AAAAAAAAAAAAAAAAAAAAAA";
    const withoutGuard = await fetchFromBrowser(`${baseUrl()}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(withoutGuard.status).toBe(403);
    expect(await withoutGuard.json()).toMatchObject({ error: { code: "FORBIDDEN_CSRF" } });
    const withoutCapability = await fetchFromBrowser(`${baseUrl()}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
      body: "{}",
    });
    expect(withoutCapability.status).toBe(401);
    const stream = await fetchFromBrowser(`${baseUrl()}${path}`, {
      headers: { Accept: "text/event-stream", "X-Keiko-Mcp-Relay": "x".repeat(43) },
    });
    expect(stream.status).toBe(401);
  });

  it("rejects a hostile clone Origin even with the mutation guard and a presented cookie", async () => {
    const response = await fetchRawWithInit("/api/repositories/clone", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Keiko-CSRF": "1",
        Cookie: "keiko_app_session=untrusted-cookie",
        Origin: "https://evil.example.test",
      },
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect(response.text).toContain("FORBIDDEN_HOST");
  });

  it("admits a run capability on the JSON gateway route and refuses it on a browser route", async () => {
    const capability = "runtime-gateway-capability";
    const store = createInMemoryUiStore();
    const handlerDeps: UiHandlerDeps = {
      config: {
        providers: [
          {
            modelId: "azure-coding-model",
            baseUrl: "https://provider.example/v1",
            apiKey: "provider-secret",
            apiKeyHeaderName: "api-key",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2024-06-01",
            timeoutMs: 30_000,
            maxRetries: 3,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: "azure-coding-model",
            kind: "chat",
            contextWindow: 128_000,
            maxOutputTokens: 4_096,
            toolCalling: true,
            toolCallingVerification: {
              status: "verified",
              checkedAt: new Date().toISOString(),
              probe: "gateway-tool-calling-v1",
              configurationFingerprint: "test-fingerprint",
            },
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: true,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "coding-sidecar",
            preferredUseCases: ["Coding"],
            knownLimitations: [],
          },
        ],
      } satisfies GatewayConfig,
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      codingSidecarGatewayChatFactory: (
        _config: GatewayConfig,
        modelId: string,
      ): ((request: GatewayRequest) => Promise<NormalizedResponse>) => {
        return (request: GatewayRequest): Promise<NormalizedResponse> => {
          expect(request.messages).toEqual([{ role: "user", content: "continue" }]);
          return Promise.resolve({
            modelId,
            content: "assistant-content",
            finishReason: "stop",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "req-1",
              promptTokens: 12,
              completionTokens: 8,
              latencyMs: 1,
              costClass: "medium",
            },
          });
        };
      },
      runtimeCapabilityAuthenticator: {
        authenticate: (presented, audience) =>
          presented === capability && audience === "model-gateway"
            ? { ok: true, binding: { runId: "run-server-test" } }
            : { ok: false },
        admitModelCall: () => ({ ok: true, runId: "run-server-test" }),
      },
      store,
    };
    await closeServer();
    server = createFixtureServer({
      staticRoot,
      csp: buildCspHeader([]),
      port,
      handlerDeps,
    });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));

    try {
      const response = await fetchFromBrowser(
        `${baseUrl()}/api/coding-sidecar/gateway/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${capability}`,
          },
          body: JSON.stringify({
            messages: [{ role: "user", content: "continue" }],
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        model: "azure-coding-model",
        choices: [{ message: { role: "assistant", content: "assistant-content" } }],
      });
      const browserRoute = await fetch(`${baseUrl()}/api/chats`, {
        headers: { Authorization: `Bearer ${capability}` },
      });
      expect(browserRoute.status).toBe(401);
      expect(await browserRoute.json()).toMatchObject({
        error: { code: "BROWSER_SESSION_REQUIRED" },
      });
    } finally {
      store.close();
    }
  });

  it("returns an opaque sidecar failure without top-level raw-error diagnostics", async () => {
    const hostilePath = "/Users/customer/private-repo/secret-tool";
    const hostileMessage = `tool call '${hostilePath}' has non-JSON arguments`;
    const records: ServerDiagnosticRecord[] = [];
    const store = createInMemoryUiStore();
    const handlerDeps: UiHandlerDeps = {
      config: {
        providers: [
          {
            modelId: "azure-coding-model",
            baseUrl: "https://provider.example/v1",
            apiKey: "provider-secret",
            apiKeyHeaderName: "api-key",
            endpointStyle: "azure-openai-deployment",
            apiVersion: "2024-06-01",
            timeoutMs: 30_000,
            maxRetries: 3,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
        capabilities: [
          {
            id: "azure-coding-model",
            kind: "chat",
            contextWindow: 128_000,
            maxOutputTokens: 4_096,
            toolCalling: true,
            toolCallingVerification: {
              status: "verified",
              checkedAt: new Date().toISOString(),
              probe: "gateway-tool-calling-v1",
              configurationFingerprint: "test-fingerprint",
            },
            structuredOutput: true,
            streaming: true,
            supportsImageInput: false,
            supportsDocumentInput: false,
            workflowEligible: true,
            costClass: "medium",
            latencyClass: "standard",
            throughputHint: "coding-sidecar",
            preferredUseCases: ["Coding"],
            knownLimitations: [],
          },
        ],
      } satisfies GatewayConfig,
      configPresent: true,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      diagnostics: { record: (record) => records.push(record) },
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      codingSidecarGatewayChatFactory: () => {
        return async (): Promise<NormalizedResponse> => Promise.reject(new Error(hostileMessage));
      },
      codingWorkbenchEvidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      runtimeCapabilityAuthenticator: {
        authenticate: (capability, audience) =>
          capability === "runtime-gateway-capability" && audience === "model-gateway"
            ? { ok: true, binding: { runId: "run-server-test" } }
            : { ok: false },
        admitModelCall: () => ({ ok: true, runId: "run-server-test" }),
      },
      store,
    };
    await closeServer();
    server = createFixtureServer({
      staticRoot,
      csp: buildCspHeader([]),
      port,
      handlerDeps,
    });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));

    try {
      const response = await fetchFromBrowser(
        `${baseUrl()}/api/coding-sidecar/gateway/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer runtime-gateway-capability",
          },
          body: JSON.stringify({
            messages: [{ role: "user", content: "continue" }],
          }),
        },
      );
      const responseText = await response.text();
      const headerBlob = Array.from(response.headers.entries())
        .map(([key, value]) => `${key}: ${value}`)
        .join("\n");

      expect(response.status).toBe(503);
      expect(JSON.parse(responseText)).toEqual({
        error: {
          code: "CODING_SIDECAR_UNAVAILABLE",
          message: "Coding sidecar gateway is unavailable.",
        },
      });
      expect(responseText).not.toContain(hostileMessage);
      expect(responseText).not.toContain(hostilePath);
      expect(headerBlob).not.toContain(hostileMessage);
      expect(headerBlob).not.toContain(hostilePath);

      expect(records).toHaveLength(1);
      // The gateway now projects the REAL error through serverDiagnosticFromError (#2644): the
      // operator sees the true content-free error class and normalized message instead of one
      // fixed label, while the raw hostile text still never reaches any sink.
      expect(records).toEqual([
        expect.objectContaining({
          source: "coding-sidecar-gateway.chat",
          errorClass: "Error",
          message: "server-operation-failed",
        }),
      ]);
      expect(records.some((record) => record.source === "server.top-level-catch")).toBe(false);
      const diagnosticsJson = JSON.stringify(records);
      expect(diagnosticsJson).not.toContain(hostileMessage);
      expect(diagnosticsJson).not.toContain(hostilePath);
    } finally {
      store.close();
    }
  });

  it("serves POST /api/editor/language through the live BFF dispatch path (#1198)", async () => {
    const workspaceRoot = join(staticRoot, "workspace");
    await mkdir(join(workspaceRoot, "src"), { recursive: true });
    const store = createInMemoryUiStore();
    store.createProject(workspaceRoot, "fixture");
    const handlerDeps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store,
      editorLanguageRouteOptions: { now: () => 0 },
    };
    await closeServer();
    server = createFixtureServer({
      staticRoot,
      csp: buildCspHeader([]),
      port,
      handlerDeps,
    });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));

    try {
      const response = await fetchFromBrowser(`${baseUrl()}/api/editor/language`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
        body: JSON.stringify({
          operation: "completion",
          root: workspaceRoot,
          document: {
            path: "src/a.ts",
            languageId: "typescript",
            text: "const value = { alpha: 1 };\nvalue.\n",
          },
          position: { line: 1, character: 6 },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result?: { items?: { label: string }[] } };
      expect(body.result?.items?.map((item) => item.label)).toContain("alpha");
    } finally {
      store.close();
    }
  });
});

describe("CSRF guard — PATCH/DELETE methods (M1)", () => {
  it("rejects PATCH /api/projects without X-Keiko-CSRF: 1 (returns 403 FORBIDDEN_CSRF)", async () => {
    const response = await fetchFromBrowser(
      `${baseUrl()}/api/projects?path=${encodeURIComponent("/tmp/x")}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN_CSRF" } });
  });

  it("rejects DELETE /api/chats without X-Keiko-CSRF: 1 (returns 403 FORBIDDEN_CSRF)", async () => {
    const response = await fetchFromBrowser(`${baseUrl()}/api/chats?id=some-id`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN_CSRF" } });
  });

  it("rejects PATCH /api/projects without Content-Type: application/json (returns 415)", async () => {
    const response = await fetchFromBrowser(
      `${baseUrl()}/api/projects?path=${encodeURIComponent("/tmp/x")}`,
      {
        method: "PATCH",
        headers: { "X-Keiko-CSRF": "1" },
        body: "x",
      },
    );
    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ error: { code: "UNSUPPORTED_MEDIA_TYPE" } });
  });
});

// GEN-TEST-MISSING-008 + RB-6 (GEN-OBS-DIAGNOSTICS-901, CORRELATION-103/402) — pins the top-level
// catch (server.ts): opaque-but-safe 500 AND correlation-id + redacted-cause enrichment. The
// correlation-id/diagnostic assertions EXTEND (do not replace) the original opacity invariant, exactly
// as the Step 09 seam comment mandated. Reverting the catch to a bare `.catch(() => {})` (dropping the
// id or the diagnostic) flips these red — this is the regression gate for RB-6.
describe("top-level route-error catch (GEN-TEST-MISSING-008, RB-6)", () => {
  const SECRET_MARKER = "boom-secret-DO-NOT-LEAK";
  const QUERY_MARKER = "query-customer-content-DO-NOT-LOG";

  // Builds deps whose GET /api/projects read seam (handleListProjects → store.listProjects)
  // throws a plain, non-UiStoreError Error. That throw escapes the desktop error mapping,
  // propagates through dispatchApi + handle unhandled, and lands in the top-level `.catch`
  // in createUiServer — the exact code path under test. A capturing diagnostics sink lets the
  // RB-6 assertions prove the cause is retained server-side (never surfaced to the browser).
  function throwingDeps(diagnostics?: UiHandlerDeps["diagnostics"]): UiHandlerDeps {
    const store = createInMemoryUiStore();
    return {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      ...(diagnostics === undefined ? {} : { diagnostics }),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store: {
        ...store,
        listProjects: (): never => {
          throw new Error(SECRET_MARKER);
        },
      },
    };
  }

  async function startWithThrowingDeps(diagnostics?: UiHandlerDeps["diagnostics"]): Promise<void> {
    await closeServer();
    server = createFixtureServer({
      staticRoot,
      csp: buildCspHeader([]),
      port,
      handlerDeps: throwingDeps(diagnostics),
    });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));
  }

  it("names a full disk instead of an unexpected error", async () => {
    await closeServer();
    server = createFixtureServer({
      staticRoot,
      csp: buildCspHeader([]),
      port,
      handlerDeps: {
        ...throwingDeps(),
        store: {
          ...throwingDeps().store,
          listProjects: (): never => {
            throw Object.assign(new Error(SECRET_MARKER), {
              code: "ERR_SQLITE_ERROR",
              errcode: 13,
            });
          },
        },
      },
    });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));
    const res = await rawRequest("/api/projects");
    expect(res.status).toBe(507);
    expect(JSON.parse(res.body.toString("utf8"))).toMatchObject({
      error: { code: "STORAGE_FULL", message: expect.stringContaining("disk") as string },
    });
    expect(res.body.toString("utf8")).not.toContain(SECRET_MARKER);
  });

  it("returns an opaque 500 carrying a correlation id, without leaking the thrown error", async () => {
    await startWithThrowingDeps();

    // rawRequest resolves only on the response 'end' event, so a passing await here also proves
    // the socket completed (no hang) after the top-level catch ran writeJson + res.end.
    const res = await rawRequest("/api/projects");
    const bodyText = res.body.toString("utf8");
    const parsed = JSON.parse(bodyText) as {
      error: { code: string; message: string; correlationId?: string };
    };

    // (1) status is exactly 500, opaque code + message unchanged …
    expect(res.status).toBe(500);
    expect(parsed.error.code).toBe("INTERNAL");
    expect(parsed.error.message).toBe("An unexpected error occurred.");

    // (2) RB-6: the body now carries a well-formed correlation id, echoed on the response header,
    // and the two agree — so a user-reported failure maps to exactly one server-side record.
    expect(parsed.error.correlationId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    const headerId = res.headers["x-keiko-correlation-id"];
    expect(headerId).toBe(parsed.error.correlationId);

    // (3) the secret marker must not leak anywhere in the body …
    expect(bodyText).not.toContain(SECRET_MARKER);
    // … nor in any response header (name or value). Serialize the full header set to be exhaustive.
    const headerBlob = Object.entries(res.headers)
      .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(",") : value}`)
      .join("\n");
    expect(headerBlob).not.toContain(SECRET_MARKER);

    // (4) the response completed cleanly (Content-Length present, socket not left open).
    expect(res.headers["content-length"]).toBeDefined();
  });

  it("routes body-free failure metadata to the operator sink, keyed by correlation id", async () => {
    // RB-6 (GEN-OBS-DIAGNOSTICS-901): capture the sink and prove the record retains correlation and
    // class metadata while neither the thrown message nor request query crosses the log boundary.
    const records: ServerDiagnosticRecord[] = [];
    await startWithThrowingDeps({ record: (r) => records.push(r) });

    const res = await rawRequest(`/api/projects?note=${QUERY_MARKER}`);
    const parsed = JSON.parse(res.body.toString("utf8")) as {
      error: { correlationId?: string };
    };

    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record?.correlationId).toBe(parsed.error.correlationId);
    expect(record?.source).toBe("server.top-level-catch");
    expect(record?.operation).toBe("server.request");
    expect(record?.errorClass).toBe("Error");
    expect(record?.message).toBe("server-operation-failed");
    expect(JSON.stringify(record)).not.toContain(SECRET_MARKER);
    expect(JSON.stringify(record)).not.toContain(QUERY_MARKER);
    expect(typeof record?.timestamp).toBe("string");
  });

  it("honours a well-formed client-supplied correlation id (UI → server continuity)", async () => {
    // RB-6 (GEN-OBS-CORRELATION-601): a UI-supplied id on X-Keiko-Correlation-Id is reused, so a
    // failure is traceable from the browser through the server with a single id.
    await startWithThrowingDeps();
    const clientId = "ui-req-0123456789abcdef";
    const res = await rawRequest("/api/projects", { "x-keiko-correlation-id": clientId });
    const parsed = JSON.parse(res.body.toString("utf8")) as {
      error: { correlationId?: string };
    };
    expect(res.headers["x-keiko-correlation-id"]).toBe(clientId);
    expect(parsed.error.correlationId).toBe(clientId);
  });

  it("rejects a malformed client-supplied correlation id and mints a fresh one", async () => {
    // A client cannot inject a header value or bloat the diagnostic log: a bad id is replaced.
    await startWithThrowingDeps();
    const res = await rawRequest("/api/projects", {
      "x-keiko-correlation-id": "bad id with spaces\tand-tabs",
    });
    const parsed = JSON.parse(res.body.toString("utf8")) as {
      error: { correlationId?: string };
    };
    expect(parsed.error.correlationId).not.toBe("bad id with spaces\tand-tabs");
    expect(parsed.error.correlationId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
  });

  it("stays alive and keeps serving requests after a handler throw (no process crash)", async () => {
    await startWithThrowingDeps();

    // First request trips the throwing seam …
    const first = await rawRequest("/api/projects");
    expect(first.status).toBe(500);

    // … and a second, unrelated request on the same server still succeeds, proving the catch
    // isolated the failure (an unhandled rejection would have taken the process/server down).
    const health = await fetchRaw("/api/health");
    expect(health.status).toBe(200);
    expect(JSON.parse(health.text)).toMatchObject({ status: "ok" });
  });

  // NOTE: A mid-stream throw (a throw AFTER headers are sent, exercising the `else { res.end(); }`
  // branch) is intentionally NOT wired here. The existing helpers offer no seam to inject a throw
  // into an in-flight streaming response — the streaming handlers own and terminate their sockets
  // internally rather than re-throwing past `dispatchApi`'s STREAMING short-circuit to the top-level
  // catch — so a mid-stream case cannot be constructed without adding a production test hook, which
  // is out of scope for this test-only change. The headers-not-sent branch above is fully covered.
});

// Wave 5 (w5-http-request-enrichment, #3233): `logRequestOnClose` reads the matched route pattern,
// query-parameter NAMES, the response byte count, and an `aborted` flag from a per-request context
// `dispatchApi`/`serveStatic`/`writeJson` populate as the request is actually resolved, instead of
// the pre-existing lossy raw-path re-derivation and Node's un-set-by-default `res.statusCode`. Every
// field asserted here did not exist on the pre-fix http-request line at all, so each assertion below
// fails before this wave's `server.ts` change and passes after it.
interface AwaitableActivityLogSink extends BufferedServerLogSink {
  readonly nextEvent: () => Promise<ServerLogEvent>;
}

// Wraps `createBufferedServerLogSink` so a waiter can be notified the instant a write happens,
// instead of polling `sink.events.length` on a `setTimeout` loop — the sink is the one place that
// knows when an event actually arrived, so it is the one place that should resolve the wait.
function createAwaitableActivityLogSink(): AwaitableActivityLogSink {
  const buffered = createBufferedServerLogSink();
  let onNextEvent: ((event: ServerLogEvent) => void) | undefined;
  return {
    ...buffered,
    write(event: ServerLogEvent): void {
      buffered.write(event);
      const notify = onNextEvent;
      onNextEvent = undefined;
      notify?.(event);
    },
    nextEvent(): Promise<ServerLogEvent> {
      const [existing] = buffered.events;
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve) => {
        onNextEvent = resolve;
      });
    },
  };
}

describe("activity log: http-request line enrichment (Wave 5, w5-http-request-enrichment)", () => {
  // The 2000ms deadline is a safety net for a genuinely missing event, never the mechanism that
  // detects arrival: the happy path always settles through `sink.nextEvent()` below.
  async function waitForActivityLogEvent(
    sink: AwaitableActivityLogSink,
    timeoutMs = 2000,
  ): Promise<ServerLogEvent> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        sink.nextEvent(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("timed out waiting for an activity log event"));
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function startWithActivityLog(): Promise<AwaitableActivityLogSink> {
    const sink = createAwaitableActivityLogSink();
    await closeServer();
    server = createFixtureServer({ staticRoot, csp: buildCspHeader([]), port, activityLog: sink });
    await new Promise<void>((res) => server.listen(port, UI_HOST, res));
    return sink;
  }

  it("uses the exact matched RouteDefinition pattern, not a raw-path guess that can misfire on a customer id shaped like a route word", async () => {
    const sink = await startWithActivityLog();
    // "explain" is itself a literal segment of a DIFFERENT route (/api/relationships/:id/explain),
    // so a relationship id that happens to be literally "explain" is exactly the case the old
    // raw-path auto-template heuristic could misclassify as that literal segment instead of a
    // customer-supplied :id. The real match is unambiguous: only /api/relationships/:id (3
    // segments) matches this 3-segment path at all.
    await fetchRaw("/api/relationships/explain");
    const event = await waitForActivityLogEvent(sink);

    expect(event.category).toBe("http");
    expect(event.op).toBe("request");
    expect(event.extra?.routeTemplate).toBe("/api/relationships/:id");
  });

  it("records a missing build asset as a 404 request line", async () => {
    const sink = await startWithActivityLog();
    await fetchRaw("/_next/static/chunks/0-retired-build.js");
    const event = await waitForActivityLogEvent(sink);

    expect(event.category).toBe("http");
    expect(event.op).toBe("request");
    expect(event.status).toBe(404);
  });

  it("falls back to the route-template reduction of the raw path for an unmatched request", async () => {
    const sink = await startWithActivityLog();
    await fetchRaw("/api/this-route-does-not-exist");
    const event = await waitForActivityLogEvent(sink);

    expect(event.status).toBe(404);
    expect(event.extra?.routeTemplate).toBe("/api/{id}");
  });

  // F84 (Coding Workbench run 30): the dev lane composed its server without a sink, and the null-sink
  // default dropped every request line, so a failed browser request left no server-side trace.
  it("writes the request line through the process activity log when no sink is passed", async () => {
    const lines: ServerLogEvent[] = [];
    setServerLogger(
      createServerLogger({
        sink: {
          write: (event): void => {
            lines.push(event);
          },
        },
        level: "debug",
      }),
    );
    try {
      await closeServer();
      server = createFixtureServer({ staticRoot, csp: buildCspHeader([]), port });
      await new Promise<void>((res) => server.listen(port, UI_HOST, res));
      await fetchRaw("/api/this-route-does-not-exist");

      await vi.waitFor(() => {
        expect(lines.some((line) => line.category === "http" && line.op === "request")).toBe(true);
      });
      expect(lines.find((line) => line.op === "request")).toMatchObject({
        category: "http",
        status: 404,
      });
    } finally {
      resetServerLogger();
    }
  });

  it("collects distinct query-parameter NAMES only, sorted, and never a value", async () => {
    const sink = await startWithActivityLog();
    await fetchRaw("/api/health?foo=1&bar=2");
    const event = await waitForActivityLogEvent(sink);

    expect(event.extra?.queryParamNames).toEqual(["bar", "foo"]);
    const serialized = JSON.stringify(event.extra);
    expect(serialized).not.toContain("=1");
    expect(serialized).not.toContain("=2");
  });

  // #2902 audit: the kept names used to be sorted with `localeCompare`, which orders by ICU
  // collation rules (case-folded, locale-dependent) rather than by code point. "Banana" sorts
  // AFTER "apple" under `localeCompare` (locale-aware) but BEFORE it under a plain code-point
  // compare, since the uppercase 'B' (66) is less than the lowercase 'a' (97). A field compared
  // or deduplicated across hosts needs one order regardless of host ICU data/default locale.
  it("sorts kept query-parameter names by code point, not by locale collation", async () => {
    const sink = await startWithActivityLog();
    await fetchRaw("/api/health?Banana=1&apple=2");
    const event = await waitForActivityLogEvent(sink);

    expect(event.extra?.queryParamNames).toEqual(["Banana", "apple"]);
  });

  it("drops an over-length query-parameter name and counts it instead of logging it", async () => {
    const sink = await startWithActivityLog();
    const longName = "n".repeat(200);
    await fetchRaw(`/api/health?${longName}=1&normal=2`);
    const event = await waitForActivityLogEvent(sink);

    expect(event.extra?.queryParamNames).toEqual(["normal"]);
    expect(event.extra?.queryParamDroppedCount).toBe(1);
    expect(JSON.stringify(event.extra)).not.toContain(longName);
  });

  it("records the bytes the response put on the socket — at least its body", async () => {
    const sink = await startWithActivityLog();
    const res = await fetchRaw("/api/health");
    const bodyBytes = Buffer.byteLength(res.text, "utf8");
    const event = await waitForActivityLogEvent(sink);

    // Headers ride along, so the wire count is never below the body the client received.
    expect(event.extra?.responseBytes).toBeGreaterThanOrEqual(bodyBytes);
  });

  it("counts a static asset's bytes too, not only writeJson's (#3247 review)", async () => {
    // Before: only `writeJson` tallied `responseBytes`, so every static asset logged 0.
    const sink = await startWithActivityLog();
    const res = await fetchRaw("/_next/app.js");
    const bodyBytes = Buffer.byteLength(res.text, "utf8");
    const event = await waitForActivityLogEvent(sink);

    expect(bodyBytes).toBeGreaterThan(0);
    expect(event.extra?.responseBytes).toBeGreaterThanOrEqual(bodyBytes);
  });

  it("reports aborted:false and the real status for a normally completed request", async () => {
    const sink = await startWithActivityLog();
    await fetchRaw("/api/health");
    const event = await waitForActivityLogEvent(sink);

    expect(event.extra?.aborted).toBe(false);
    expect(event.status).toBe(200);
  });

  // #2902 audit finding 1: computeQueryParamFields used to sort the FULL kept array before
  // slicing it to the MAX_QUERY_PARAM_NAMES cap, so a client sending far more than the cap's worth
  // of conforming query-param names paid an unbounded, locale-aware O(n log n) sort. The fix bounds
  // the collection loop at the cap BEFORE sorting.
  //
  // Pinned by calling the exported production function directly with a constructed URL — no real
  // HTTP request, no server, no spy on the shared `Array.prototype.sort` (which would leave a
  // global built-in monkey-patched for the duration of the test). Insertion order is descending
  // (p19, p18, …, p00): bounding the first MAX_QUERY_PARAM_NAMES encountered THEN sorting yields
  // the highest-numbered names in ascending order; sorting the full set first and slicing would
  // instead yield the lowest-numbered ones. The two outcomes are disjoint, so the returned content
  // is direct, self-contained proof of which happened.
  it("caps the collected set before sorting, regardless of how many the client sends", () => {
    const total = MAX_QUERY_PARAM_NAMES + 4;
    const names = Array.from(
      { length: total },
      (_, i) => `p${String(total - 1 - i).padStart(2, "0")}`,
    );
    const url = new URL(`http://${UI_HOST}/api/health?${names.map((n) => `${n}=1`).join("&")}`);
    const context: RequestLogContext = {};

    computeQueryParamFields(url, context);

    const expectedKept = Array.from(
      { length: MAX_QUERY_PARAM_NAMES },
      (_, i) => `p${String(i + 4).padStart(2, "0")}`,
    );
    expect(context.queryParamNames).toEqual(expectedKept);
    expect(context.queryParamDroppedCount).toBe(4);
  });

  // Companion end-to-end check: the same bound-before-sort behaviour observed through the real
  // dispatch path (route match, host check, `writeJson`), not just the unit-level function call
  // above — proves the wiring between `handle()` and `computeQueryParamFields` is intact.
  it("surfaces the capped, sorted names on the real activity-log line for an oversized query string", async () => {
    const sink = await startWithActivityLog();
    const total = MAX_QUERY_PARAM_NAMES + 4;
    const names = Array.from(
      { length: total },
      (_, i) => `p${String(total - 1 - i).padStart(2, "0")}`,
    );
    const query = names.map((n) => `${n}=1`).join("&");

    await fetchRaw(`/api/health?${query}`);
    const event = await waitForActivityLogEvent(sink);

    expect(event.extra?.queryParamNames).toHaveLength(MAX_QUERY_PARAM_NAMES);
    expect(event.extra?.queryParamDroppedCount).toBe(4);
  });

  // #2902 audit finding 1: computeQueryParamFields was called unconditionally before the
  // trust-boundary host check, so a request that fails isAllowedHost still paid the full
  // query-string scan even though its result was discarded. It now runs only after the host
  // check passes, so a FORBIDDEN_HOST request's own activity-log line carries no query names.
  it("carries no query-param names on a request that fails the host check", async () => {
    const sink = await startWithActivityLog();
    const res = await rawRequestWithHost("/api/health?foo=1&bar=2", "evil.example.com");
    expect(res.status).toBe(403);
    const event = await waitForActivityLogEvent(sink);

    expect(event.extra?.queryParamNames).toEqual([]);
    expect(event.extra?.queryParamDroppedCount).toBeUndefined();
  });
});

// Direct unit coverage of `logRequestOnClose` itself, using the same fake req/res EventEmitter
// doubles `request-cancellation.test.ts` already uses for `requestAlreadyClosed` — deterministic,
// and independent of real socket teardown timing (which real-HTTP `close` timing cannot reliably
// force into the "aborted before any write" shape below).
describe("logRequestOnClose", () => {
  interface RequestDouble extends EventEmitter {
    complete: boolean;
    destroyed: boolean;
    url?: string;
    method?: string;
    socket: { bytesWritten: number };
  }

  interface ResponseDouble extends EventEmitter {
    closed: boolean;
    destroyed: boolean;
    writableEnded: boolean;
    headersSent: boolean;
    statusCode: number;
  }

  function doubles(): { readonly req: RequestDouble; readonly res: ResponseDouble } {
    const req = Object.assign(new EventEmitter(), {
      complete: false,
      destroyed: false,
      url: "/api/health",
      method: "GET",
      socket: { bytesWritten: 0 },
    });
    const res = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      statusCode: 200,
    });
    return { req, res };
  }

  it("logs aborted:true and status 0 when the connection is gone and nothing was ever written", () => {
    const { req, res } = doubles();
    const sink = createBufferedServerLogSink();
    const context: RequestLogContext = {};
    logRequestOnClose(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      "corr-aborted",
      sink,
      context,
    );

    // The client vanished mid-handler: the response socket is destroyed, headers were never sent,
    // so `res.statusCode` is still Node's construction-time default of 200.
    res.destroyed = true;
    res.emit("close");

    expect(sink.events).toHaveLength(1);
    const [event] = sink.events;
    expect(event?.extra?.aborted).toBe(true);
    expect(event?.status).toBe(0);
  });

  it("does not report status 0 once headers were actually sent, even if the connection later drops", () => {
    const { req, res } = doubles();
    const sink = createBufferedServerLogSink();
    const context: RequestLogContext = {};
    logRequestOnClose(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      "corr-partial",
      sink,
      context,
    );

    res.headersSent = true;
    res.statusCode = 200;
    res.destroyed = true;
    res.emit("close");

    const [event] = sink.events;
    expect(event?.extra?.aborted).toBe(true);
    expect(event?.status).toBe(200);
  });

  it("surfaces routeTemplate, queryParamNames, queryParamDroppedCount and responseBytes from the request context", () => {
    const { req, res } = doubles();
    const sink = createBufferedServerLogSink();
    const context: RequestLogContext = {
      routeTemplate: "/api/memory/:id",
      queryParamNames: ["bar", "foo"],
      queryParamDroppedCount: 2,
    };
    logRequestOnClose(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      "corr-context",
      sink,
      context,
    );

    // The socket carried 42 more bytes between request arrival and response close.
    req.socket.bytesWritten += 42;
    res.headersSent = true;
    res.writableEnded = true;
    res.emit("close");

    const [event] = sink.events;
    expect(event?.extra).toMatchObject({
      routeTemplate: "/api/memory/:id",
      queryParamNames: ["bar", "foo"],
      queryParamDroppedCount: 2,
      responseBytes: 42,
      aborted: false,
    });
  });

  it("reduces an oversized request path before typed close-time logging", () => {
    const { req, res } = doubles();
    const sensitiveSegment = "customer-secret-".repeat(600);
    req.url = `/api/${sensitiveSegment}`;
    const sink = createBufferedServerLogSink();

    logRequestOnClose(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      "corr-long-path",
      sink,
      {},
    );

    expect(req.url.length).toBeGreaterThan(8192);
    expect(() => res.emit("close")).not.toThrow();
    expect(sink.events[0]?.extra?.path).toBe("/api/{id}");
    expect(JSON.stringify(sink.events[0])).not.toContain("customer-secret");
  });

  it("clamps duration when the wall clock moves backward before close", () => {
    const now = vi.spyOn(Date, "now").mockReturnValueOnce(1_000).mockReturnValueOnce(900);
    const { req, res } = doubles();
    const sink = createBufferedServerLogSink();
    try {
      logRequestOnClose(
        req as unknown as IncomingMessage,
        res as unknown as ServerResponse,
        "corr-clock",
        sink,
        {},
      );
      expect(() => res.emit("close")).not.toThrow();
      expect(sink.events[0]?.durationMs).toBe(0);
    } finally {
      now.mockRestore();
    }
  });
});

describe("Windows start checks follow the server", () => {
  it("begins them when the server starts to listen", async () => {
    const warm = vi.fn();
    const root = await mkdtemp(join(tmpdir(), "keiko-server-warm-"));
    const listening = createFixtureServer({
      staticRoot: root,
      csp: buildCspHeader([]),
      port: 0,
      handlerDeps: {
        config: undefined,
        configPresent: false,
        evidenceStore: {
          put: () => "",
          list: () => [],
          get: () => undefined,
          delete: () => undefined,
        },
        env: {},
        redactor: buildRedactor({}),
        registry: createRunRegistry(),
        modelPortFactory: () => undefined,
        store: createInMemoryUiStore(),
        codingRuntimeWarmWindowsSupervisor: warm,
      },
    });
    try {
      expect(warm).not.toHaveBeenCalled();
      await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
      expect(warm).toHaveBeenCalledOnce();
    } finally {
      await new Promise((resolve) => listening.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
});
