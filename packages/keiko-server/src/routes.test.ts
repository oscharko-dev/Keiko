import {
  resetActivityLogReadinessForTests,
  resetServerLogger,
} from "../../../tests/support/activity-log-test-support.js";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import { isActivityLogReadinessSnapshot } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  recordActivityLogLoss,
  resetActivityLogLossCountersForTests,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { API_ROUTES, isApiPath, matchRoute, STREAMING, type RouteContext } from "./routes.js";
import {
  DEFAULT_MODEL_SPEED_THRESHOLDS,
  DEFAULT_PARALLEL_SESSION_LIMIT,
  isServerInstanceId,
  MAX_PARALLEL_SESSION_LIMIT,
  PARALLEL_SESSION_LIMIT_ENV,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { SERVER_INSTANCE_ID } from "./server-instance.js";
import {
  checkActivityLogReadiness,
  currentActivityLogReadiness,
} from "@oscharko-dev/keiko-activity-log";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createInMemoryUiStore, type ChatGitChangeScope } from "./store/index.js";

const emptyCtx: RouteContext = {
  correlationId: undefined,
  req: {} as RouteContext["req"],
  res: {} as RouteContext["res"],
  params: {},
  url: new URL("http://127.0.0.1/api/health"),
};

const stubDeps: UiHandlerDeps = {
  config: undefined,
  configPresent: false,
  evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
  env: {},
  redactor: buildRedactor({}),
  registry: createRunRegistry(),
  modelPortFactory: () => undefined,
  store: createInMemoryUiStore(),
};

describe("API route contract", () => {
  it("classifies every route and limits the routes without browser authority", () => {
    const byAuthority = (authority: string): string[] =>
      API_ROUTES.filter((route) => route.authority === authority)
        .map((route) => `${route.method} ${route.pattern}`)
        .sort();
    expect(
      API_ROUTES.every(({ authority }) => ["human", "runtime", "public"].includes(authority)),
    ).toBe(true);
    expect(byAuthority("public")).toEqual([
      "GET /api/coding-workbench/app-session/browser",
      "GET /api/health",
      "POST /api/coding-workbench/app-session/browser/challenge",
      "POST /api/coding-workbench/app-session/browser/prove",
      "POST /api/coding-workbench/app-session/browser/request",
      "POST /api/coding-workbench/app-session/local-session",
      "POST /api/coding-workbench/app-session/open-browser",
      "POST /api/coding-workbench/app-session/pair",
      "POST /api/coding-workbench/app-session/pairing-failure",
      "POST /api/coding-workbench/app-session/sign-out",
    ]);
    expect(byAuthority("runtime")).toEqual([
      "DELETE /api/coding-sidecar/mcp/:relayId",
      "GET /api/coding-sidecar/mcp/:relayId",
      "GET /api/coding-sidecar/repository/:relayId/*path",
      "HEAD /api/coding-sidecar/repository/:relayId/*path",
      "POST /api/coding-sidecar/gateway/chat/completions",
      "POST /api/coding-sidecar/mcp/:relayId",
      "POST /api/coding-sidecar/tool",
    ]);
  });

  it("does not mount provider-native realtime assistant tool routes", () => {
    for (const pattern of [
      "/api/voice/realtime/grounded-tool",
      "/api/voice/realtime/memory-tool",
      "/api/desktop/chat/voice-turn",
    ]) {
      expect(matchRoute("POST", pattern)).toBeUndefined();
      expect(matchRoute("GET", pattern)).toBeUndefined();
    }
  });

  // #2958 deleted the modules behind these three patterns (KEIKO-0115/KEIKO-0135). The pin stays:
  // it is what fails if a future change reintroduces a browser-authored authority front door under
  // any of the retired paths.
  it("does not mount deprecated browser-owned runtime authority routes", () => {
    for (const pattern of [
      "/api/editor/agent/authority",
      "/api/coding-workbench/autonomous-delivery/confirm",
      "/api/coding-workbench/autonomous-delivery/execute",
    ]) {
      expect(matchRoute("POST", pattern)).toBeUndefined();
      expect(matchRoute("GET", pattern)).toBeUndefined();
    }
  });

  it("declares the additive route contract while keeping workflow launches outside chat routes", () => {
    expect(API_ROUTES.length).toBeGreaterThanOrEqual(99);
    expect(
      API_ROUTES.find(
        (route) =>
          route.method === "POST" && route.pattern === "/api/chats/messages/grounded/handoff",
      ),
    ).toBeUndefined();
  });

  it("includes the governed editor inline-completion routes (#1200)", () => {
    const patterns = [
      { method: "POST", pattern: "/api/editor/inline-completion" },
      { method: "POST", pattern: "/api/editor/inline-completion/telemetry" },
    ];
    for (const { method, pattern } of patterns) {
      expect(
        API_ROUTES.find((r) => r.method === method && r.pattern === pattern),
        `${method} ${pattern} must be registered`,
      ).toBeDefined();
    }
    // The nested telemetry path must resolve to its own handler, not the completion route.
    expect(matchRoute("POST", "/api/editor/inline-completion")).toMatchObject({
      definition: { pattern: "/api/editor/inline-completion" },
    });
    expect(matchRoute("POST", "/api/editor/inline-completion/telemetry")).toMatchObject({
      definition: { pattern: "/api/editor/inline-completion/telemetry" },
    });
  });

  it("includes the encrypted editor hot-exit recovery routes", () => {
    for (const pattern of [
      "/api/editor/hot-exit/write",
      "/api/editor/hot-exit/read",
      "/api/editor/hot-exit/delete",
    ]) {
      expect(matchRoute("POST", pattern)).toMatchObject({ definition: { pattern } });
    }
  });

  it("includes the managed LSP settings read/write routes (#2272)", () => {
    for (const method of ["GET", "PUT"]) {
      expect(matchRoute(method, "/api/editor/lsp/settings")).toMatchObject({
        definition: { method, pattern: "/api/editor/lsp/settings" },
      });
    }
  });

  it("registers exactly the two governed debug activation settings mutations (#2347)", () => {
    const patterns = [
      "/api/editor/settings/debug/activate",
      "/api/editor/settings/debug/deactivate",
    ];
    for (const pattern of patterns) {
      expect(
        API_ROUTES.filter((route) => route.method === "POST" && route.pattern === pattern),
        `${pattern} must be registered exactly once`,
      ).toHaveLength(1);
      expect(matchRoute("POST", pattern)).toMatchObject({
        definition: { method: "POST", pattern },
      });
    }
    expect(
      API_ROUTES.filter((route) => route.pattern.startsWith("/api/editor/settings/debug/")),
    ).toHaveLength(2);
  });

  it("includes the user-facing workspace search route pair (#2108)", () => {
    for (const pattern of [
      "/api/editor/workspace-search",
      "/api/editor/workspace-symbols",
      "/api/editor/workspace-search/replace-preview",
      "/api/editor/workspace-search/replace-apply",
    ]) {
      expect(matchRoute("POST", pattern)).toMatchObject({ definition: { pattern } });
    }
  });

  it("does not mount the retired private Editor repo-search contract (#3408)", () => {
    expect(matchRoute("POST", "/api/editor/repo-search")).toBeUndefined();
  });

  it("includes the Quality Intelligence UI read routes (#280)", () => {
    const list = API_ROUTES.find(
      (r) => r.method === "GET" && r.pattern === "/api/quality-intelligence/runs",
    );
    const detail = API_ROUTES.find(
      (r) => r.method === "GET" && r.pattern === "/api/quality-intelligence/runs/:id",
    );
    expect(list).toBeDefined();
    expect(detail).toBeDefined();
  });

  it("includes the Quality Intelligence run execution, review, and export routes (#273/#280/#282/#283)", () => {
    const patterns = [
      { method: "POST", pattern: "/api/quality-intelligence/runs" },
      { method: "POST", pattern: "/api/quality-intelligence/runs/:id/cancel" },
      { method: "POST", pattern: "/api/quality-intelligence/runs/:id/review" },
      { method: "POST", pattern: "/api/quality-intelligence/runs/:id/export" },
    ];
    for (const { method, pattern } of patterns) {
      expect(
        API_ROUTES.find((r) => r.method === method && r.pattern === pattern),
        `${method} ${pattern} must be registered`,
      ).toBeDefined();
    }
  });

  it("includes the Quality Intelligence Conversation Center handoff route (#281)", () => {
    const handoff = API_ROUTES.find(
      (r) => r.method === "POST" && r.pattern === "/api/quality-intelligence/handoff",
    );
    expect(handoff).toBeDefined();
  });

  it("matches local-knowledge source removal with human authority and both path parameters", () => {
    expect(
      matchRoute("DELETE", "/api/local-knowledge/capsules/pod-a/sources/source-b"),
    ).toMatchObject({
      definition: {
        authority: "human",
        pattern: "/api/local-knowledge/capsules/:capsuleId/sources/:sourceId",
      },
      params: { capsuleId: "pod-a", sourceId: "source-b" },
    });
  });

  it("includes the local-knowledge capsule detail routes", () => {
    const localKnowledgeRoutes = API_ROUTES.filter((r) =>
      r.pattern.startsWith("/api/local-knowledge"),
    );
    expect(localKnowledgeRoutes).toHaveLength(27);
    // #4821: status, start and cancel of a central embedding-model change.
    for (const [method, pattern] of [
      ["GET", "/api/local-knowledge/embedding-migration"],
      ["POST", "/api/local-knowledge/embedding-migration"],
      ["POST", "/api/local-knowledge/embedding-migration/cancel"],
    ] as const) {
      expect(
        localKnowledgeRoutes.find((r) => r.method === method && r.pattern === pattern),
      ).toBeDefined();
    }
    // #4443: an explicit saved text citation resolves an ordinary Editor target.
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "POST" &&
          r.pattern === "/api/local-knowledge/citation-preview/editor-target",
      ),
    ).toBeDefined();
    // HTML manual creation is retired; existing-pod refresh and polling remain mounted.
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "POST" && r.pattern === "/api/local-knowledge/manual-pods/create",
      ),
    ).toBeUndefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "POST" && r.pattern === "/api/local-knowledge/manual-pods/refresh",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "GET" && r.pattern === "/api/local-knowledge/manual-pods/jobs/:jobId",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "GET" && r.pattern === "/api/local-knowledge/capsules",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "POST" && r.pattern === "/api/local-knowledge/capsules",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "GET" && r.pattern === "/api/local-knowledge/capsule-sets",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "POST" && r.pattern === "/api/local-knowledge/capsule-sets",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "DELETE" && r.pattern === "/api/local-knowledge/capsule-sets/:capsuleSetId",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "GET" && r.pattern === "/api/local-knowledge/capsules/:capsuleId",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "PATCH" && r.pattern === "/api/local-knowledge/capsules/:capsuleId",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "POST" && r.pattern === "/api/local-knowledge/capsules/:capsuleId/index",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "DELETE" && r.pattern === "/api/local-knowledge/capsules/:capsuleId/index",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "DELETE" &&
          r.pattern === "/api/local-knowledge/capsules/:capsuleId/connection",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "POST" &&
          r.pattern === "/api/local-knowledge/capsules/:capsuleId/connection",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "POST" && r.pattern === "/api/local-knowledge/capsules/:capsuleId/reindex",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "PATCH" &&
          r.pattern === "/api/local-knowledge/capsules/:capsuleId/sources/:sourceId/root",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "DELETE" && r.pattern === "/api/local-knowledge/capsules/:capsuleId",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "POST" && r.pattern === "/api/local-knowledge/citation-preview/status",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "POST" && r.pattern === "/api/local-knowledge/citation-preview/authorize",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "POST" &&
          r.pattern === "/api/local-knowledge/citation-preview/editor-target",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) => r.method === "POST" && r.pattern === "/api/local-knowledge/citation-preview/open",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "GET" &&
          r.pattern === "/api/local-knowledge/citation-preview/sessions/:sessionHandle/document",
      ),
    ).toBeDefined();
    expect(
      localKnowledgeRoutes.find(
        (r) =>
          r.method === "DELETE" &&
          r.pattern === "/api/local-knowledge/citation-preview/sessions/:sessionHandle",
      ),
    ).toBeDefined();
  });

  it("retires the routes whose last product consumer was the removed governance window", () => {
    const retired = [
      "/api/memory/review-queue",
      "/api/memory/health-scan",
      "/api/memory/consolidation/jobs",
      "/api/memory/consolidation/jobs/:jobId",
      "/api/memory/consolidation/jobs/:jobId/cancel",
      "/api/memory/consolidation/jobs/:jobId/review-items/:itemId/apply",
      "/api/memory/proposals/:id/correction-predecessors",
      "/api/memory/proposals/:id/accept",
      "/api/memory/proposals/:id/reject",
      "/api/memory/:id/archive",
      "/api/memory/conflicts/resolve",
    ];
    expect(API_ROUTES.filter((route) => retired.includes(route.pattern))).toEqual([]);
  });

  it("keeps recent captures on the existing GET /api/memory route", () => {
    const memoryRoutes = API_ROUTES.filter((r) => r.pattern.startsWith("/api/memory"));
    expect(memoryRoutes.map((route) => route.method + " " + route.pattern)).toEqual([
      "GET /api/memory",
      "GET /api/memory/autonomy-policy",
      "PUT /api/memory/autonomy-policy",
      "GET /api/memory/enablement",
      "PUT /api/memory/enablement",
      "GET /api/memory/tombstones",
      "POST /api/memory/forget",
      "GET /api/memory/:id",
      "PATCH /api/memory/:id",
      "POST /api/memory/:id/correct",
      "POST /api/memory/:id/pin",
      "POST /api/memory/:id/unpin",
      "POST /api/memory/:id/forget",
      "DELETE /api/memory/:id",
      "POST /api/memory/context",
      "POST /api/memory/capture-from-conversation",
      "POST /api/memory/maintenance",
    ]);
  });

  it("includes the first-run gateway setup route", () => {
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/gateway/setup"),
    ).toBeDefined();
  });

  it("includes the verified gateway-capability mutation route", () => {
    expect(matchRoute("PATCH", "/api/gateway/capabilities/model-one")).toMatchObject({
      definition: { method: "PATCH", pattern: "/api/gateway/capabilities/:modelId" },
    });
  });

  it("includes the bounded memory-tombstone enumeration route", () => {
    expect(matchRoute("GET", "/api/memory/tombstones")).toMatchObject({
      definition: { method: "GET", pattern: "/api/memory/tombstones" },
    });
  });

  it("includes the coding-sidecar gateway profile and chat routes", () => {
    expect(
      API_ROUTES.find(
        (r) => r.method === "GET" && r.pattern === "/api/coding-sidecar/gateway/profile",
      ),
    ).toBeDefined();
    expect(
      API_ROUTES.find(
        (r) => r.method === "POST" && r.pattern === "/api/coding-sidecar/gateway/chat/completions",
      ),
    ).toBeDefined();
  });

  // #3390 (ADR-0043 D11-D14): the governed tool bridge rides the SAME attested loopback port as
  // the routes above instead of a second listener the Seatbelt egress profile denies.
  it("includes the coding-sidecar tool-facade route", () => {
    expect(matchRoute("POST", "/api/coding-sidecar/tool")).toMatchObject({
      definition: { method: "POST", pattern: "/api/coding-sidecar/tool" },
    });
  });

  it("includes the coding-workbench Codex subscription profile and setup routes", () => {
    expect(
      API_ROUTES.find(
        (r) =>
          r.method === "GET" && r.pattern === "/api/coding-workbench/codex-subscription/profile",
      ),
    ).toBeDefined();
    expect(
      API_ROUTES.find(
        (r) =>
          r.method === "POST" && r.pattern === "/api/coding-workbench/codex-subscription/setup",
      ),
    ).toBeDefined();
  });

  it("includes the update preflight routes (#1692)", () => {
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/update/preflight"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/update/preflight/check"),
    ).toBeDefined();
    expect(matchRoute("GET", "/api/update/preflight")).toMatchObject({
      definition: { pattern: "/api/update/preflight" },
    });
    expect(matchRoute("POST", "/api/update/preflight/check")).toMatchObject({
      definition: { pattern: "/api/update/preflight/check" },
    });
  });

  it("includes the optional voice STT dictation route (#494)", () => {
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/voice/transcribe"),
    ).toBeDefined();
    expect(matchRoute("POST", "/api/voice/transcribe")).toMatchObject({
      definition: { pattern: "/api/voice/transcribe" },
    });
    // It is a state-changing POST; a GET to the same path is method-not-allowed, not a match.
    expect(matchRoute("GET", "/api/voice/transcribe")).toBe("method-not-allowed");
  });

  it("includes the non-mutating gateway readiness route", () => {
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/gateway/readiness"),
    ).toBeDefined();
  });

  it("includes the 8 browser-tool routes (#76)", () => {
    const browserRoutes = API_ROUTES.filter((r) => r.pattern.startsWith("/api/browser"));
    expect(browserRoutes).toHaveLength(8);
    expect(
      browserRoutes.find((r) => r.method === "GET" && r.pattern === "/api/browser/status"),
    ).toBeDefined();
    expect(
      browserRoutes.find(
        (r) => r.method === "GET" && r.pattern === "/api/browser/sessions/:sessionId/events",
      ),
    ).toBeDefined();
  });

  it("includes the files editor routes", () => {
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/files/content"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "PATCH" && r.pattern === "/api/files/content"),
    ).toBeDefined();
  });

  it("includes the metadata-only runtime capability route (#1385)", () => {
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/runtime/capabilities"),
    ).toBeDefined();
    expect(matchRoute("GET", "/api/runtime/capabilities")).toMatchObject({
      definition: { pattern: "/api/runtime/capabilities" },
    });
  });

  it("includes the read-only Git repository routes (#1386)", () => {
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/git/status"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/git/diff"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/git/diff/structured"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/git/blame"),
    ).toBeDefined();
    expect(matchRoute("GET", "/api/git/status")).toMatchObject({
      definition: { pattern: "/api/git/status" },
    });
    expect(matchRoute("GET", "/api/git/diff")).toMatchObject({
      definition: { pattern: "/api/git/diff" },
    });
    expect(matchRoute("GET", "/api/git/diff/structured")).toMatchObject({
      definition: { pattern: "/api/git/diff/structured" },
    });
    expect(matchRoute("GET", "/api/git/blame")).toMatchObject({
      definition: { pattern: "/api/git/blame" },
    });
  });

  it("includes the run-summary message patch route (#66)", () => {
    const patchRoute = API_ROUTES.find(
      (r) => r.method === "PATCH" && r.pattern === "/api/chats/messages",
    );
    expect(patchRoute).toBeDefined();
  });

  it("does not expose the retired composer chat-run route", () => {
    const route = API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/chats/runs");
    expect(route).toBeUndefined();
  });

  it("does not expose the retired run-summary-pair route (KEIKO-0566, #3314)", () => {
    const route = API_ROUTES.find(
      (r) => r.method === "POST" && r.pattern === "/api/chats/messages/run-summary-pair",
    );
    expect(route).toBeUndefined();
  });

  it("includes the desktop GPT chat routes", () => {
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/desktop/chats"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/desktop/chat"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/desktop/chat/regenerate"),
    ).toBeDefined();
    // Issue #152 — additive SSE streaming surface alongside the buffered send route.
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/desktop/chat/stream"),
    ).toBeDefined();
  });

  it("includes the ADR-0018 terminal tool routes (no PTY surface)", () => {
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/terminal/policy"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/terminal/directories"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/terminal/executions"),
    ).toBeDefined();
    expect(
      API_ROUTES.find(
        (r) => r.method === "DELETE" && r.pattern === "/api/terminal/executions/:executionId",
      ),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/terminal/events"),
    ).toBeDefined();
    // PTY routes must be gone.
    expect(API_ROUTES.find((r) => r.pattern === "/api/terminal/shells")).toBeUndefined();
    expect(API_ROUTES.find((r) => r.pattern === "/api/terminal/sessions")).toBeUndefined();
  });

  it("includes the desktop files read-only routes", () => {
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/files/tree"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/files/search"),
    ).toBeDefined();
    expect(
      API_ROUTES.find((r) => r.method === "GET" && r.pattern === "/api/files/preview"),
    ).toBeDefined();
  });

  it("includes the native file dialog routes", () => {
    expect(
      API_ROUTES.find((r) => r.method === "POST" && r.pattern === "/api/native-file-dialog/open"),
    ).toBeDefined();
    expect(
      API_ROUTES.find(
        (r) => r.method === "GET" && r.pattern === "/api/native-file-dialog/capability",
      ),
    ).toBeDefined();
  });

  it("exposes every contract path exactly once per method", () => {
    const keys = API_ROUTES.map((r) => `${r.method} ${r.pattern}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("includes the workspace summary route", () => {
    expect(API_ROUTES.some((route) => route.pattern === "/api/workspace")).toBe(true);
  });
});

describe("matchRoute", () => {
  it("matches the health route", () => {
    const match = matchRoute("GET", "/api/health");
    expect(match).not.toBe("method-not-allowed");
    expect(match).toBeDefined();
  });

  it("captures a :runId param", () => {
    const match = matchRoute("GET", "/api/runs/run-123");
    expect(match).not.toBe("method-not-allowed");
    if (match !== undefined && match !== "method-not-allowed") {
      expect(match.params.runId).toBe("run-123");
    }
  });

  it("captures :runId for a nested events path", () => {
    const match = matchRoute("GET", "/api/runs/run-9/events");
    if (match !== undefined && match !== "method-not-allowed") {
      expect(match.params.runId).toBe("run-9");
    } else {
      expect.unreachable("events route should match");
    }
  });

  it("reports method-not-allowed for a known path with the wrong method", () => {
    expect(matchRoute("DELETE", "/api/health")).toBe("method-not-allowed");
  });

  it("treats DELETE /api/relationships/health as method-not-allowed instead of binding health to :id", () => {
    expect(matchRoute("DELETE", "/api/relationships/health")).toBe("method-not-allowed");
  });

  it("returns undefined for an unknown path", () => {
    expect(matchRoute("GET", "/api/nope")).toBeUndefined();
  });

  it("does not match an empty :runId segment", () => {
    expect(matchRoute("GET", "/api/runs/")).toBeUndefined();
  });
});

describe("health handler", () => {
  it.each([
    { value: undefined, expected: undefined },
    { value: "a".repeat(32), expected: "a".repeat(32) },
    { value: "A".repeat(32), expected: undefined },
    { value: "a".repeat(31), expected: undefined },
    { value: "a".repeat(33), expected: undefined },
    { value: `${"a".repeat(32)}\n`, expected: undefined },
  ])(
    "only projects the exact server-owned launch identity: $value",
    async ({ value, expected }) => {
      const route = API_ROUTES.find((entry) => entry.pattern === "/api/health");
      if (route === undefined) throw new Error("Missing health route");
      const ctx = {
        ...emptyCtx,
        url: new URL(`http://127.0.0.1/api/health?launchId=${"b".repeat(32)}`),
      };
      const result = await route.handler(ctx, { ...stubDeps, env: { KEIKO_UI_LAUNCH_ID: value } });
      if (result === STREAMING) throw new Error("Unexpected streaming response");
      expect(Reflect.get(result.body as object, "launchId")).toBe(expected);
      expect(result.body).toMatchObject({ status: "ok", version: SDK_VERSION });
    },
  );

  // The body gained a closed, body-free `diagnostics` block (#3532): the readiness snapshot this
  // process evaluated, taken from the production function rather than restated here.
  it("returns ok with the SDK version and the diagnostic readiness snapshot", async () => {
    const route = API_ROUTES.find((r) => r.pattern === "/api/health");
    expect(route).toBeDefined();
    const result = await route?.handler(emptyCtx, stubDeps);
    expect(result).toEqual({
      status: 200,
      body: {
        status: "ok",
        version: SDK_VERSION,
        diagnostics: currentActivityLogReadiness(),
        instanceId: SERVER_INSTANCE_ID,
        parallelSessionLimit: DEFAULT_PARALLEL_SESSION_LIMIT,
        modelSpeed: DEFAULT_MODEL_SPEED_THRESHOLDS,
      },
    });
    expect(isServerInstanceId(SERVER_INSTANCE_ID)).toBe(true);
    if (result === undefined || result === STREAMING) throw new Error("expected a RouteResult");
    expect(isActivityLogReadinessSnapshot(Reflect.get(result.body as object, "diagnostics"))).toBe(
      true,
    );
  });

  it("reports the configured parallel-session limit, clamped, and the default otherwise", async () => {
    const route = API_ROUTES.find((r) => r.pattern === "/api/health");
    const limitFor = async (raw: string | undefined): Promise<unknown> => {
      const deps = {
        ...stubDeps,
        env: raw === undefined ? {} : { [PARALLEL_SESSION_LIMIT_ENV]: raw },
      };
      const result = await route?.handler(emptyCtx, deps);
      if (result === undefined || result === STREAMING) throw new Error("expected a RouteResult");
      return Reflect.get(result.body as object, "parallelSessionLimit");
    };
    expect(await limitFor(undefined)).toBe(DEFAULT_PARALLEL_SESSION_LIMIT);
    expect(await limitFor("3")).toBe(3);
    expect(await limitFor("999")).toBe(MAX_PARALLEL_SESSION_LIMIT);
    expect(await limitFor("0")).toBe(DEFAULT_PARALLEL_SESSION_LIMIT);
    expect(await limitFor("five")).toBe(DEFAULT_PARALLEL_SESSION_LIMIT);
  });

  // Review 4050605306: a throwing storage check froze the last "ready" snapshot, and on a cold start
  // it carried the state directory's path out through GET /api/health.
  it("answers GET /api/health on a cold start whose log directory cannot be listed", async (ctx) => {
    if (process.platform === "win32" || process.getuid?.() === 0) ctx.skip();
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-health-unreadable-"));
    const logs = join(stateDir, "logs");
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    chmodSync(logs, 0o000);
    vi.stubEnv("KEIKO_STATE_DIR", stateDir);
    resetServerLogger();
    resetActivityLogReadinessForTests();
    try {
      const route = API_ROUTES.find((entry) => entry.pattern === "/api/health");
      const result = await route?.handler(emptyCtx, stubDeps);
      if (result === undefined || result === STREAMING) throw new Error("expected a RouteResult");
      expect(result.status).toBe(200);
      const diagnostics: unknown = Reflect.get(result.body as object, "diagnostics");
      expect(isActivityLogReadinessSnapshot(diagnostics)).toBe(true);
      expect(diagnostics).toMatchObject({
        readiness: expect.not.stringMatching(/^ready$/u) as unknown,
        reasons: expect.arrayContaining(["storage-check-failed"]) as unknown,
      });
      expect(JSON.stringify(result.body)).not.toContain(stateDir);
    } finally {
      chmodSync(logs, 0o700);
      resetServerLogger();
      resetActivityLogReadinessForTests();
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("exposes a closed diagnostics block on GET /api/health with a live lost-event count", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "keiko-health-loss-"));
    vi.stubEnv("KEIKO_STATE_DIR", stateDir);
    resetServerLogger();
    resetActivityLogReadinessForTests();
    resetActivityLogLossCountersForTests();
    try {
      checkActivityLogReadiness({ stateDir });
      recordActivityLogLoss("client-rejected", 2);
      const route = API_ROUTES.find((entry) => entry.pattern === "/api/health");
      expect(route).toBeDefined();
      const result = await route?.handler(emptyCtx, stubDeps);
      if (result === undefined || result === STREAMING) throw new Error("expected a RouteResult");
      expect(result.status).toBe(200);
      expect(Reflect.get(result.body as object, "status")).toBe("ok");
      const diagnostics: unknown = Reflect.get(result.body as object, "diagnostics");
      expect(isActivityLogReadinessSnapshot(diagnostics)).toBe(true);
      expect(diagnostics).toMatchObject({ readiness: "ready", lostEvents: 2 });
    } finally {
      resetServerLogger();
      resetActivityLogReadinessForTests();
      resetActivityLogLossCountersForTests();
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("run routes are wired (Task B)", () => {
  it("returns 404 for an unknown run on the events route", async () => {
    const route = API_ROUTES.find((r) => r.pattern === "/api/runs/:runId/events");
    const ctxWithRun: RouteContext = { ...emptyCtx, params: { runId: "unknown-run" } };
    const result = await route?.handler(ctxWithRun, stubDeps);
    if (result === undefined || result === STREAMING) {
      throw new Error("expected a RouteResult");
    }
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

// #3400 final-audit F5: before this route was mounted, the real apply handler
// (`createHandleGitChangeApplyDescription`, chat-handlers.ts) had zero production callers --
// `matchRoute` returned `undefined` for this exact pattern and every request below would 404 at
// dispatch before ever reaching the handler. These tests drive the route entry as pulled straight
// out of `API_ROUTES` (never a separately re-imported handler), so a regression that unmounts it
// again fails here first.
describe("git-change chat apply-description route is wired (#3400 final-audit F5)", () => {
  function applyDescriptionCtx(body: Record<string, unknown>): RouteContext {
    const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]);
    const res = {
      destroyed: false,
      closed: false,
      writableEnded: false,
      once(): void {
        // The exercised handler never registers response events on this deterministic stub.
      },
      off(): void {
        // The exercised handler never unregisters response events on this deterministic stub.
      },
    };
    return {
      correlationId: undefined,
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      params: {},
      url: new URL("http://127.0.0.1/api/git-change/apply-description"),
    };
  }

  it("is reachable as POST /api/git-change/apply-description", () => {
    const match = matchRoute("POST", "/api/git-change/apply-description");
    expect(match).not.toBe("method-not-allowed");
    if (match === undefined || match === "method-not-allowed") {
      throw new Error("expected a route match");
    }
    const route = API_ROUTES.find(
      (r) => r.method === "POST" && r.pattern === "/api/git-change/apply-description",
    );
    expect(route).toBeDefined();
    expect(route?.handler).toBe(match.definition.handler);
  });

  it("stays outside GIT_CHANGE_ROUTE_GROUP's own connect/refresh-only surface", () => {
    // Frozen Product Decision 6's structural pin in gitChangeRoutes.test.ts asserts that group
    // stays at exactly two routes; this route lives in the top-level table instead precisely so
    // that pin never has to move.
    const matches = API_ROUTES.filter((r) => r.pattern === "/api/git-change/apply-description");
    expect(matches).toHaveLength(1);
  });

  it("blocks with 404 (approval-required-shaped: nothing to approve) when no connected scope names the relationship", async () => {
    const route = API_ROUTES.find(
      (r) => r.method === "POST" && r.pattern === "/api/git-change/apply-description",
    );
    const deps: UiHandlerDeps = { ...stubDeps, store: createInMemoryUiStore() };
    const result = await route?.handler(
      applyDescriptionCtx({
        schemaVersion: "1",
        chatId: "unknown-chat",
        relationshipId: "rel-1",
        proposalId: "proposal-1",
      }),
      deps,
    );
    if (result === undefined || result === STREAMING) {
      throw new Error("expected a RouteResult");
    }
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ error: { code: "GIT_CHANGE_SCOPE_NOT_FOUND" } });
  });

  it("blocks with 409 when the connected scope has no resolved pull request", async () => {
    const store = createInMemoryUiStore();
    const projectRoot = mkdtempSync(join(tmpdir(), "git-change-apply-route-"));
    try {
      const project = store.createProject(projectRoot);
      const chat = store.createChat(project.path, "t", "m");
      const scope: ChatGitChangeScope = {
        kind: "git-change",
        relationshipId: "rel-no-pr",
        remoteDigest: "d".repeat(64),
        comparisonLabel: "main...feature",
        baseRef: "main",
        headRef: "feature",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        mergeBaseSha: "a".repeat(40),
        snapshotDigest: "c".repeat(64),
        fileCount: 1,
        totalFiles: 1,
        omittedFiles: 0,
        truncatedFiles: 0,
        descriptionStatus: "current",
        connectedAtMs: Date.now(),
      };
      store.updateChat(chat.id, { gitChangeScopes: [scope] });
      const route = API_ROUTES.find(
        (r) => r.method === "POST" && r.pattern === "/api/git-change/apply-description",
      );
      const deps: UiHandlerDeps = { ...stubDeps, store };
      const result = await route?.handler(
        applyDescriptionCtx({
          schemaVersion: "1",
          chatId: chat.id,
          relationshipId: "rel-no-pr",
          proposalId: "proposal-1",
        }),
        deps,
      );
      if (result === undefined || result === STREAMING) {
        throw new Error("expected a RouteResult");
      }
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ error: { code: "GIT_CHANGE_APPLY_UNAVAILABLE" } });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe("isApiPath", () => {
  it("recognizes /api/ paths", () => {
    expect(isApiPath("/api/health")).toBe(true);
    expect(isApiPath("/api")).toBe(true);
  });

  it("rejects non-api paths", () => {
    expect(isApiPath("/index.html")).toBe(false);
    expect(isApiPath("/apixyz")).toBe(false);
  });
});

// Drift guard: the BFF health route surfaces the canonical SDK package version, which must stay in
// sync with the root product's `package.json` "version" field. The CLI mirrors the same invariant
// in packages/keiko-cli/src/runner.test.ts.
describe("SDK package version", () => {
  it("matches the root package.json version", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const rootPackageJsonPath = join(here, "..", "..", "..", "package.json");
    const parsed: unknown = JSON.parse(readFileSync(rootPackageJsonPath, "utf8"));
    const version =
      typeof parsed === "object" && parsed !== null && "version" in parsed
        ? parsed.version
        : undefined;
    expect(typeof version).toBe("string");
    expect(SDK_VERSION).toBe(version);
  });
});
