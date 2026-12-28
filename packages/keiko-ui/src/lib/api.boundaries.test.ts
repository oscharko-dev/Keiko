import { stubFetchWithoutChatPage } from "../test-utils/chat-page-fixture";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HealthResponse } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  ApiError,
  StreamingUnavailableError,
  askGrounded,
  applyRun,
  cancelRun,
  createChat,
  createChatMessage,
  createDesktopChat,
  createProject,
  fetchChatMessages,
  fetchChatHistory,
  fetchChats,
  fetchConfig,
  fetchEvidenceList,
  fetchEvidenceManifest,
  fetchHealth,
  fetchRunReport,
  fetchWorkflows,
  patchChatMessage,
  projectResponseWarningMessage,
  runGatewayReadiness,
  regenerateDesktopChat,
  sendDesktopChat,
  sendDesktopChatStream,
  setupGateway,
  updateChat,
  updateChatConnectedScopes,
  updateChatLocalKnowledgeScope,
  updateChatLocalKnowledgeScopes,
  updateProject,
} from "./api";
import { DEFAULT_GROUNDING_LIMITS } from "./types";
import {
  admitDirectBrowserStream,
  PERSISTENT_STREAM_CONNECTION_CEILING,
  resetBrowserStreamCapacityForTests,
  STREAM_WAITING_THRESHOLD_MS,
} from "./browser-stream-capacity";
import { createOriginLocksFixture } from "../test-utils/origin-locks-fixture";
import type { ChatConnectedScope, ChatLocalKnowledgeScope } from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function okBody(): Record<string, unknown> {
  return {
    ok: true,
    status: "ok",
    version: "0.2.0",
    workflows: [],
    models: [],
    config: null,
    configPresent: false,
    providerCount: 1,
    testedModelId: "model-a",
    testedModelIds: ["model-a"],
    runId: "run-1",
    fingerprint: "fp-1",
    run: { runId: "run-1", fingerprint: "fp-1" },
    report: { runId: "run-1", status: "completed" },
    entries: [],
    manifest: { runId: "run-1" },
    project: { path: "/repo", name: "Repo", favorite: false, available: true },
    chat: { id: "chat-1", projectPath: "/repo", title: "Release", selectedModel: "model-a" },
    messages: [],
  };
}

function streamResponse(text: string): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

describe("API BFF boundary helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads both history tabs across all project pages with a stable boundary", async () => {
    const rows = Array.from({ length: 202 }, (_, index) => ({
      ...(okBody().chat as object),
      id: `chat&${String(index)}`,
      title: `Topic ${String(index)}`,
      updatedAt: 1,
      ...(index === 201 ? { status: "closed" } : {}),
    }));
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const params = new URL(String(input), "https://example.invalid").searchParams;
      expect(params.get("history")).toBe("1");
      expect(params.get("limit")).toBe("100");
      const offset = rows.length - Number(params.get("cursor") ?? rows.length + 1) + 1;
      const nextCursor = offset + 100 < rows.length ? String(rows.length - offset - 99) : undefined;
      return Promise.resolve(jsonResponse({ chats: rows.slice(offset, offset + 100), nextCursor }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchChats("/repo");
    expect(result.chats).toHaveLength(202);
    expect(result.chats.slice(-2)).toEqual(rows.slice(-2));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("advances through a repeated timestamp group when a later boundary was deleted", async () => {
    const rows = Array.from({ length: 202 }, (_, i) => ({
      ...(okBody().chat as object),
      id: String(i),
      updatedAt: 1,
    }));
    const request = vi.fn<typeof fetch>((input) => {
      const params = new URL(String(input), "https://example.invalid").searchParams;
      expect(params.get("history")).toBe("1");
      const cursor = params.get("cursor");
      if (cursor === "3") rows.splice(199, 1);
      const available = rows.filter(({ id }) => 202 - Number(id) < Number(cursor ?? "203"));
      const nextCursor =
        available.length > 100 ? String(202 - Number(available[99]?.id)) : undefined;
      return Promise.resolve(jsonResponse({ chats: available.slice(0, 100), nextCursor }));
    });
    vi.stubGlobal("fetch", request);
    const result = await fetchChats("/repo");
    expect(result.chats.slice(-2).map((row) => row.id)).toEqual(["200", "201"]);
  });

  it("keeps a chat touched during the history walk and orders equal times stably", async () => {
    const row = okBody().chat as object;
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          chats: [
            { ...row, id: "first", updatedAt: 10 },
            { ...row, id: "second", updatedAt: 10 },
          ],
          nextCursor: "5",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ chats: [{ ...row, id: "touched", updatedAt: 20 }] }));
    vi.stubGlobal("fetch", request);
    const result = await fetchChats("/repo");
    expect(result.chats.map(({ id }) => id)).toEqual(["touched", "first", "second"]);
    expect(request.mock.calls[1]?.[0]).toBe(
      "/api/chats?projectPath=%2Frepo&history=1&limit=100&cursor=5",
    );
  });

  it("walks the chats of every folder without naming one", async () => {
    const row = okBody().chat as object;
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ chats: [{ ...row, id: "older", updatedAt: 10 }], nextCursor: "5" }),
      )
      .mockResolvedValueOnce(jsonResponse({ chats: [{ ...row, id: "newer", updatedAt: 20 }] }));
    vi.stubGlobal("fetch", request);
    const result = await fetchChatHistory("history-1");
    expect(result.chats.map(({ id }) => id)).toEqual(["newer", "older"]);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      "/api/chats?history=1&limit=100",
      "/api/chats?history=1&limit=100&cursor=5",
    ]);
    for (const [, init] of request.mock.calls) {
      expect(new Headers(init?.headers).get("x-keiko-correlation-id")).toBe("history-1");
    }
  });

  it.each(["5", "6", "0", "invalid"])("rejects a stalled or invalid cursor %s", async (cursor) => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ chats: [], nextCursor: "5" }))
      .mockResolvedValueOnce(jsonResponse({ chats: [], nextCursor: cursor }));
    vi.stubGlobal("fetch", request);
    await expect(fetchChats("/repo")).rejects.toThrow(/cursor/iu);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("selects a chat by encoded identity without requesting a larger list page", async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ chats: [] })));
    vi.stubGlobal("fetch", fetchMock);
    await fetchChats("/workspace/with space", "scoped-chat-read", "chat&one");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/chats?projectPath=%2Fworkspace%2Fwith%20space&id=chat%26one",
    );
  });

  it("scopes the browser model to the current send or regeneration", async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse(okBody())));
    stubFetchWithoutChatPage(fetchMock);
    const input = { chatId: "chat-1", projectPath: "/repo", modelId: "model-a" };
    await sendDesktopChat({ ...input, content: "question" });
    await regenerateDesktopChat({ ...input, assistantMessageId: "reply" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.headers).toMatchObject({ "x-keiko-chat-model-scope": "turn" });
    }
  });

  it("keeps a caller-supplied voice turn correlation on both chat transports", async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse(okBody())));
    stubFetchWithoutChatPage(fetchMock);
    const correlationId = "voice-chat-request-0001";

    await sendDesktopChat(
      { chatId: "chat-1", projectPath: "/repo", content: "spoken", modelId: "model-a" },
      undefined,
      correlationId,
    );
    await askGrounded(
      { chatId: "chat-1", content: "spoken", modelId: "model-a" },
      undefined,
      correlationId,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.headers).toMatchObject({ "X-Keiko-Correlation-Id": correlationId });
    }
  });

  it("preserves project trust warnings with their support id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            ...okBody(),
            warning: {
              code: "PROJECT_TRUST_GRANT_FAILED",
              message: "The project was registered but remains restricted.",
              correlationId: "project-trust-correlation",
            },
          }),
        ),
      ),
    );

    const response = await createProject({ path: "/repo" });

    expect(projectResponseWarningMessage(response)).toBe(
      "The project was registered but remains restricted. Support ID: project-trust-correlation",
    );
  });

  it("preserves a project trust warning that has no support id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          jsonResponse({
            ...okBody(),
            warning: {
              code: "PROJECT_TRUST_GRANT_FAILED",
              message: "The project was registered but remains restricted.",
            },
          }),
        ),
      ),
    );

    const response = await createProject({ path: "/repo" });

    expect(projectResponseWarningMessage(response)).toBe(
      "The project was registered but remains restricted.",
    );
  });

  it("encodes high-risk chat, project, run, and evidence routes with CSRF on mutations", async () => {
    const responses = Array.from({ length: 24 }, () => jsonResponse(okBody()));
    const fetchMock = vi.fn(() => Promise.resolve(responses.shift() ?? jsonResponse(okBody())));
    stubFetchWithoutChatPage(fetchMock);

    const fileScope: ChatConnectedScope = {
      kind: "files",
      root: "/repo",
      relativePaths: ["src/app.ts"],
      connectedAtMs: 1,
    };
    const capsuleScope: ChatLocalKnowledgeScope = {
      kind: "capsule",
      capsuleId: "cap-1" as never,
      connectedAtMs: 2,
    };

    await fetchHealth();
    await fetchConfig();
    await fetchWorkflows();
    await setupGateway({ baseUrl: "https://llm.example/v1", apiKey: "secret" });
    await runGatewayReadiness("model-a", { includeDeepProbes: true });
    await cancelRun("run 1");
    await fetchRunReport("run 1");
    await applyRun("run 1");
    await fetchEvidenceList();
    await fetchEvidenceList({ workspace: "/repo", date: "", workflow: "verify", model: "model-a" });
    await fetchEvidenceManifest("run 1");
    await createProject({ path: "/repo", name: "Repo" });
    await updateProject("/repo", { favorite: true });
    await createChat({ projectPath: "/repo", title: "Release", selectedModel: "model-a" });
    await updateChat("chat 1", { title: "Renamed" });
    await updateChatConnectedScopes("chat 1", [fileScope]);
    await updateChatLocalKnowledgeScope("chat 1", capsuleScope);
    await updateChatLocalKnowledgeScopes("chat 1", [capsuleScope]);
    await fetchChatMessages("chat 1", "/repo");
    await createChatMessage({
      chatId: "chat 1",
      projectPath: "/repo",
      role: "user",
      content: "hello",
      timestamp: 3,
    });
    await patchChatMessage("msg 1", "chat 1", "/repo", { shortResult: "patched" });
    await createDesktopChat({ projectPath: "/repo", title: "Desktop", modelId: "model-a" });
    await sendDesktopChat({
      chatId: "chat 1",
      projectPath: "/repo",
      content: "hello",
      modelId: "model-a",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/config",
      expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/evidence",
      expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/gateway/setup",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/gateway/readiness",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
        body: JSON.stringify({ modelId: "model-a", options: { includeDeepProbes: true } }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/chats?id=chat%201",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ connectedScopes: [fileScope] }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/chats?id=chat%201",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ localKnowledgeScopes: [capsuleScope] }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/chats/messages?chatId=chat+1&projectPath=%2Frepo",
      expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/chats/messages?id=msg+1&chatId=chat+1&projectPath=%2Frepo",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ shortResult: "patched" }),
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      }),
    );
  });

  it("falls back to default grounding limits when older config responses omit them", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ config: null, configPresent: false }))),
    );

    await expect(fetchConfig()).resolves.toMatchObject({
      effectiveGroundingLimits: DEFAULT_GROUNDING_LIMITS,
    });
  });

  it("throws typed ApiError instances without exposing unparseable response bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ error: { code: "BAD_REQUEST", message: "Nope" } }, 400),
        )
        .mockResolvedValueOnce(new Response("plain secret body", { status: 500 })),
    );

    await expect(fetchHealth()).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Nope",
      status: 400,
    } satisfies Partial<ApiError>);
    await expect(fetchHealth()).rejects.toMatchObject({
      code: "INTERNAL",
      message: "HTTP 500",
      status: 500,
    } satisfies Partial<ApiError>);
  });

  it.each([
    { sent: "a".repeat(32), kept: true },
    { sent: "A".repeat(32), kept: false },
    { sent: "a".repeat(31), kept: false },
    { sent: 42, kept: false },
  ])(
    "keeps a health instance identity only in its closed shape (#4370): $sent",
    async ({ sent, kept }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(jsonResponse({ status: "ok", version: "1.0.0", instanceId: sent })),
        ),
      );
      const health = await fetchHealth();
      expect(health.instanceId).toBe(kept ? sent : undefined);
      expect("instanceId" in health).toBe(kept);
    },
  );

  // A real server answers with its diagnostics block, and the identity must survive it. The body is
  // typed by the contract the server's health producer returns (`HealthResponse`), not hand-reduced.
  const INSTANCE = "0123456789abcdef".repeat(2);
  const REAL_HEALTH: HealthResponse = {
    status: "ok",
    version: "1.4.0",
    diagnostics: {
      readiness: "ready",
      reasons: [],
      writer: "production-file",
      lostEvents: 0,
    },
    memory: { readiness: "ready", reason: "none" },
    instanceId: INSTANCE,
  };

  it("keeps the server instance identity next to valid diagnostics and memory (#4370)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(REAL_HEALTH))),
    );
    const health = await fetchHealth();
    expect(health.instanceId).toBe(INSTANCE);
    expect(health.diagnostics).toEqual(REAL_HEALTH.diagnostics);
    expect(health.memory).toEqual(REAL_HEALTH.memory);
    expect(health.diagnosticsInvalid).toBeUndefined();
  });

  it("keeps the server instance identity when the diagnostics block is invalid (#4370)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(jsonResponse({ ...REAL_HEALTH, diagnostics: { readiness: "unknown" } })),
      ),
    );
    const health = await fetchHealth();
    expect(health.instanceId).toBe(INSTANCE);
    expect(health.diagnosticsInvalid).toBe(true);
    expect(health.diagnostics).toBeUndefined();
  });

  it("drops only an identity outside its closed shape and keeps the rest of the snapshot (#4370)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ ...REAL_HEALTH, instanceId: "NOT-AN-ID" }))),
    );
    const health = await fetchHealth();
    expect("instanceId" in health).toBe(false);
    expect(health.diagnostics).toEqual(REAL_HEALTH.diagnostics);
    expect(health.memory).toEqual(REAL_HEALTH.memory);
  });

  it("dispatches real SSE token, done, error, and cancellation events", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        streamResponse(
          [
            "event: token",
            'data: {"text":"Hel"}',
            "event: token",
            'data: {"text":"lo"}',
            "event: done",
            'data: {"chat":{"id":"chat-1"},"messages":[]}',
            "event: error",
            'data: {"code":"MODEL","message":"model failed"}',
            "event: cancelled",
            "data: {}",
            "",
          ].join("\n"),
        ),
      ),
    );
    stubFetchWithoutChatPage(fetchMock);
    const handlers = {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onCancelled: vi.fn(),
    };

    await sendDesktopChatStream(
      { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" },
      new AbortController().signal,
      handlers,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/desktop/chat/stream",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Accept: "text/event-stream",
          "x-keiko-chat-model-scope": "turn",
          "X-Keiko-CSRF": "1",
        }),
      }),
    );
    expect(handlers.onToken).toHaveBeenNthCalledWith(1, "Hel");
    expect(handlers.onToken).toHaveBeenNthCalledWith(2, "lo");
    expect(handlers.onDone).toHaveBeenCalledWith({ chat: { id: "chat-1" }, messages: [] });
    expect(handlers.onError).toHaveBeenCalledWith({ code: "MODEL", message: "model failed" });
    expect(handlers.onCancelled).toHaveBeenCalledTimes(1);
  });

  it("passes the model-status notices on, and a stream without a listener ignores them", async () => {
    const body = [
      "event: model-status",
      'data: {"state":"retrying"}',
      "event: token",
      'data: {"text":"Hi"}',
      "event: model-status",
      'data: {"state":"recovered"}',
      "event: done",
      'data: {"chat":{"id":"chat-1"},"messages":[]}',
      "",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(streamResponse(body))),
    );
    const request = { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" };
    const handlers = {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onCancelled: vi.fn(),
      onModelStatus: vi.fn(),
    };
    await sendDesktopChatStream(request, new AbortController().signal, handlers);
    expect(handlers.onModelStatus.mock.calls).toEqual([["retrying"], ["recovered"]]);
    expect(handlers.onToken).toHaveBeenCalledWith("Hi");

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(streamResponse(body))),
    );
    const { onModelStatus: _ignored, ...withoutListener } = handlers;
    await sendDesktopChatStream(request, new AbortController().signal, withoutListener);
    expect(withoutListener.onError).not.toHaveBeenCalled();
  });

  it("never passes a malformed model-status notice on", async () => {
    const request = { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" };
    for (const data of ["null", "{}", '{"state":"waiting"}', '{"state":"retrying","attempt":2}']) {
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(streamResponse(["event: model-status", `data: ${data}`, ""].join("\n"))),
        ),
      );
      const handlers = {
        onToken: vi.fn(),
        onDone: vi.fn(),
        onError: vi.fn(),
        onCancelled: vi.fn(),
        onModelStatus: vi.fn(),
      };
      await expect(
        sendDesktopChatStream(request, new AbortController().signal, handlers),
      ).rejects.toThrow("invalid event");
      expect(handlers.onModelStatus).not.toHaveBeenCalled();
    }
  });

  it("passes count-only model progress on and rejects a frame that carries more", async () => {
    const request = { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" };
    const frames = (data: string): string =>
      [
        "event: model-progress",
        `data: ${data}`,
        "event: token",
        'data: {"text":"Hi"}',
        "event: done",
        'data: {"chat":{"id":"chat-1"},"messages":[]}',
        "",
      ].join("\n");
    const handlers = (): {
      readonly onToken: () => void;
      readonly onDone: () => void;
      readonly onError: () => void;
      readonly onCancelled: () => void;
      readonly onModelProgress: ReturnType<typeof vi.fn<(progress: unknown) => void>>;
    } => ({
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onCancelled: vi.fn(),
      onModelProgress: vi.fn<(progress: unknown) => void>(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(streamResponse(frames('{"step":2,"chars":640}')))),
    );
    const accepted = handlers();
    await sendDesktopChatStream(request, new AbortController().signal, accepted);
    expect(accepted.onModelProgress.mock.calls).toEqual([[{ step: 2, chars: 640 }]]);
    for (const data of ['{"step":0,"chars":1}', '{"step":1,"chars":1,"text":"leak"}']) {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(streamResponse(frames(data)))),
      );
      const refused = handlers();
      await expect(
        sendDesktopChatStream(request, new AbortController().signal, refused),
      ).rejects.toThrow("invalid event");
      expect(refused.onModelProgress).not.toHaveBeenCalled();
    }
  });

  it("allows explicit capability fallback but preserves ambiguous null-body failures", async () => {
    stubFetchWithoutChatPage(
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ error: { code: "STREAMING_UNSUPPORTED", message: "buffered only" } }, 409),
        )
        .mockResolvedValueOnce(
          new Response(null, {
            headers: {
              "Content-Type": "text/event-stream",
              "X-Keiko-Correlation-Id": "null-body-boundary",
            },
          }),
        ),
    );
    const handlers = {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onCancelled: vi.fn(),
    };
    const input = { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" };

    await expect(
      sendDesktopChatStream(input, new AbortController().signal, handlers),
    ).rejects.toBeInstanceOf(StreamingUnavailableError);
    const missingBody = sendDesktopChatStream(input, new AbortController().signal, handlers);
    await expect(missingBody).rejects.toBeInstanceOf(ApiError);
    await expect(missingBody).rejects.not.toBeInstanceOf(StreamingUnavailableError);
    await expect(missingBody).rejects.toMatchObject({
      code: "INTERNAL",
      message: "Response body was null.",
      correlationId: "null-body-boundary",
    });
  });
});

// #3532: `/api/health` carries the Activity Log readiness. The UI keeps a snapshot only when it
// passes the closed contract, so a malformed one can never be rendered as a real state.
describe("fetchHealth diagnostic readiness", () => {
  const degraded = {
    readiness: "degraded",
    reasons: ["storage-pressure"],
    writer: "production-file",
    lostEvents: 3,
  };

  function stubHealth(diagnostics: unknown): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ status: "ok", version: "1.0.0", diagnostics }))),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a readiness snapshot that passes the closed contract", async () => {
    stubHealth(degraded);

    await expect(fetchHealth()).resolves.toEqual({
      status: "ok",
      version: "1.0.0",
      diagnostics: degraded,
    });
  });

  it.each([
    ["an unknown state", { ...degraded, readiness: "fine" }, "readiness-value"],
    ["an unknown reason", { ...degraded, reasons: ["disk-on-fire"] }, "snapshot-shape"],
    ["a degraded state without a reason", { ...degraded, reasons: [] }, "snapshot-shape"],
    ["a ready state that names a reason", { ...degraded, readiness: "ready" }, "snapshot-shape"],
    ["a negative lost-event count", { ...degraded, lostEvents: -1 }, "snapshot-shape"],
    ["a string", "degraded", "snapshot-shape"],
  ])(
    "drops %s, keeps the version, and exposes unavailable diagnostics",
    async (_label, diagnostics, diagnosticsInvalidReason) => {
      stubHealth(diagnostics);

      await expect(fetchHealth()).resolves.toEqual({
        status: "ok",
        version: "1.0.0",
        diagnosticsInvalid: true,
        diagnosticsInvalidReason,
      });
    },
  );
});

// #4681: Chat turns streamed outside the connection pool, so four Workbench streams and two Chats
// held all six browser connections and a Workbench Stop waited until a Chat answer ended.
describe("a streaming Chat turn and the browser connection pool", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetBrowserStreamCapacityForTests();
    vi.unstubAllGlobals();
  });

  it("takes a pool slot, says it waits while every slot is held, and gives it back when it ends", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    const held = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING }, () =>
      admitDirectBrowserStream(() => undefined),
    );
    const fetchMock = vi.fn(() =>
      Promise.resolve(streamResponse(["event: cancelled", "data: {}", ""].join("\n"))),
    );
    stubFetchWithoutChatPage(fetchMock);
    const handlers = {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      onCancelled: vi.fn(),
      onConnectionWaiting: vi.fn(),
    };

    const turn = sendDesktopChatStream(
      { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" },
      new AbortController().signal,
      handlers,
    );
    await vi.advanceTimersByTimeAsync(STREAM_WAITING_THRESHOLD_MS + 1_000);
    expect(handlers.onConnectionWaiting).toHaveBeenCalledWith(true);
    expect(fetchMock).not.toHaveBeenCalled();

    held[0]?.release();
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await turn;

    expect(handlers.onConnectionWaiting).toHaveBeenLastCalledWith(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(handlers.onCancelled).toHaveBeenCalledOnce();
    // The turn's slot is free again: a further stream is admitted.
    const admitted = vi.fn();
    const next = admitDirectBrowserStream(admitted);
    await vi.waitFor(() => {
      expect(admitted).toHaveBeenCalledOnce();
    });
    for (const admission of [...held, next]) admission.release();
  });

  // Codex review of #4681: a turn cancelled just as it received its slot threw before it could give
  // the slot back, so every later stream stayed queued. The cancellation lands exactly at the grant:
  // when the admission stops listening for it.
  it("gives its slot back when it is cancelled at the moment it receives it", async () => {
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    const held = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING }, () =>
      admitDirectBrowserStream(() => undefined),
    );
    const fetchMock = vi.fn();
    stubFetchWithoutChatPage(fetchMock);
    const controller = new AbortController();
    const { signal } = controller;
    const stopListening = signal.removeEventListener.bind(signal);
    signal.removeEventListener = (
      ...args: Parameters<AbortSignal["removeEventListener"]>
    ): void => {
      stopListening(...args);
      if (args[0] === "abort") controller.abort();
    };

    const turn = sendDesktopChatStream(
      { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" },
      signal,
      { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn(), onCancelled: vi.fn() },
    );
    held[0]?.release();

    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
    // The slot it was given is free again: a further stream is admitted, not left waiting.
    const admitted = vi.fn();
    const next = admitDirectBrowserStream(admitted);
    await vi.waitFor(() => {
      expect(admitted).toHaveBeenCalledOnce();
    });
    for (const admission of [...held, next]) admission.release();
  });

  it("ends a turn cancelled while it waits without opening a connection", async () => {
    vi.stubGlobal("navigator", { locks: createOriginLocksFixture() });
    const held = Array.from({ length: PERSISTENT_STREAM_CONNECTION_CEILING }, () =>
      admitDirectBrowserStream(() => undefined),
    );
    const fetchMock = vi.fn();
    stubFetchWithoutChatPage(fetchMock);
    const controller = new AbortController();

    const turn = sendDesktopChatStream(
      { chatId: "chat-1", projectPath: "/repo", content: "hi", modelId: "model-a" },
      controller.signal,
      { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn(), onCancelled: vi.fn() },
    );
    controller.abort();

    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
    for (const admission of held) admission.release();
  });
});
