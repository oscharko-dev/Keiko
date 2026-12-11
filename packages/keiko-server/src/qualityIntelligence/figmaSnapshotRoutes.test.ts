import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
// Integration tests for the Figma Snapshot BFF routes (Epic #750, Issue #756).
//
// Drives the REAL HTTP boundary via createUiServer so CSRF guard, content-type
// gate, and host-check all run live. Follows the terminal-routes.test.ts harness
// pattern (PR #849 lesson: route tests must NOT bypass HTTP guards).
//
// Covered:
//   - code→status matrix: every FIGMA_502_CODES member + 404/429/422/428/500/504
//   - FIGMA_BAD_LINK validation: malformed JSON, missing boardLink, non-figma URL, evilfigma.com
//   - Missing CSRF header → 403
//   - Wrong Content-Type → 415
//   - KEIKO_FIGMA_BUILD_DEADLINE_MS + KEIKO_FIGMA_REQUEST_TIMEOUT_MS accept/reject
//     ('8','0','-1','abc',unset)
//   - 503 FIGMA_NO_EVIDENCE_DIR guard
//   - Persist failure → 500
//   - DELETE /api/figma/token happy-path envelope
//   - In-flight coalescing: two concurrent POSTs same scope → ONE build invocation, same runId
//   - Deadline → 504 FIGMA_BUILD_TIMEOUT (tiny deadline + hanging injected build)
//   - GET /api/figma/snapshots/:runId — handleFigmaLoadSnapshot (GAP 1, Issue #756):
//       503 no evidenceDir, 400 empty runId, 404 unknown runId, 500 store.load throws, 200 round-trip
//   - Figma snapshot summary projection (GAP 2, Issue #756):
//       recordToSummary helpers: irSummary role→bucket mapping, plural/singular, "screen" fallback,
//       screenName ir.name / "Screen" fallback, reductionHint pluralisation + skipped clause

import { mkdtemp, rm } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, Server } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNodeFigmaSnapshotStore } from "@oscharko-dev/keiko-evidence";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { buildCspHeader } from "../csp.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { buildRedactor, createInMemoryUiStore, type UiHandlerDeps } from "../index.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { createRunRegistry } from "../runs.js";
import { UI_HOST } from "../server.js";
import { fixturePng } from "./figma/__tests__/figmaRenderFixture.js";
import { closeUiTestServer, startUiTestServer } from "../ui-test-server/_support.js";
import {
  EXPECTED_FIGMA_SCOPES,
  FigmaConnectorError,
  SCOPED_PAGINATION_LIMIT_CEILINGS,
  type FigmaConnectorErrorCode,
  type FigmaHttpPort,
  type FigmaRenderPort,
  deriveFigmaScopeRef,
  loadFigmaConnectorAudit,
} from "./figma/index.js";
import type { RouteContext } from "../routes.js";
import {
  COMPLETED_CAPTURE_RETENTION_MS,
  handleFigmaInspectSnapshotScreenJson,
  handleFigmaDeleteSnapshot,
  handleFigmaListSnapshots,
  handleFigmaLoadSnapshot,
  handleFigmaRevokeToken,
  handleFigmaTriggerSnapshot,
  handleFigmaUpdateSnapshotMetadata,
  figmaBuildDeadlineMsFromEnv,
  figmaPaginationFromEnv,
  figmaRequestTimeoutMsFromEnv,
  makeInFlightMap,
  resetInFlightMap,
  type FigmaSnapshotSummary,
} from "./figmaSnapshotRoutes.js";

// ─── Server harness (mirrors terminal-routes.test.ts) ─────────────────────────

let server: Server;
let staticRoot: string;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
let evidenceDir: string;
const REAL_TMPDIR = realpathSync(tmpdir());

function closeServer(srv: Server = server): Promise<void> {
  return closeUiTestServer(srv);
}

async function buildServer(handlerDeps: UiHandlerDeps): Promise<{ server: Server; port: number }> {
  return startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: { ...handlerDeps, codingAppSessionChannel: browser.channel },
  });
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function csrfHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
}

function makeDeps(dir: string, env: Record<string, string> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: {
      put: (): string => "",
      list: (): readonly string[] => [],
      get: (): string | undefined => undefined,
      delete: (): void => undefined,
    },
    env,
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: (): undefined => undefined,
    store: createInMemoryUiStore(),
    evidenceDir: dir || undefined,
  };
}

// ─── Fake ports (no network) ─────────────────────────────────────────────────

// Minimal synthetic board for happy-path builds.
const FIGMA_BOARD = {
  id: "0:1",
  name: "Release",
  type: "CANVAS",
  children: [
    {
      id: "1:1",
      name: "Screen",
      type: "FRAME",
      devStatus: { type: "READY_FOR_DEV" },
      absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
      children: [],
    },
  ],
};

function findById(node: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
  if (node.id === id) return node;
  for (const c of (Array.isArray(node.children) ? node.children : []) as Record<
    string,
    unknown
  >[]) {
    const hit = findById(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const fakeHttpPort: FigmaHttpPort = (request) => {
  const url = new URL(request.url);
  if (url.pathname.includes("/v1/images/")) {
    const ids = (url.searchParams.get("ids") ?? "").split(",");
    const images: Record<string, string> = {};
    for (const id of ids)
      images[id] = `https://s3-alpha-sig.figma.com/${encodeURIComponent(id)}.png`;
    return Promise.resolve({ status: 200, json: { images }, headers: {} });
  }
  const id = url.searchParams.get("ids") ?? "";
  const doc = findById(FIGMA_BOARD, id);
  if (doc === undefined) return Promise.resolve({ status: 404, json: {}, headers: {} });
  return Promise.resolve({
    status: 200,
    json: { nodes: { [id]: { document: doc } } },
    headers: {},
  });
};

const fakeRenderPort: FigmaRenderPort = () =>
  Promise.resolve({
    status: 200,
    bytes: fixturePng(),
    headers: {},
  });

// ─── Helpers for consent recording ───────────────────────────────────────────

async function recordConsent(dir: string): Promise<void> {
  const { recordReadOnlyConsent, deriveFigmaScopeRef } = await import("./figma/index.js");
  const scopeRef = deriveFigmaScopeRef("KEY123", "0:1");
  recordReadOnlyConsent({
    scopeRef,
    evidenceDir: dir,
    acknowledgedBy: "operator",
    now: new Date().toISOString(),
  });
}

const BOARD_LINK = "https://www.figma.com/design/KEY123/Board?node-id=0-1";
const TOKEN = "figd_test-token";

// POST body for a happy-path trigger (acknowledgeReadOnly records consent on-the-fly).
function triggerBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ boardLink: BOARD_LINK, acknowledgeReadOnly: true, ...overrides });
}

// Build a fake RouteContext with a Readable body stream.
function makeCtx(bodyStr: string, options: { readonly correlationId?: string } = {}): RouteContext {
  const reqStream = Readable.from([Buffer.from(bodyStr, "utf8")]);
  const fakeReq = Object.assign(reqStream, {
    headers: { "content-type": "application/json" },
    complete: true,
  }) as unknown as IncomingMessage;
  return {
    correlationId: options.correlationId,
    req: fakeReq,
    res: new EventEmitter() as RouteContext["res"],
    params: {},
    url: new URL("http://127.0.0.1/api/figma/snapshots"),
  };
}

// ─── Test lifecycle ───────────────────────────────────────────────────────────

beforeEach(async () => {
  browser = createPairedBrowserFixture();
  staticRoot = await mkdtemp(join(REAL_TMPDIR, "keiko-figma-routes-static-"));
  evidenceDir = await mkdtemp(join(REAL_TMPDIR, "keiko-figma-routes-ev-"));
  resetInFlightMap();
  const built = await buildServer(makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }));
  server = built.server;
  port = built.port;
});

afterEach(async () => {
  resetServerLogger();
  await closeServer();
  await rm(staticRoot, { recursive: true, force: true });
  await rm(evidenceDir, { recursive: true, force: true });
});

// ─── CSRF guard ───────────────────────────────────────────────────────────────

describe("POST /api/figma/snapshots — CSRF guard", () => {
  it("rejects missing X-Keiko-CSRF header with 403", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/figma/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: triggerBody(),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FORBIDDEN_CSRF");
  });
});

// ─── Content-Type guard ───────────────────────────────────────────────────────

describe("POST /api/figma/snapshots — Content-Type guard", () => {
  it("rejects non-JSON Content-Type with 415", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/figma/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Keiko-CSRF": "1" },
      body: "hello",
    });
    expect(res.status).toBe(415);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });
});

// ─── FIGMA_BAD_LINK validation ────────────────────────────────────────────────

describe("POST /api/figma/snapshots — FIGMA_BAD_LINK validation", () => {
  it.each([
    { version: " " },
    { version: 123 },
    { boardLink: `${BOARD_LINK}&version-id=v1&version=v2` },
  ])("rejects an invalid or ambiguous version without using latest", async (overrides) => {
    const res = await browser.fetch(`${baseUrl()}/api/figma/snapshots`, {
      method: "POST",
      headers: csrfHeaders(),
      body: triggerBody(overrides),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: { code: "FIGMA_BAD_VERSION" } });
  });
  it("400 on malformed JSON body", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/figma/snapshots`, {
      method: "POST",
      headers: csrfHeaders(),
      body: "not json at all",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_BAD_LINK");
  });

  it("400 on empty JSON object (missing boardLink)", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/figma/snapshots`, {
      method: "POST",
      headers: csrfHeaders(),
      body: "{}",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_BAD_LINK");
  });

  it.each([
    {
      title: "400 on boardLink without node-id",
      boardLink: "https://www.figma.com/design/KEY123/Board",
    },
    {
      title: "400 on non-figma domain",
      boardLink: "https://notfigma.com/design/X/B?node-id=0-1",
    },
    {
      title: "400 on evilfigma.com host (suffix-only match guard)",
      boardLink: "https://evilfigma.com/design/X/B?node-id=0-1",
    },
  ])("$title", async ({ boardLink }) => {
    const res = await browser.fetch(`${baseUrl()}/api/figma/snapshots`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ boardLink }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_BAD_LINK");
  });
});

// ─── 503 FIGMA_NO_EVIDENCE_DIR guard ─────────────────────────────────────────

describe("POST /api/figma/snapshots — FIGMA_NO_EVIDENCE_DIR guard", () => {
  it("503 when evidenceDir is undefined", async () => {
    const noDirDeps: UiHandlerDeps = { ...makeDeps(""), evidenceDir: undefined };
    const { server: noDir, port: noDirPort } = await buildServer(noDirDeps);
    try {
      const res = await browser.fetch(
        `http://${UI_HOST}:${String(noDirPort)}/api/figma/snapshots`,
        {
          method: "POST",
          headers: csrfHeaders(),
          body: triggerBody(),
        },
      );
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FIGMA_NO_EVIDENCE_DIR");
    } finally {
      await closeServer(noDir);
    }
  });
});

// ─── Code→status matrix ───────────────────────────────────────────────────────
//
// For each FigmaConnectorErrorCode we spy on governedSnapshotBuild to throw that
// code and verify the route maps it to the correct HTTP status. This exercises the
// real handler (body-parse → coalescing → error mapping) without live network egress.

const CODE_STATUS_MATRIX: { code: FigmaConnectorErrorCode; status: number }[] = [
  // 502 codes — includes all 6 new transport codes
  { code: "FIGMA_TOKEN_MISSING", status: 502 },
  { code: "FIGMA_TOKEN_INVALID", status: 502 },
  { code: "FIGMA_TOKEN_EXPIRED", status: 502 },
  { code: "FIGMA_TOKEN_REVOKED", status: 502 },
  { code: "FIGMA_INSUFFICIENT_SCOPE", status: 502 },
  { code: "FIGMA_PROXY_EGRESS_FAILED", status: 502 },
  { code: "FIGMA_PROXY_UNREACHABLE", status: 502 },
  { code: "FIGMA_PROXY_AUTH_REQUIRED", status: 502 },
  { code: "FIGMA_PROXY_BLOCKED_BY_POLICY", status: 502 },
  { code: "FIGMA_TLS_CA_FAILURE", status: 502 },
  { code: "FIGMA_UPSTREAM_UNAVAILABLE", status: 502 },
  { code: "FIGMA_NETWORK_UNREACHABLE", status: 502 },
  { code: "FIGMA_EGRESS_TIMEOUT", status: 502 },
  { code: "FIGMA_EGRESS_FAILED", status: 502 },
  { code: "FIGMA_RESPONSE_TOO_LARGE", status: 502 },
  // Other mapped codes
  { code: "FIGMA_NOT_FOUND", status: 404 },
  { code: "FIGMA_NOT_READY", status: 412 },
  { code: "FIGMA_SOURCE_CHANGED", status: 409 },
  { code: "FIGMA_RATE_LIMITED", status: 429 },
  { code: "FIGMA_OVERSIZED_SCOPE", status: 422 },
  { code: "FIGMA_CONSENT_REQUIRED", status: 428 },
  { code: "FIGMA_INTERNAL", status: 500 },
];

describe("POST /api/figma/snapshots — code→status matrix", () => {
  it.each(CODE_STATUS_MATRIX)("$code → HTTP $status", async ({ code, status }) => {
    // For consent-required: do NOT pre-record consent (the gate fires before egress).
    // For all others: pre-record so the build can reach the connector layer.
    if (code !== "FIGMA_CONSENT_REQUIRED") {
      await recordConsent(evidenceDir);
    }

    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockRejectedValueOnce(new FigmaConnectorError(code));

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(JSON.stringify({ boardLink: BOARD_LINK, acknowledgeReadOnly: false })),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
      );
      expect(result.status).toBe(status);
      const errorBody = result.body as { error: { code: string; message: string } };
      expect(errorBody.error.code).toBe(code);
      if (code === "FIGMA_RATE_LIMITED") {
        expect(errorBody.error.message).toContain("narrower Release section");
        expect(errorBody.error.message).toContain("Figma fetch limits");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("FIGMA_INTERNAL (unexpected build error) logs the redacted cause, token scrubbed (#750 F9)", async () => {
    await recordConsent(evidenceDir);
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    // A non-coded build error whose message embeds the secret PAT (defence-in-depth redaction).
    spy.mockRejectedValueOnce(new TypeError(`render parse failed token=${TOKEN}`));
    const diagnosticCalls: ServerDiagnosticRecord[] = [];
    const deps: UiHandlerDeps = {
      ...makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
      diagnostics: { record: (record) => diagnosticCalls.push(record) },
    };

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(JSON.stringify({ boardLink: BOARD_LINK, acknowledgeReadOnly: false }), {
          correlationId: "corr-figma-internal",
        }),
        deps,
      );
      expect(result.status).toBe(500);
      expect((result.body as { error: { code: string } }).error.code).toBe("FIGMA_INTERNAL");
      // The cause reaches the redaction-safe operator diagnostic sink, not raw console.error.
      expect(diagnosticCalls.length).toBeGreaterThan(0);
      const record = diagnosticCalls[0];
      expect(record?.errorClass).toBe("TypeError"); // the cause class is surfaced for diagnosis…
      // …under the request's own correlation, so the diagnostic joins the request's timeline.
      expect(record?.correlationId).toBe("corr-figma-internal");
      expect(JSON.stringify(record)).not.toContain(TOKEN); // …but the secret PAT is redacted out
    } finally {
      spy.mockRestore();
    }
  });

  it("FIGMA_BUILD_TIMEOUT → 504", async () => {
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    // The build never resolves — the 1 ms deadline fires first.
    spy.mockImplementationOnce((): Promise<never> => new Promise(() => undefined));

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(evidenceDir, {
          FIGMA_ACCESS_TOKEN: TOKEN,
          KEIKO_FIGMA_BUILD_DEADLINE_MS: "1",
        }),
      );
      expect(result.status).toBe(504);
      const errorBody = result.body as { error: { code: string } };
      expect(errorBody.error.code).toBe("FIGMA_BUILD_TIMEOUT");
    } finally {
      spy.mockRestore();
    }
  });
});

// ─── #760 consent-required response carries display-only least-privilege scopes ──
//
// A FIGMA_CONSENT_REQUIRED 428 response must surface the exact read-only scopes the operator is
// consenting to (EXPECTED_FIGMA_SCOPES) so the UI can show least-privilege before acknowledgement.
// The matrix test above only pins status+code; nothing asserts the `scopes` body field, so a mutant
// dropping the `scopes: EXPECTED_FIGMA_SCOPES` spread in figmaErrorBody would survive. This pins it,
// proves the list is non-empty, and forbids any write/admin scope from leaking into the hint.
describe("POST /api/figma/snapshots — consent-required scopes (#760)", () => {
  it("428 body carries the canonical read-only scopes and no write/admin scope", async () => {
    // Arrange: do NOT record consent so the gate fires before egress, then force the coded reject.
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockRejectedValueOnce(new FigmaConnectorError("FIGMA_CONSENT_REQUIRED"));

    try {
      // Act
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(JSON.stringify({ boardLink: BOARD_LINK, acknowledgeReadOnly: false })),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
      );

      // Assert
      expect(result.status).toBe(428);
      const body = result.body as { error: { code: string }; scopes?: readonly string[] };
      expect(body.error.code).toBe("FIGMA_CONSENT_REQUIRED");
      expect(body.scopes).toEqual(EXPECTED_FIGMA_SCOPES);
      expect(body.scopes?.length ?? 0).toBeGreaterThan(0);
      for (const scope of body.scopes ?? []) {
        expect(scope).not.toContain("write");
        expect(scope).not.toContain("admin");
      }
    } finally {
      spy.mockRestore();
    }
  });
});

// ─── #758 SEC-3: re-key messages list the canonical least-privilege scopes ────
//
// FIGMA_TOKEN_MISSING / FIGMA_INSUFFICIENT_SCOPE operator messages must reference exactly the
// scopes the consent ledger records (EXPECTED_FIGMA_SCOPES), so an operator never mints a token
// with a wrong/stale scope name. Guards against prior drift and overbroad/deprecated scopes by
// pinning the messages to the single source of truth.
describe("POST /api/figma/snapshots — re-key scope hint (#758 SEC-3)", () => {
  it.each(["FIGMA_TOKEN_MISSING", "FIGMA_INSUFFICIENT_SCOPE"] as const)(
    "%s message lists every canonical read-only scope and no stale scope name",
    async (code) => {
      await recordConsent(evidenceDir);
      const orchModule = await import("./figmaSnapshotOrchestration.js");
      const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
      spy.mockRejectedValueOnce(new FigmaConnectorError(code));

      try {
        const result = await handleFigmaTriggerSnapshot(
          makeCtx(JSON.stringify({ boardLink: BOARD_LINK, acknowledgeReadOnly: false })),
          makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
        );
        const body = result.body as { error: { code: string; message: string } };
        expect(body.error.code).toBe(code);
        expect(EXPECTED_FIGMA_SCOPES.length).toBeGreaterThan(0);
        for (const scope of EXPECTED_FIGMA_SCOPES) {
          expect(body.error.message).toContain(scope);
        }
        // Deprecated or unused scope names must never reappear.
        expect(body.error.message).not.toContain("file_read");
        expect(body.error.message).not.toContain("files:read");
        expect(body.error.message).not.toContain("file_dev_resources:read");
      } finally {
        spy.mockRestore();
      }
    },
  );
});

// ─── Environment variable parsing ─────────────────────────────────────────────

describe("env var parsing — KEIKO_FIGMA_BUILD_DEADLINE_MS", () => {
  it("accepts a valid positive integer ('8') — triggers timeout before hanging build", async () => {
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockImplementationOnce((): Promise<never> => new Promise(() => undefined));

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(evidenceDir, {
          FIGMA_ACCESS_TOKEN: TOKEN,
          KEIKO_FIGMA_BUILD_DEADLINE_MS: "8",
        }),
      );
      // 8 ms deadline fires before the never-resolving build.
      expect(result.status).toBe(504);
    } finally {
      spy.mockRestore();
    }
  });

  // Through the production reader, never a copy of its formula (AGENTS.md §7). A delay no timer can
  // hold is invalid like any other, because setTimeout would fire it at once (PR #3452 review).
  it.each([
    { value: "0", label: "zero" },
    { value: "-1", label: "negative" },
    { value: "abc", label: "non-numeric" },
    { value: String(2 ** 31), label: "beyond a timer" },
  ])("invalid value ($label) falls back to default 600 000", ({ value }) => {
    expect(figmaBuildDeadlineMsFromEnv({ KEIKO_FIGMA_BUILD_DEADLINE_MS: value })).toBe(600_000);
  });

  it("accepts the largest delay a timer can hold", () => {
    expect(
      figmaBuildDeadlineMsFromEnv({ KEIKO_FIGMA_BUILD_DEADLINE_MS: String(2 ** 31 - 1) }),
    ).toBe(2 ** 31 - 1);
  });
});

describe("env var parsing — KEIKO_FIGMA_REQUEST_TIMEOUT_MS", () => {
  it.each([
    { value: "8", expected: 8 },
    { value: "0", expected: 60_000 },
    { value: "-1", expected: 60_000 },
    { value: "abc", expected: 60_000 },
    { value: undefined, expected: 60_000 },
    { value: String(2 ** 31 - 1), expected: 2 ** 31 - 1 },
    { value: String(2 ** 31), expected: 60_000 },
  ])("value=$value → effective $expected", ({ value, expected }) => {
    expect(
      figmaRequestTimeoutMsFromEnv(
        value === undefined ? {} : { KEIKO_FIGMA_REQUEST_TIMEOUT_MS: value },
      ),
    ).toBe(expected);
  });
});

describe("env var parsing — KEIKO_FIGMA_* scoped pagination limits", () => {
  it("clamps extreme positive overrides to hard safety ceilings", () => {
    expect(
      figmaPaginationFromEnv({
        KEIKO_FIGMA_PAGE_DEPTH: "999",
        KEIKO_FIGMA_MAX_NODES_PER_SCREEN: "999999",
        KEIKO_FIGMA_MAX_FETCHES_PER_SCREEN: "999999",
        KEIKO_FIGMA_MAX_SCREENS_DEEP: "999999",
        KEIKO_FIGMA_FETCH_CONCURRENCY: "999",
      }),
    ).toEqual(SCOPED_PAGINATION_LIMIT_CEILINGS);
  });
});

// ─── In-flight coalescing ─────────────────────────────────────────────────────

describe("POST /api/figma/snapshots — in-flight coalescing", () => {
  it("two concurrent POSTs for the same scope yield ONE build invocation and the same runId", async () => {
    await recordConsent(evidenceDir);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    let buildCallCount = 0;
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockImplementation(async (boardLink, deps) => {
      buildCallCount += 1;
      spy.mockRestore();
      // Delegate to the real build with injected fake transports.
      return orchModule.governedSnapshotBuild(boardLink, {
        ...deps,
        httpPort: fakeHttpPort,
        renderPort: fakeRenderPort,
      });
    });

    const sharedMap = makeInFlightMap();
    const handlerDeps = makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN });

    const [r1, r2] = await Promise.all([
      handleFigmaTriggerSnapshot(makeCtx(triggerBody()), handlerDeps, sharedMap),
      handleFigmaTriggerSnapshot(makeCtx(triggerBody()), handlerDeps, sharedMap),
    ]);

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);

    // governedSnapshotBuild was called exactly once.
    expect(buildCallCount).toBe(1);

    // Both responses carry the same runId.
    const b1 = r1.body as { runId: string };
    const b2 = r2.body as { runId: string };
    expect(b1.runId).toBe(b2.runId);

    const events = sink.events.filter(({ op }) => op === "figma.snapshot.captured");
    expect(events).toHaveLength(1);
    const event = events[0];
    if (event === undefined) throw new Error("expected a snapshot capture event");
    expect(
      expectActivityLogProof("figma.snapshot.captured.line", formatActivityLogProofLine(event)),
    ).toMatchObject({ renderedCount: 1, skippedCount: 0, scopeCapped: false });
  });

  it("records the deep reads a Retry-After held back on the capture line and still stores the capture", async () => {
    await recordConsent(evidenceDir);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockImplementation(async (boardLink, deps) => {
      spy.mockRestore();
      const result = await orchModule.governedSnapshotBuild(boardLink, {
        ...deps,
        httpPort: fakeHttpPort,
        renderPort: fakeRenderPort,
      });
      return { ...result, rateLimitDeferredCount: 2 };
    });

    const response = await handleFigmaTriggerSnapshot(
      makeCtx(triggerBody()),
      makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
      makeInFlightMap(),
    );

    expect(response.status).toBe(201);
    const event = sink.events.find(({ op }) => op === "figma.snapshot.captured");
    if (event === undefined) throw new Error("expected a snapshot capture event");
    expect(
      expectActivityLogProof("figma.snapshot.captured.line", formatActivityLogProofLine(event)),
    ).toMatchObject({ rateLimitDeferredCount: 2, renderedCount: 1 });
  });

  it("keeps an unpinned waiter separate from a pinned waiter and from another evidence store", async () => {
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const build = vi.spyOn(orchModule, "governedSnapshotBuild").mockImplementation(async () => {
      await gate;
      throw new FigmaConnectorError("FIGMA_RATE_LIMITED");
    });
    const sharedMap = makeInFlightMap();
    const deps = makeDeps(evidenceDir);
    const waiters = [
      handleFigmaTriggerSnapshot(makeCtx(triggerBody()), deps, sharedMap),
      handleFigmaTriggerSnapshot(makeCtx(triggerBody({ version: "latest" })), deps, sharedMap),
      handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(join(evidenceDir, "other-store")),
        sharedMap,
      ),
    ];

    try {
      await vi.waitFor(() => {
        expect(build).toHaveBeenCalledTimes(3);
      });
      release();
      expect((await Promise.all(waiters)).map(({ status }) => status)).toEqual([429, 429, 429]);
    } finally {
      release();
      build.mockRestore();
    }
  });

  it("detaches a disconnected response while a second waiter receives the shared result", async () => {
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const build = vi.spyOn(orchModule, "governedSnapshotBuild").mockImplementation(async () => {
      await gate;
      throw new FigmaConnectorError("FIGMA_RATE_LIMITED");
    });
    const sharedMap = makeInFlightMap();
    const deps = makeDeps(evidenceDir);
    const firstCtx = makeCtx(triggerBody());
    const first = handleFigmaTriggerSnapshot(firstCtx, deps, sharedMap);
    const second = handleFigmaTriggerSnapshot(makeCtx(triggerBody()), deps, sharedMap);

    try {
      await vi.waitFor(() => {
        expect(firstCtx.res.listenerCount("close")).toBeGreaterThan(0);
      });
      firstCtx.res.emit("close");
      await expect(first).resolves.toMatchObject({ status: 504 });
      release();
      await expect(second).resolves.toMatchObject({ status: 429 });
      expect(build).toHaveBeenCalledTimes(1);
    } finally {
      release();
      build.mockRestore();
    }
  });

  it("does not coalesce an explicit re-snapshot with an in-flight first snapshot", async () => {
    await recordConsent(evidenceDir);

    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const actualBuild = orchModule.governedSnapshotBuild;
    const operations: boolean[] = [];
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockImplementation(async (boardLink, deps, isResnapshot = false) => {
      operations.push(isResnapshot);
      return actualBuild(
        boardLink,
        {
          ...deps,
          httpPort: fakeHttpPort,
          renderPort: fakeRenderPort,
        },
        isResnapshot,
      );
    });

    try {
      const sharedMap = makeInFlightMap();
      const handlerDeps = makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN });

      const [initial, resnapshot] = await Promise.all([
        handleFigmaTriggerSnapshot(makeCtx(triggerBody()), handlerDeps, sharedMap),
        handleFigmaTriggerSnapshot(
          makeCtx(triggerBody({ isResnapshot: true })),
          handlerDeps,
          sharedMap,
        ),
      ]);

      expect(initial.status).toBe(201);
      expect(resnapshot.status).toBe(201);
      expect(operations).toHaveLength(2);
      expect(operations).toEqual(expect.arrayContaining([false, true]));

      const initialBody = initial.body as { runId: string };
      const resnapshotBody = resnapshot.body as { runId: string };
      expect(initialBody.runId).not.toBe(resnapshotBody.runId);
    } finally {
      spy.mockRestore();
    }
  });
});

// ─── Capture stops (Activity Log) and captures retained for a retry ───────────

function captureFailedEvents(
  sink: ReturnType<typeof createBufferedServerLogSink>,
): ReturnType<typeof createBufferedServerLogSink>["events"] {
  return sink.events.filter(({ op }) => op === "figma.snapshot.capture-failed");
}

// A build that waits for the test to release it, then runs the real build on the fake transports.
async function gatedRealBuild(): Promise<{
  readonly release: () => void;
  readonly calls: () => number;
  readonly restore: () => void;
}> {
  const orchModule = await import("./figmaSnapshotOrchestration.js");
  const actualBuild = orchModule.governedSnapshotBuild;
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const spy = vi
    .spyOn(orchModule, "governedSnapshotBuild")
    .mockImplementation(async (boardLink, deps, isResnapshot = false) => {
      calls += 1;
      await gate;
      return actualBuild(
        boardLink,
        { ...deps, httpPort: fakeHttpPort, renderPort: fakeRenderPort },
        isResnapshot,
      );
    });
  return {
    release: (): void => {
      release();
    },
    calls: (): number => calls,
    restore: (): void => {
      release();
      spy.mockRestore();
    },
  };
}

// Sends one request, closes it before the build settles and waits for the build to store its run.
async function captureAfterClosedRequest(
  sharedMap: ReturnType<typeof makeInFlightMap>,
  build: Awaited<ReturnType<typeof gatedRealBuild>>,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const deps = makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN });
  const ctx = makeCtx(triggerBody(overrides));
  const pending = handleFigmaTriggerSnapshot(ctx, deps, sharedMap);
  await vi.waitFor(() => {
    expect(ctx.res.listenerCount("close")).toBeGreaterThan(0);
  });
  ctx.res.emit("close");
  await expect(pending).resolves.toMatchObject({ status: 504 });
  build.release();
  const store = createNodeFigmaSnapshotStore(evidenceDir);
  await vi.waitFor(() => {
    expect(store.listRecent(10).length).toBeGreaterThan(0);
  });
  const [runId] = store.listRecent(10);
  if (runId === undefined) throw new Error("expected a stored capture");
  return runId;
}

describe("POST /api/figma/snapshots — capture stops and retained captures", () => {
  it("records a coded build stop under the request correlation", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockRejectedValueOnce(new FigmaConnectorError("FIGMA_RATE_LIMITED"));

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody(), { correlationId: "corr-figma-rate" }),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
      );
      expect(result.status).toBe(429);
      const events = captureFailedEvents(sink);
      expect(events).toHaveLength(1);
      const event = events[0];
      if (event === undefined) throw new Error("expected a capture stop event");
      expect(event).toMatchObject({
        level: "warn",
        correlationId: "corr-figma-rate",
        errorKind: "rate-limited",
      });
      expect(
        expectActivityLogProof(
          "figma.snapshot.capture-failed.line",
          formatActivityLogProofLine(event),
        ),
      ).toMatchObject({ code: "FIGMA_RATE_LIMITED", stage: "build", resnapshot: false });
    } finally {
      spy.mockRestore();
    }
  });

  it("records an unexpected build error as an internal stop of a re-snapshot", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockRejectedValueOnce(new TypeError("render parse failed"));

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody({ isResnapshot: true })),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
      );
      expect(result.status).toBe(500);
      const [event] = captureFailedEvents(sink);
      expect(event).toMatchObject({
        errorKind: "internal",
        correlationId: "unknown-correlation-id",
      });
      expect(event?.extra).toMatchObject({
        code: "FIGMA_INTERNAL",
        stage: "build",
        resnapshot: true,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("records a request that reached its deadline as a timeout of that request", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    spy.mockImplementationOnce((): Promise<never> => new Promise(() => undefined));

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN, KEIKO_FIGMA_BUILD_DEADLINE_MS: "1" }),
      );
      expect(result.status).toBe(504);
      const events = captureFailedEvents(sink);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ errorKind: "timeout" });
      expect(events[0]?.extra).toMatchObject({ code: "FIGMA_BUILD_TIMEOUT", stage: "deadline" });
    } finally {
      spy.mockRestore();
    }
  });

  it("records a closed request apart from a deadline", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const build = await gatedRealBuild();
    await recordConsent(evidenceDir);

    try {
      await captureAfterClosedRequest(makeInFlightMap(), build);
      const events = captureFailedEvents(sink);
      expect(events).toHaveLength(1);
      expect(events[0]?.extra).toMatchObject({
        code: "FIGMA_BUILD_TIMEOUT",
        stage: "client-closed",
      });
    } finally {
      build.restore();
    }
  });

  it("hands a capture no request received to the retry, once, without importing again", async () => {
    await recordConsent(evidenceDir);
    const build = await gatedRealBuild();
    const sharedMap = makeInFlightMap();
    const deps = makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN });

    try {
      const storedRunId = await captureAfterClosedRequest(sharedMap, build);
      await vi.waitFor(() => {
        expect(sharedMap.size).toBe(1);
      });
      const retry = await handleFigmaTriggerSnapshot(makeCtx(triggerBody()), deps, sharedMap);
      expect(retry.status).toBe(201);
      expect((retry.body as { runId: string }).runId).toBe(storedRunId);
      expect(build.calls()).toBe(1);
      // The retry received it, so the next submit of the same link imports the scope again.
      expect(sharedMap.size).toBe(0);
      const next = await handleFigmaTriggerSnapshot(makeCtx(triggerBody()), deps, sharedMap);
      expect(next.status).toBe(201);
      expect((next.body as { runId: string }).runId).not.toBe(storedRunId);
      expect(build.calls()).toBe(2);
    } finally {
      build.restore();
    }
  });

  it("does not keep a capture its own request received", async () => {
    await recordConsent(evidenceDir);
    const build = await gatedRealBuild();
    build.release();
    const sharedMap = makeInFlightMap();

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
        sharedMap,
      );
      expect(result.status).toBe(201);
      expect(sharedMap.size).toBe(0);
    } finally {
      build.restore();
    }
  });

  it("captures afresh when the retained capture was deleted meanwhile", async () => {
    await recordConsent(evidenceDir);
    const build = await gatedRealBuild();
    const sharedMap = makeInFlightMap();

    try {
      const storedRunId = await captureAfterClosedRequest(sharedMap, build);
      await vi.waitFor(() => {
        expect(sharedMap.size).toBe(1);
      });
      createNodeFigmaSnapshotStore(evidenceDir).deleteSnapshot(storedRunId);
      const retry = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
        sharedMap,
      );
      expect(retry.status).toBe(201);
      expect((retry.body as { runId: string }).runId).not.toBe(storedRunId);
      expect(build.calls()).toBe(2);
    } finally {
      build.restore();
    }
  });

  it("captures afresh, and records why, when a retained capture lost an image side file (#4464)", async () => {
    await recordConsent(evidenceDir);
    const build = await gatedRealBuild();
    const sharedMap = makeInFlightMap();
    const diagnostics: ServerDiagnosticRecord[] = [];

    try {
      const storedRunId = await captureAfterClosedRequest(sharedMap, build);
      await vi.waitFor(() => {
        expect(sharedMap.size).toBe(1);
      });
      const sideFiles = (readdirSync(evidenceDir, { recursive: true }) as string[])
        .filter((entry) => entry.includes(storedRunId) && !entry.endsWith(".json"))
        .map((entry) => join(evidenceDir, entry))
        .filter((entry) => statSync(entry).isFile());
      expect(sideFiles.length).toBeGreaterThan(0);
      for (const file of sideFiles) rmSync(file);
      // The record itself still exists, so a metadata-only check would hand it off.
      expect(createNodeFigmaSnapshotStore(evidenceDir).loadMetadata(storedRunId)).toBeDefined();

      const retry = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody(), { correlationId: "corr-retained-verify" }),
        {
          ...makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
          diagnostics: { record: (record) => diagnostics.push(record) },
        },
        sharedMap,
      );
      expect(retry.status).toBe(201);
      expect((retry.body as { runId: string }).runId).not.toBe(storedRunId);
      expect(build.calls()).toBe(2);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({
        correlationId: "corr-retained-verify",
        source: "figmaSnapshotRoutes.logFigmaInternal.retained.verify",
        errorClass: "EvidenceReadError",
      });
    } finally {
      build.restore();
    }
  });

  it("never keeps an explicit re-snapshot for a retry", async () => {
    await recordConsent(evidenceDir);
    const build = await gatedRealBuild();
    const sharedMap = makeInFlightMap();

    try {
      await captureAfterClosedRequest(sharedMap, build, { isResnapshot: true });
      await vi.waitFor(() => {
        expect(sharedMap.size).toBe(0);
      });
      const retry = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody({ isResnapshot: true })),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
        sharedMap,
      );
      expect(retry.status).toBe(201);
      expect(build.calls()).toBe(2);
    } finally {
      build.restore();
    }
  });

  it("clears the retention timer when the retry receives the capture", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await recordConsent(evidenceDir);
    const build = await gatedRealBuild();
    const sharedMap = makeInFlightMap();

    try {
      await captureAfterClosedRequest(sharedMap, build);
      await vi.waitFor(() => {
        expect(sharedMap.size).toBe(1);
      });
      const timersWhileRetained = vi.getTimerCount();
      const retry = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
        sharedMap,
      );
      expect(retry.status).toBe(201);
      expect(vi.getTimerCount()).toBe(timersWhileRetained - 1);
    } finally {
      build.restore();
      vi.useRealTimers();
    }
  });

  it("lets a retained capture expire after the retention period", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await recordConsent(evidenceDir);
    const build = await gatedRealBuild();
    const sharedMap = makeInFlightMap();

    try {
      await captureAfterClosedRequest(sharedMap, build);
      await vi.waitFor(() => {
        expect(sharedMap.size).toBe(1);
      });
      // vi.waitFor advances the fake clock by its poll interval, so the bound keeps a margin.
      vi.advanceTimersByTime(COMPLETED_CAPTURE_RETENTION_MS - 60_000);
      expect(sharedMap.size).toBe(1);
      vi.advanceTimersByTime(60_000);
      expect(sharedMap.size).toBe(0);
    } finally {
      build.restore();
      vi.useRealTimers();
    }
  });
});

// ─── DELETE /api/figma/token — happy-path envelope ────────────────────────────

describe("DELETE /api/figma/token", () => {
  it("returns 200 with FIGMA_TOKEN_REVOKED_OK when no vault token is stored", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/figma/token`, {
      method: "DELETE",
      headers: csrfHeaders(),
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("FIGMA_TOKEN_REVOKED_OK");
    expect(typeof body.message).toBe("string");

    // #760 audit: the revoke handler must record an observed connector action through
    // observeFigmaRevoke under the canonical deriveFigmaScopeRef("vault","token") ledger. Commenting
    // out that call (or its inner store.revoke) leaves no audit entry, failing this assertion. We
    // read the SAME evidenceDir the handler was given (the server harness wires it via makeDeps).
    const audit = loadFigmaConnectorAudit(deriveFigmaScopeRef("vault", "token"), evidenceDir);
    expect(audit?.auditLog.at(-1)).toMatchObject({ action: "revoke", outcome: "ok" });
  });

  it("returns 503 FIGMA_NO_EVIDENCE_DIR when evidenceDir is undefined", () => {
    // Direct-handler call mirroring the GET 503 guard test. The revoke 503 guard
    // (figmaSnapshotRoutes.ts) fires before any vault access; the only prior DELETE test
    // always wires a real evidenceDir, so a mutant deleting/inverting this guard would survive.
    const deps: UiHandlerDeps = { ...makeDeps(""), evidenceDir: undefined };
    const result = handleFigmaRevokeToken(makeGetCtx(""), deps);
    expect(result.status).toBe(503);
    const body = result.body as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_NO_EVIDENCE_DIR");
  });
});

// ─── Persist failure → 500 ────────────────────────────────────────────────────

describe("POST /api/figma/snapshots — persist failure", () => {
  it("returns 500 FIGMA_INTERNAL when the evidence store record call throws", async () => {
    await recordConsent(evidenceDir);

    // Make governedSnapshotBuild succeed but createNodeFigmaSnapshotStore.record throw.
    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const orchSpy = vi.spyOn(orchModule, "governedSnapshotBuild");
    orchSpy.mockImplementationOnce(async (boardLink, deps) => {
      orchSpy.mockRestore();
      return orchModule.governedSnapshotBuild(boardLink, {
        ...deps,
        httpPort: fakeHttpPort,
        renderPort: fakeRenderPort,
      });
    });

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const storeSpy = vi.spyOn(evidenceModule, "createNodeFigmaSnapshotStore");
    storeSpy.mockReturnValueOnce({
      record: (): void => {
        throw new Error("disk full");
      },
      load: (): undefined => undefined,
      loadMetadata: (): undefined => undefined,
    } as unknown as ReturnType<typeof evidenceModule.createNodeFigmaSnapshotStore>);

    try {
      const result = await handleFigmaTriggerSnapshot(
        makeCtx(triggerBody()),
        makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN }),
      );
      expect(result.status).toBe(500);
      const errorBody = result.body as { error: { code: string } };
      expect(errorBody.error.code).toBe("FIGMA_INTERNAL");
      const audit = loadFigmaConnectorAudit(deriveFigmaScopeRef("KEY123", "0:1"), evidenceDir);
      const snapshotEntries = (audit?.auditLog ?? []).filter(
        (entry) => entry.action === "snapshot",
      );
      expect(snapshotEntries).toHaveLength(1);
      expect(snapshotEntries[0]).toMatchObject({
        action: "snapshot",
        outcome: "error",
        errorCode: "FIGMA_INTERNAL",
      });
    } finally {
      orchSpy.mockRestore();
      storeSpy.mockRestore();
    }
  });
});

// ─── GET /api/figma/snapshots/:runId — handleFigmaLoadSnapshot (GAP 1) ────────
//
// The load handler has ZERO prior test coverage. Every branch is exercised here.
// All tests call the handler directly (no HTTP) so the full branch logic runs
// without the server layer adding noise.

// Helper: build a RouteContext suitable for GET /:runId (params.runId is the key variable).
function makeGetCtx(runId: string): RouteContext {
  const reqStream = Readable.from([]);
  const fakeReq = Object.assign(reqStream, {
    headers: {},
    once: (_event: string, _listener: () => void): unknown => fakeReq,
  }) as unknown as IncomingMessage;
  return {
    correlationId: undefined,
    req: fakeReq,
    res: {} as RouteContext["res"],
    params: { runId },
    url: new URL(`http://127.0.0.1/api/figma/snapshots/${encodeURIComponent(runId)}`),
  };
}

function makePatchSnapshotCtx(runId: string, body: Record<string, unknown>): RouteContext {
  const reqStream = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]);
  const fakeReq = Object.assign(reqStream, {
    headers: { "content-type": "application/json" },
    once: (_event: string, _listener: () => void): unknown => fakeReq,
  }) as unknown as IncomingMessage;
  return {
    correlationId: undefined,
    req: fakeReq,
    res: {} as RouteContext["res"],
    params: { runId },
    url: new URL(`http://127.0.0.1/api/figma/snapshots/${encodeURIComponent(runId)}`),
  };
}

function makeScreenJsonCtx(runId: string, screenId: string): RouteContext {
  const reqStream = Readable.from([]);
  const fakeReq = Object.assign(reqStream, {
    headers: {},
    once: (_event: string, _listener: () => void): unknown => fakeReq,
  }) as unknown as IncomingMessage;
  return {
    correlationId: undefined,
    req: fakeReq,
    res: {} as RouteContext["res"],
    params: { runId: encodeURIComponent(runId), screenId: encodeURIComponent(screenId) },
    url: new URL(
      `http://127.0.0.1/api/figma/snapshots/${encodeURIComponent(
        runId,
      )}/screens/${encodeURIComponent(screenId)}/json`,
    ),
  };
}

function makeListCtx(query = ""): RouteContext {
  const reqStream = Readable.from([]);
  const fakeReq = Object.assign(reqStream, {
    headers: {},
    once: (_event: string, _listener: () => void): unknown => fakeReq,
  }) as unknown as IncomingMessage;
  return {
    correlationId: undefined,
    req: fakeReq,
    res: {} as RouteContext["res"],
    params: {},
    url: new URL(`http://127.0.0.1/api/figma/snapshots${query}`),
  };
}

function seedSnapshotRecord(
  dir: string,
  runId: string,
  fetchedAt: string,
  provenance: { readonly fileKey: string; readonly nodeId: string },
): void {
  const store = createNodeFigmaSnapshotStore(dir);
  store.record({
    runId,
    provenance: { ...provenance, version: undefined, fetchedAt },
    integrityHash: "placeholder",
    screens: [
      {
        screenId: `${runId}-screen-1`,
        irJson: { name: `Screen ${runId}`, root: { interactionHint: "input", children: [] } },
        integrityHash: "placeholder",
        image: { mimeType: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
      },
    ],
    skippedScreens: [],
  });
}

describe("GET /api/figma/snapshots/:runId — handleFigmaLoadSnapshot", () => {
  it("503 FIGMA_NO_EVIDENCE_DIR when evidenceDir is undefined", () => {
    // Arrange: deps with no evidence dir configured.
    const deps: UiHandlerDeps = { ...makeDeps(""), evidenceDir: undefined };
    const ctx = makeGetCtx("fs-00000000-0000-0000-0000-000000000001");

    // Act
    const result = handleFigmaLoadSnapshot(ctx, deps);

    // Assert
    expect(result.status).toBe(503);
    const body = result.body as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_NO_EVIDENCE_DIR");
  });

  it("400 FIGMA_SNAPSHOT_NOT_FOUND when params.runId is empty string", () => {
    // Arrange: valid evidenceDir but empty runId in params.
    const deps = makeDeps(evidenceDir, {});
    const ctx = makeGetCtx("");

    // Act
    const result = handleFigmaLoadSnapshot(ctx, deps);

    // Assert: the 400 branch fires before any store access.
    expect(result.status).toBe(400);
    const body = result.body as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_SNAPSHOT_NOT_FOUND");
  });

  it("404 FIGMA_SNAPSHOT_NOT_FOUND for a runId that was never stored", () => {
    // Arrange: a valid evidenceDir but no snapshot has been persisted for this runId.
    const deps = makeDeps(evidenceDir, {});
    const ctx = makeGetCtx("fs-00000000-0000-0000-0000-000000000099");

    // Act
    const result = handleFigmaLoadSnapshot(ctx, deps);

    // Assert: store.load returns undefined → 404.
    expect(result.status).toBe(404);
    const body = result.body as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_SNAPSHOT_NOT_FOUND");
  });

  it("500 FIGMA_INTERNAL when store.loadMetadata throws", async () => {
    // Arrange: spy on the store factory to make loadMetadata() throw a corrupt-data error.
    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const storeSpy = vi.spyOn(evidenceModule, "createNodeFigmaSnapshotStore");
    storeSpy.mockReturnValueOnce({
      record: (): void => undefined,
      load: (): never => {
        throw new Error("corrupt snapshot file");
      },
      loadMetadata: (): never => {
        throw new Error("corrupt snapshot file");
      },
    } as unknown as ReturnType<typeof evidenceModule.createNodeFigmaSnapshotStore>);

    try {
      const deps = makeDeps(evidenceDir, {});
      const ctx = makeGetCtx("fs-00000000-0000-0000-0000-000000000002");

      // Act
      const result = handleFigmaLoadSnapshot(ctx, deps);

      // Assert: thrown error from store.load → 500 FIGMA_INTERNAL.
      expect(result.status).toBe(500);
      const body = result.body as { error: { code: string } };
      expect(body.error.code).toBe("FIGMA_INTERNAL");
    } finally {
      storeSpy.mockRestore();
    }
  });

  it("200 with matching runId, fileKey, nodeId, integrityHash after a real end-to-end build and persist", async () => {
    // Arrange: drive a real build through fake transports to produce a persisted record,
    // then call the load handler and assert the projected summary matches.
    await recordConsent(evidenceDir);

    const orchModule = await import("./figmaSnapshotOrchestration.js");
    const spy = vi.spyOn(orchModule, "governedSnapshotBuild");
    const coverage = {
      screenCount: 1,
      screensDeepFetched: 1,
      screensTruncated: 1,
      nodeCount: 2,
      fetchCount: 1,
      capped: true,
    };
    spy.mockImplementation(async (boardLink, deps) => {
      spy.mockRestore();
      const result = await orchModule.governedSnapshotBuild(boardLink, {
        ...deps,
        httpPort: fakeHttpPort,
        renderPort: fakeRenderPort,
      });
      return { ...result, coverage };
    });

    const handlerDeps = makeDeps(evidenceDir, { FIGMA_ACCESS_TOKEN: TOKEN });

    // Trigger a snapshot build (POST) to persist a record and capture the runId.
    const postResult = await handleFigmaTriggerSnapshot(makeCtx(triggerBody()), handlerDeps);
    expect(postResult.status).toBe(201);
    const postBody = postResult.body as FigmaSnapshotSummary;
    expect(postBody.coverage).toEqual(coverage);
    expect(postBody.reductionHint).toContain("1 partially captured (deep content bounded)");
    expect(postBody.reductionHint).toContain("scope coverage limited");
    const persistedRunId = postBody.runId;
    expect(typeof persistedRunId).toBe("string");
    expect(persistedRunId.startsWith("fs-")).toBe(true);

    // #760 observability: a freshly-built snapshot (POST 201) must carry a numeric `metrics` object.
    // A mutant dropping the `...(metrics !== undefined ? { metrics } : {})` spread in recordToSummary
    // would leave metrics undefined and fail here. Each pinned field is typed as a number, and the
    // serialised metrics must never leak a PAT (`figd_`) or a figma.com URL (governance pin #760).
    const postMetrics = postBody.metrics;
    expect(postMetrics).toBeDefined();
    expect(typeof postMetrics?.screenCount).toBe("number");
    expect(typeof postMetrics?.renderCount).toBe("number");
    expect(typeof postMetrics?.designTokenCount).toBe("number");
    expect(typeof postMetrics?.augmentation.modelAugmentedShare).toBe("number");
    expect(JSON.stringify(postMetrics)).not.toMatch(/figd_|figma\.com/);

    // Act: load the same record via the GET handler.
    const ctx = makeGetCtx(persistedRunId);
    const loadResult = handleFigmaLoadSnapshot(ctx, handlerDeps);

    // Assert: 200, identity fields round-trip correctly.
    // This exercises the 200-branch of handleFigmaLoadSnapshot and proves the
    // store.load → recordToSummary chain — a mutation of the 200-branch (e.g. returning
    // 404 unconditionally) would fail this assertion.
    expect(loadResult.status).toBe(200);
    const summary = loadResult.body as FigmaSnapshotSummary;

    expect(summary.runId).toBe(persistedRunId);
    expect(summary.fileKey).toBe("KEY123");
    expect(summary.nodeId).toBe("0:1");
    expect(typeof summary.integrityHash).toBe("string");
    expect(summary.integrityHash.length).toBeGreaterThan(0);

    // screenCount + skippedCount must account for all detected nodes (0 orphaned totals).
    // Exact count depends on render success rate — we only assert the shape is present.
    expect(typeof summary.screenCount).toBe("number");
    expect(typeof summary.skippedCount).toBe("number");
    expect(summary.reductionHint).toBe(postBody.reductionHint);
    expect(summary.coverage).toEqual(coverage);
    expect(summary.metrics).toEqual(postMetrics);
    expect(handleFigmaListSnapshots(makeListCtx(), handlerDeps).body).toMatchObject({
      snapshots: [{ runId: persistedRunId, coverage, reductionHint: postBody.reductionHint }],
    });

    // The projected screens array has the correct element shape (structural smoke check).
    expect(Array.isArray(summary.screens)).toBe(true);
    for (const screen of summary.screens) {
      expect(typeof screen.screenId).toBe("string");
      expect(typeof screen.name).toBe("string");
      expect(typeof screen.irSummary).toBe("string");
      expect(typeof screen.imageSha256).toBe("string");
      expect(typeof screen.imageByteLength).toBe("number");
    }
  });
});

describe("PATCH /api/figma/snapshots/:runId — handleFigmaUpdateSnapshotMetadata", () => {
  it("stores a display name outside the immutable record and projects it through GET and list", async () => {
    const runId = "fs-00000000-0000-0000-0000-000000000301";
    seedSnapshotRecord(evidenceDir, runId, "2026-06-17T10:00:00.000Z", {
      fileKey: "file-key",
      nodeId: "0:1",
    });

    const patchResult = await handleFigmaUpdateSnapshotMetadata(
      makePatchSnapshotCtx(runId, { displayName: "Release baseline" }),
      makeDeps(evidenceDir, {}),
    );

    expect(patchResult.status).toBe(200);
    const patched = patchResult.body as FigmaSnapshotSummary;
    expect(patched.displayName).toBe("Release baseline");
    expect(patched.management.displayName).toBe("Release baseline");
    expect(patched.management.updatedAt).toMatch(/^20/u);

    const loadResult = handleFigmaLoadSnapshot(makeGetCtx(runId), makeDeps(evidenceDir, {}));
    expect(loadResult.status).toBe(200);
    const loaded = loadResult.body as FigmaSnapshotSummary;
    expect(loaded.displayName).toBe("Release baseline");

    const listResult = handleFigmaListSnapshots(makeListCtx(), makeDeps(evidenceDir, {}));
    expect(listResult.status).toBe(200);
    const list = listResult.body as {
      snapshots: { runId: string; displayName?: string; management: { displayName?: string } }[];
    };
    const entry = list.snapshots.find((snapshot) => snapshot.runId === runId);
    expect(entry).toBeDefined();
    expect(entry?.displayName).toBe("Release baseline");
    expect(entry?.management.displayName).toBe("Release baseline");
  });

  it("accepts a display name containing a supplementary-plane character (not a control character)", async () => {
    // "😀" (U+1F600) is a 2-UTF-16-code-unit surrogate pair; the control-character scan must keep
    // treating it as ordinary text (codes <= 0x1f or === 0x7f), not reject it as invalid metadata.
    const runId = "fs-00000000-0000-0000-0000-000000000303";
    seedSnapshotRecord(evidenceDir, runId, "2026-06-17T10:00:00.000Z", {
      fileKey: "file-key",
      nodeId: "0:1",
    });

    const patchResult = await handleFigmaUpdateSnapshotMetadata(
      makePatchSnapshotCtx(runId, { displayName: "Release 😀 baseline" }),
      makeDeps(evidenceDir, {}),
    );

    expect(patchResult.status).toBe(200);
    const patched = patchResult.body as FigmaSnapshotSummary;
    expect(patched.displayName).toBe("Release 😀 baseline");
  });

  it("rejects invalid display names with FIGMA_BAD_METADATA", async () => {
    const runId = "fs-00000000-0000-0000-0000-000000000302";
    seedSnapshotRecord(evidenceDir, runId, "2026-06-17T10:00:00.000Z", {
      fileKey: "file-key",
      nodeId: "0:1",
    });

    const result = await handleFigmaUpdateSnapshotMetadata(
      makePatchSnapshotCtx(runId, { displayName: "x".repeat(121) }),
      makeDeps(evidenceDir, {}),
    );

    expect(result.status).toBe(400);
    expect((result.body as { error: { code: string } }).error.code).toBe("FIGMA_BAD_METADATA");
  });

  it("returns 404 when renaming a missing snapshot", async () => {
    const result = await handleFigmaUpdateSnapshotMetadata(
      makePatchSnapshotCtx("fs-00000000-0000-0000-0000-000000000399", {
        displayName: "Missing",
      }),
      makeDeps(evidenceDir, {}),
    );

    expect(result.status).toBe(404);
    expect((result.body as { error: { code: string } }).error.code).toBe(
      "FIGMA_SNAPSHOT_NOT_FOUND",
    );
  });
});

describe("DELETE /api/figma/snapshots/:runId — handleFigmaDeleteSnapshot", () => {
  it("deletes a stored snapshot and removes it from subsequent loads/lists", () => {
    const runId = "fs-00000000-0000-0000-0000-000000000401";
    seedSnapshotRecord(evidenceDir, runId, "2026-06-17T10:00:00.000Z", {
      fileKey: "file-key",
      nodeId: "0:1",
    });
    const store = createNodeFigmaSnapshotStore(evidenceDir);
    store.updateUserMetadata(runId, {
      displayName: "Delete me",
      updatedAt: "2026-06-19T10:00:00.000Z",
    });

    const result = handleFigmaDeleteSnapshot(makeGetCtx(runId), makeDeps(evidenceDir, {}));

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      runId,
      deleted: true,
      sideFileDirDeleted: true,
      metadataDeleted: true,
    });
    expect(handleFigmaLoadSnapshot(makeGetCtx(runId), makeDeps(evidenceDir, {})).status).toBe(404);
    const listResult = handleFigmaListSnapshots(makeListCtx(), makeDeps(evidenceDir, {}));
    expect(listResult.status).toBe(200);
    expect((listResult.body as { snapshots: { runId: string }[] }).snapshots).toEqual([]);
  });

  it("allows explicit cleanup of an unreadable snapshot", () => {
    const runId = "fs-00000000-0000-0000-0000-000000000402";
    seedSnapshotRecord(evidenceDir, runId, "2026-06-17T10:00:00.000Z", {
      fileKey: "file-key",
      nodeId: "0:1",
    });
    const store = createNodeFigmaSnapshotStore(evidenceDir);
    writeFileSync(store.location(runId), "{");
    expect(handleFigmaDeleteSnapshot(makeGetCtx(runId), makeDeps(evidenceDir, {}))).toMatchObject({
      status: 200,
      body: { deleted: true, sideFileDirDeleted: true },
    });
    expect(store.loadMetadata(runId)).toBeUndefined();
  });

  it("returns 404 when deleting a missing snapshot", () => {
    const result = handleFigmaDeleteSnapshot(
      makeGetCtx("fs-00000000-0000-0000-0000-000000000499"),
      makeDeps(evidenceDir, {}),
    );

    expect(result.status).toBe(404);
    expect((result.body as { error: { code: string } }).error.code).toBe(
      "FIGMA_SNAPSHOT_NOT_FOUND",
    );
  });
});

describe("GET /api/figma/snapshots/:runId/screens/:screenId/json", () => {
  it("returns scoped Screen-IR JSON for one rendered screen", () => {
    const runId = "fs-00000000-0000-0000-0000-000000000201";
    const screenId = "1:109249";
    const store = createNodeFigmaSnapshotStore(evidenceDir);
    store.record({
      runId,
      provenance: {
        fileKey: "file-key",
        nodeId: "0:1",
        version: undefined,
        fetchedAt: "2026-06-17T10:00:00.000Z",
      },
      integrityHash: "placeholder",
      screens: [
        {
          screenId,
          irJson: {
            id: screenId,
            name: "Bedarfsermittlung",
            root: {
              id: "root-node",
              interactionHint: "container",
              children: [{ id: "continue-btn", interactionHint: "button", text: "Weiter" }],
            },
          },
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
        },
        {
          screenId: "2:2",
          irJson: { id: "2:2", name: "Other", root: { id: "other-root", children: [] } },
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
        },
      ],
      skippedScreens: [],
      links: [{ sourceNodeId: "continue-btn", trigger: "ON_CLICK", targetNodeId: "other-root" }],
    });
    const deps = makeDeps(evidenceDir, {});
    const ctx = makeScreenJsonCtx(runId, screenId);

    const result = handleFigmaInspectSnapshotScreenJson(ctx, deps);

    expect(result.status).toBe(200);
    const body = result.body as {
      readonly source: { readonly screenIds: readonly string[] };
      readonly screen: {
        readonly screenId: string;
        readonly irJson: unknown;
        readonly image: unknown;
      };
      readonly relatedLinks: readonly unknown[];
    };
    expect(body.source.screenIds).toEqual([screenId]);
    expect(body.screen.screenId).toBe(screenId);
    expect(body.screen.irJson).toMatchObject({
      name: "Bedarfsermittlung",
      root: { children: [{ text: "Weiter" }] },
    });
    expect(body.screen.image).toMatchObject({ mimeType: "image/png" });
    expect(body.relatedLinks).toEqual([
      { sourceNodeId: "continue-btn", trigger: "ON_CLICK", targetNodeId: "other-root" },
    ]);
  });

  it("returns 404 when the requested screen is not in the snapshot", () => {
    const runId = "fs-00000000-0000-0000-0000-000000000202";
    seedSnapshotRecord(evidenceDir, runId, "2026-06-17T10:00:00.000Z", {
      fileKey: "file-key",
      nodeId: "0:1",
    });
    const result = handleFigmaInspectSnapshotScreenJson(
      makeScreenJsonCtx(runId, "missing-screen"),
      makeDeps(evidenceDir, {}),
    );

    expect(result.status).toBe(404);
    expect((result.body as { error: { code: string } }).error.code).toBe("FIGMA_SCREEN_NOT_FOUND");
  });
});

describe("GET /api/figma/snapshots — handleFigmaListSnapshots", () => {
  it("503 FIGMA_NO_EVIDENCE_DIR when evidenceDir is undefined", () => {
    const deps: UiHandlerDeps = { ...makeDeps(""), evidenceDir: undefined };
    const result = handleFigmaListSnapshots(makeListCtx(), deps);
    expect(result.status).toBe(503);
    const body = result.body as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_NO_EVIDENCE_DIR");
  });

  it("lists recent snapshots newest first", () => {
    seedSnapshotRecord(
      evidenceDir,
      "fs-00000000-0000-0000-0000-000000000101",
      "2026-06-01T10:00:00.000Z",
      {
        fileKey: "KEY123",
        nodeId: "0:1",
      },
    );
    seedSnapshotRecord(
      evidenceDir,
      "fs-00000000-0000-0000-0000-000000000102",
      "2026-06-03T10:00:00.000Z",
      {
        fileKey: "KEY999",
        nodeId: "0:9",
      },
    );
    seedSnapshotRecord(
      evidenceDir,
      "fs-00000000-0000-0000-0000-000000000103",
      "2026-06-02T10:00:00.000Z",
      {
        fileKey: "KEY123",
        nodeId: "0:1",
      },
    );

    const result = handleFigmaListSnapshots(makeListCtx(), makeDeps(evidenceDir, {}));

    expect(result.status).toBe(200);
    const body = result.body as { snapshots: { runId: string; fetchedAt: string }[] };
    expect(body.snapshots.map((snapshot) => snapshot.runId)).toEqual([
      "fs-00000000-0000-0000-0000-000000000102",
      "fs-00000000-0000-0000-0000-000000000103",
      "fs-00000000-0000-0000-0000-000000000101",
    ]);
  });

  // Regression (#2723 review finding): equal fetchedAt values must not depend on readdirSync's
  // OS-dependent directory-enumeration order. Seeded deliberately out of runId order to prove the
  // tie-break is applied, not incidentally satisfied by insertion order.
  it("breaks equal-fetchedAt ties deterministically by ascending runId", () => {
    const fetchedAt = "2026-06-05T10:00:00.000Z";
    seedSnapshotRecord(evidenceDir, "fs-00000000-0000-0000-0000-000000000203", fetchedAt, {
      fileKey: "KEY123",
      nodeId: "0:1",
    });
    seedSnapshotRecord(evidenceDir, "fs-00000000-0000-0000-0000-000000000201", fetchedAt, {
      fileKey: "KEY123",
      nodeId: "0:1",
    });
    seedSnapshotRecord(evidenceDir, "fs-00000000-0000-0000-0000-000000000202", fetchedAt, {
      fileKey: "KEY123",
      nodeId: "0:1",
    });

    const result = handleFigmaListSnapshots(makeListCtx(), makeDeps(evidenceDir, {}));

    expect(result.status).toBe(200);
    const body = result.body as { snapshots: { runId: string }[] };
    expect(body.snapshots.map((snapshot) => snapshot.runId)).toEqual([
      "fs-00000000-0000-0000-0000-000000000201",
      "fs-00000000-0000-0000-0000-000000000202",
      "fs-00000000-0000-0000-0000-000000000203",
    ]);
  });

  it.each([
    "?limit=1",
    "?fileKey=KEY123&nodeId=0%3A1&limit=1",
    "?fileKey=KEY123&nodeId=0-1&limit=1",
  ])("fills the limit with readable results after a damaged record for %s", (query) => {
    const readableRunId = "fs-00000000-0000-0000-0000-000000000114";
    const damagedRunId = "fs-00000000-0000-0000-0000-000000000115";
    const provenance = { fileKey: "KEY123", nodeId: "0:1" };
    seedSnapshotRecord(evidenceDir, readableRunId, "2026-06-01T10:00:00.000Z", provenance);
    seedSnapshotRecord(evidenceDir, damagedRunId, "2026-06-02T10:00:00.000Z", provenance);
    const damagedPath = createNodeFigmaSnapshotStore(evidenceDir).location(damagedRunId);
    const snapshot = JSON.parse(readFileSync(damagedPath, "utf8")) as Record<string, unknown>;
    writeFileSync(damagedPath, JSON.stringify({ ...snapshot, screens: [null] }));

    expect(handleFigmaListSnapshots(makeListCtx(query), makeDeps(evidenceDir, {}))).toMatchObject({
      status: 200,
      body: { snapshots: [{ runId: readableRunId }] },
    });
  });

  it("filters snapshots to the requested board scope and applies the limit", () => {
    seedSnapshotRecord(
      evidenceDir,
      "fs-00000000-0000-0000-0000-000000000111",
      "2026-06-01T10:00:00.000Z",
      {
        fileKey: "KEY123",
        nodeId: "0:1",
      },
    );
    seedSnapshotRecord(
      evidenceDir,
      "fs-00000000-0000-0000-0000-000000000112",
      "2026-06-02T10:00:00.000Z",
      {
        fileKey: "KEY123",
        nodeId: "0:1",
      },
    );
    seedSnapshotRecord(
      evidenceDir,
      "fs-00000000-0000-0000-0000-000000000113",
      "2026-06-03T10:00:00.000Z",
      {
        fileKey: "OTHER",
        nodeId: "0:9",
      },
    );

    const result = handleFigmaListSnapshots(
      makeListCtx("?fileKey=KEY123&nodeId=0%3A1&limit=1"),
      makeDeps(evidenceDir, {}),
    );

    expect(result.status).toBe(200);
    const body = result.body as { snapshots: { runId: string; fileKey: string; nodeId: string }[] };
    expect(body.snapshots).toHaveLength(1);
    expect(body.snapshots[0]).toMatchObject({
      runId: "fs-00000000-0000-0000-0000-000000000112",
      fileKey: "KEY123",
      nodeId: "0:1",
    });
  });
});

// ─── GET /api/figma/snapshots/:runId/screens/:screenIndex/image ──────────────

describe("GET /api/figma/snapshots/:runId/screens/:screenIndex/image", () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const PROVENANCE = {
    fileKey: "PROJKEY",
    nodeId: "1:0",
    version: undefined,
    fetchedAt: "2026-01-01T00:00:00.000Z",
  };

  it("serves a stored captured screen PNG without embedding bytes in the JSON summary", async () => {
    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000030";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "image-screen-1",
          irJson: { name: "Image Screen", root: { interactionHint: null, children: [] } },
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    const summaryRes = await browser.fetch(`${baseUrl()}/api/figma/snapshots/${runId}`);
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as FigmaSnapshotSummary;
    expect(JSON.stringify(summary)).not.toContain(Buffer.from(PNG_BYTES).toString("base64"));

    const imageRes = await browser.fetch(
      `${baseUrl()}/api/figma/snapshots/${runId}/screens/0/image`,
    );
    expect(imageRes.status).toBe(200);
    expect(imageRes.headers.get("content-type")).toBe("image/png");
    expect(imageRes.headers.get("cache-control")).toBe("no-store");
    expect(imageRes.headers.get("etag")).toMatch(/^"sha256-[a-f0-9]{64}"$/u);
    expect(Array.from(new Uint8Array(await imageRes.arrayBuffer()))).toEqual(Array.from(PNG_BYTES));
  });

  it("reads only the requested image: a damaged sibling does not block it (#4464)", async () => {
    const store = createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000031";
    const other = new Uint8Array([...PNG_BYTES, 0x01]);
    const result = store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [PNG_BYTES, other].map((bytes, index) => ({
        screenId: `image-screen-${String(index)}`,
        irJson: { name: "Image Screen", root: { interactionHint: null, children: [] } },
        integrityHash: "placeholder",
        image: { mimeType: "image/png" as const, bytes },
      })),
      skippedScreens: [],
    });
    const sibling = readdirSync(result.sideFileDir)
      .map((name) => join(result.sideFileDir, name))
      .find((file) => readFileSync(file).byteLength === other.byteLength);
    if (sibling === undefined) throw new Error("expected the sibling side file");
    rmSync(sibling);

    const first = await browser.fetch(`${baseUrl()}/api/figma/snapshots/${runId}/screens/0/image`);
    expect(first.status).toBe(200);
    expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual(Array.from(PNG_BYTES));
    // The damaged image itself still fails its own integrity check.
    const damaged = await browser.fetch(
      `${baseUrl()}/api/figma/snapshots/${runId}/screens/1/image`,
    );
    expect(damaged.status).toBe(500);
  });

  it("serves one image with one metadata load and one image read, never a full load (#4464)", async () => {
    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const real = createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000032";
    real.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [0, 1, 2].map((index) => ({
        screenId: `image-screen-${String(index)}`,
        irJson: { name: "Image Screen", root: { interactionHint: null, children: [] } },
        integrityHash: "placeholder",
        image: { mimeType: "image/png" as const, bytes: new Uint8Array([...PNG_BYTES, index]) },
      })),
      skippedScreens: [],
    });
    const calls = { load: 0, loadMetadata: 0, loadImage: 0 };
    const spy = vi.spyOn(evidenceModule, "createNodeFigmaSnapshotStore").mockImplementation(() => ({
      ...real,
      load: (id: string): ReturnType<typeof real.load> => {
        calls.load += 1;
        return real.load(id);
      },
      loadMetadata: (id: string): ReturnType<typeof real.loadMetadata> => {
        calls.loadMetadata += 1;
        return real.loadMetadata(id);
      },
      loadImage: (
        id: string,
        ref: Parameters<typeof real.loadImage>[1],
      ): ReturnType<typeof real.loadImage> => {
        calls.loadImage += 1;
        return real.loadImage(id, ref);
      },
    }));

    try {
      const res = await browser.fetch(`${baseUrl()}/api/figma/snapshots/${runId}/screens/2/image`);
      expect(res.status).toBe(200);
      expect(calls).toEqual({ load: 0, loadMetadata: 1, loadImage: 1 });
    } finally {
      spy.mockRestore();
    }
  });

  it("returns a coded 404 when the requested screen image is missing", async () => {
    const res = await browser.fetch(
      `${baseUrl()}/api/figma/snapshots/fs-00000000-0000-0000-0000-000000000099/screens/0/image`,
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FIGMA_SCREEN_NOT_FOUND");
  });
});

// ─── Figma snapshot summary projection helpers (GAP 2) ───────────────────────
//
// The recordToSummary helpers (countRoles, irSummaryFromJson, screenNameFromIrJson,
// buildReductionHint) had ZERO test coverage on their content. Tests here assert the
// exact projected values so a single-line mutation (e.g. counts.fields += 1 instead
// of counts.controls += 1, or wrong pluralisation branch) fails at least one case.
//
// Strategy: persist a SYNTHETIC snapshot record directly via createNodeFigmaSnapshotStore,
// then call handleFigmaLoadSnapshot and assert the projected body — no spy on the
// projection helpers themselves (we test behaviour, not implementation).

describe("Figma snapshot summary projection (recordToSummary helpers)", () => {
  // Shared minimal image bytes (tiny valid PNG header).
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // Minimal provenance row for all synthetic records.
  const PROVENANCE = {
    fileKey: "PROJKEY",
    nodeId: "1:0",
    version: undefined,
    fetchedAt: "2026-01-01T00:00:00.000Z",
  };

  // ── irSummary — role-to-bucket mapping with pluralisation ──────────────────
  //
  // Root has two "input" children, a nested "button" grandchild, a "link" child,
  // and a "text" child. This proves:
  //   - "input" maps to fields
  //   - "button" AND "link" both map to controls
  //   - "text" maps to texts
  //   - recursive walk finds the grandchild (button nested under a non-hint node)
  //   - pluralisation: 2 fields, 2 controls, 1 text
  it('irSummary is "2 fields, 2 controls, 1 text" for 2 input + 1 button + 1 link + 1 text (button nested)', async () => {
    // Arrange: craft irJson with the required interaction hints, button nested 1 level deep.
    const irJson = {
      name: "RoleScreen",
      root: {
        interactionHint: null,
        children: [
          { interactionHint: "input", children: [] },
          { interactionHint: "input", children: [] },
          // button is nested inside a container node — proves recursive walk.
          {
            interactionHint: null,
            children: [{ interactionHint: "button", children: [] }],
          },
          { interactionHint: "link", children: [] },
          { interactionHint: "text", children: [] },
        ],
      },
    };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000010";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "role-screen-1",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.screens[0]?.irSummary).toBe("2 fields, 2 controls, 1 text");
  });

  // ── irSummary — "screen" fallback for an empty/childless root ─────────────
  it('irSummary is "screen" when the root has no children with interaction hints', async () => {
    // Arrange: irJson with a root that carries no interactionHint and empty children.
    const irJson = {
      name: "EmptyScreen",
      root: {
        interactionHint: null,
        children: [],
      },
    };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000011";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "empty-screen-1",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.screens[0]?.irSummary).toBe("screen");
  });

  // ── screenName — uses ir.name when present ─────────────────────────────────
  it("screen name comes from ir.name when it is a non-empty string", async () => {
    const irJson = {
      name: "My Named Screen",
      root: { interactionHint: null, children: [] },
    };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000012";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "named-screen-1",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.screens[0]?.name).toBe("My Named Screen");
  });

  // ── screenName — "Screen" fallback when ir.name is missing ────────────────
  it('screen name falls back to "Screen" when ir.name is absent', async () => {
    // irJson without a `name` field at all.
    const irJson = {
      root: { interactionHint: null, children: [] },
    };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000013";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "unnamed-screen-1",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.screens[0]?.name).toBe("Screen");
  });

  // ── screenName — "Screen" fallback when ir.name is empty string ───────────
  it('screen name falls back to "Screen" when ir.name is an empty string', async () => {
    const irJson = {
      name: "",
      root: { interactionHint: null, children: [] },
    };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000014";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "empty-name-screen-1",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.screens[0]?.name).toBe("Screen");
  });

  // ── reductionHint — 1 screen, 0 skipped (no skipped clause) ──────────────
  it('reductionHint is "1 screen from 1 detected" with no skipped clause when skippedCount=0', async () => {
    const irJson = { name: "S", root: { interactionHint: null, children: [] } };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000020";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "hint-screen-1",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert: exact plural form "screen" (not "screens"), no " skipped" clause.
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.reductionHint).toBe("1 screen from 1 detected");
  });

  // ── reductionHint — 2 rendered screens, 1 skipped without IR ─────────────
  it('reductionHint is "2 rendered screens from 3 detected (1 render skipped)" for legacy skipped rows without structural IR', async () => {
    const irJson = { name: "S", root: { interactionHint: null, children: [] } };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000021";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "hint-screen-a",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
        {
          screenId: "hint-screen-b",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [{ screenId: "skipped-1", reason: "render-empty" }],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert: rendered-screen wording, total=3, "1 render skipped" (singular "render").
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.reductionHint).toContain("2 rendered screens from 3 detected");
    expect(summary.reductionHint).toContain("(1 render skipped)");
    // Ensure the entire hint is correct (not just a substring).
    expect(summary.reductionHint).toBe("2 rendered screens from 3 detected (1 render skipped)");
  });

  // ── reductionHint — 2 skipped renders, no structural IR (plural "renders") ──
  it('reductionHint pluralises to "renders skipped" when more than one render is skipped', async () => {
    const irJson = { name: "S", root: { interactionHint: null, children: [] } };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000024";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "hint-screen-c",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [
        { screenId: "skipped-2", reason: "render-empty" },
        { screenId: "skipped-3", reason: "render-empty" },
      ],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert: plural "renders skipped" (not "render skipped") when skippedCount > 1.
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.reductionHint).toBe("1 rendered screen from 3 detected (2 renders skipped)");
  });

  it("reductionHint surfaces structural-only IR coverage for skipped screens with JSON evidence", async () => {
    const irJson = { name: "S", root: { interactionHint: null, children: [] } };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000022";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "hint-screen-a",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
        {
          screenId: "hint-screen-b",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [{ screenId: "skipped-1", reason: "render-screen-cap-exceeded" }],
      structuralScreens: [
        {
          screenId: "skipped-1",
          reason: "render-screen-cap-exceeded",
          irJson,
          integrityHash: "placeholder",
        },
      ],
    });

    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.structuralOnlyCount).toBe(1);
    expect(summary.structuralScreens).toEqual([
      {
        screenId: "skipped-1",
        name: "S",
        irSummary: "screen",
        reason: "render-screen-cap-exceeded",
      },
    ]);
    expect(summary.reductionHint).toBe("2 rendered screens from 3 detected (1 structural-only)");
  });

  // ── irSummary — singular pluralisation for exactly 1 field / 1 control / 1 text ──
  it('irSummary pluralises correctly for 1 field, 1 control, 1 text ("field", "control", "text")', async () => {
    const irJson = {
      name: "SingularScreen",
      root: {
        interactionHint: null,
        children: [
          { interactionHint: "input", children: [] },
          { interactionHint: "button", children: [] },
          { interactionHint: "text", children: [] },
        ],
      },
    };

    const evidenceModule = await import("@oscharko-dev/keiko-evidence");
    const store = evidenceModule.createNodeFigmaSnapshotStore(evidenceDir);
    const runId = "fs-00000000-0000-0000-0000-000000000015";
    store.record({
      runId,
      provenance: PROVENANCE,
      integrityHash: "placeholder",
      screens: [
        {
          screenId: "singular-screen-1",
          irJson,
          integrityHash: "placeholder",
          image: { mimeType: "image/png", bytes: PNG_BYTES },
        },
      ],
      skippedScreens: [],
    });

    // Act
    const deps = makeDeps(evidenceDir, {});
    const result = handleFigmaLoadSnapshot(makeGetCtx(runId), deps);

    // Assert: singular forms — no trailing "s".
    expect(result.status).toBe(200);
    const summary = result.body as FigmaSnapshotSummary;
    expect(summary.screens[0]?.irSummary).toBe("1 field, 1 control, 1 text");
  });
});
