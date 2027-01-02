import { chatTurnEndAnswerFingerprint } from "@oscharko-dev/keiko-contracts/bff-wire";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  createDefaultChatCapability,
  parseGatewayConfig,
  type GatewayConfig,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { ContextOverflowError } from "@oscharko-dev/keiko-security/errors/gateway";
import { adoptReportedContextWindow } from "./gateway-context-window.js";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  acceptedGitChangeChatMode,
  applyGitChangeDescription,
  chatTurnShapeFields,
  captureDesktopChatExecutionAdmission,
  createHandleGitChangeApproveDescription,
  createHandleGitChangeApplyDescription,
  createHandleGitChangeReviewDescription,
  handleCreateDesktopChat,
  handleRegenerateDesktopChat,
  handleSendDesktopChat,
  parseClientTurnId,
  parseExpectedGroundingScopeIdentity,
} from "./chat-handlers.js";
import {
  buildRedactor,
  buildUiHandlerDeps,
  currentConversationReady,
  type UiHandlerDeps,
} from "./deps.js";
import {
  ensureOnDemandConversationReadiness,
  stopConfiguredConversationReadiness,
} from "./gateway-readiness.js";
// Final-audit F5 (#3400): the production-composition proof for the Chat apply path reuses the
// SAME real fixture and route handlers prDescriptionRoutes.test.ts already proves a full
// preview -> approve -> apply round trip against (a real git repo, a real GitHub-shaped body-only
// PATCH capture) — never a second, hand-rolled description-service fixture.
import { DescriptionFixture } from "./gitDelivery/prDescriptionTestSupport.js";
import {
  createHandlePrDescriptionApprove,
  createHandlePrDescriptionPreview,
  type PrDescriptionRouteOptions,
} from "./gitDelivery/prDescriptionRoutes.js";
import { permittedGitDeliveryAuthority } from "./gitDelivery/runBoundAuthority.test-support.js";
import type { ChatGitChangeScope } from "./store/index.js";
import type { ServerDiagnosticRecord, ServerDiagnosticSink } from "./diagnostics-log.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { RouteContext } from "./routes.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  initializeGitChangeDescriptionFixture,
} from "./gitChangeChatTestSupport.js";
import { canonicalChatTurnGroundingScopeIdentity } from "./chat-turn-identity.js";
import { modelIdEvidence } from "./observability/model-id-evidence.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { githubComOrigin, githubOriginDigest } from "./github/repositoryOrigin.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";

function deferredActivity(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}
// A model id reaches a rejection line only as its digest (#3557 review), from the producer itself.
const BREAKER_CHAT_DIGEST = modelIdEvidence("breaker-chat").modelIdDigest;
describe("Git change Chat mode selection", () => {
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "preserves the explicit %s selection under the Coding ceiling",
    (mode) => {
      const deps = {
        codingRuntimeDeploymentCeiling: "autonomous-delivery" as const,
        memoryDeploymentCeiling: "governed-assist" as const,
      };
      expect(
        acceptedGitChangeChatMode(deps, {
          memory: { enabled: false, budgetTokens: 0, mode, context: {} },
        }),
      ).toBe(mode);
    },
  );

  it.each([undefined, "governed-assist", "supervised-coding"] as const)(
    "retains the Coding ceiling %s even when Memory permits full access",
    (ceiling) => {
      const deps = {
        ...(ceiling === undefined ? {} : { codingRuntimeDeploymentCeiling: ceiling }),
        memoryDeploymentCeiling: "autonomous-delivery" as const,
      };
      expect(
        acceptedGitChangeChatMode(deps, {
          memory: {
            enabled: false,
            budgetTokens: 0,
            mode: "autonomous-delivery",
            context: {},
          },
        }),
      ).toBe(ceiling ?? "governed-assist");
    },
  );

  it("does not infer acceptance when the request has no selected mode", () => {
    expect(
      acceptedGitChangeChatMode(
        { codingRuntimeDeploymentCeiling: "autonomous-delivery" },
        { memory: undefined },
      ),
    ).toBeUndefined();
  });
});

const VALID_GROUNDING_SCOPE_IDENTITY = `gsi-v1:${"a".repeat(64)}`;
const INVALID_CLIENT_TURN_ID = {
  status: 400,
  body: {
    error: {
      code: "BAD_REQUEST",
      message: "clientTurnId must be a bounded non-blank string.",
    },
  },
} as const;

describe("parseClientTurnId", (): void => {
  it("preserves bounded opaque identifiers without normalizing their identity", (): void => {
    const paddedOpaqueId = "  opaque-id  ";
    const maximumLengthId = "x".repeat(MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS);

    expect(parseClientTurnId(undefined)).toBeUndefined();
    expect(parseClientTurnId(paddedOpaqueId)).toBe(paddedOpaqueId);
    expect(parseClientTurnId(maximumLengthId)).toBe(maximumLengthId);
  });

  it.each([
    null,
    "",
    " \t\r\n",
    "\u00a0\ufeff\u3000",
    "x".repeat(MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS + 1),
  ])("rejects an invalid identifier %#", (value): void => {
    expect(parseClientTurnId(value)).toEqual(INVALID_CLIENT_TURN_ID);
  });
});

describe("parseExpectedGroundingScopeIdentity", (): void => {
  it("passes through an omitted or valid server-issued identity", (): void => {
    expect(parseExpectedGroundingScopeIdentity(undefined)).toBeUndefined();
    expect(parseExpectedGroundingScopeIdentity(VALID_GROUNDING_SCOPE_IDENTITY)).toBe(
      VALID_GROUNDING_SCOPE_IDENTITY,
    );
  });

  it.each([null, "", "gsi-v1:not-a-digest", `gsi-v1:${"a".repeat(63)}`, { value: "forged" }])(
    "rejects an invalid or forged identity %#",
    (value): void => {
      expect(parseExpectedGroundingScopeIdentity(value)).toEqual({
        status: 400,
        body: {
          error: {
            code: "BAD_REQUEST",
            message: "expectedGroundingScopeIdentity must be a valid server-issued identity.",
          },
        },
      });
    },
  );
});

function requestContext(body: Record<string, unknown>, correlationId?: string): RouteContext {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body), "utf8")]), {
    headers: {},
  });
  const res = {
    destroyed: false,
    closed: false,
    writableEnded: false,
    once(): void {
      // The exercised handler does not register response events on this deterministic stub.
    },
    off(): void {
      // The exercised handler does not unregister response events on this deterministic stub.
    },
  };
  return {
    correlationId,
    req: req as unknown as IncomingMessage,
    res: res as unknown as ServerResponse,
    params: {},
    url: new URL("http://127.0.0.1/api/desktop/chat"),
  };
}

function gatewayErrorCode(result: Awaited<ReturnType<typeof handleSendDesktopChat>>): unknown {
  const body = result.body as { readonly error?: { readonly code?: unknown } };
  return body.error?.code;
}

interface GatewayBreakerFixture {
  readonly root: string;
  readonly projectPath: string;
  readonly chatId: string;
  readonly deps: UiHandlerDeps;
}

function configureBreakerGateway(deps: UiHandlerDeps): void {
  const runtimeConfig = deps.gatewayConfig;
  if (runtimeConfig === undefined) throw new Error("expected runtime gateway config");
  runtimeConfig.set(
    parseGatewayConfig({
      providers: [
        {
          modelId: "breaker-chat",
          baseUrl: "https://provider.example.invalid/v1",
          apiKey: "fake-test-key",
          timeoutMs: 5_000,
          maxRetries: 0,
          retryBaseDelayMs: 1,
        },
      ],
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 1 },
      // These tests pin one dispatch per request and the breaker shared across requests. A Chat
      // send now rides out an outage (owner decision 2026-12-12); a window of 0, the documented
      // operator setting for fail-fast, keeps each request to its own attempt here. The outage
      // behaviour itself is pinned in gateway.peak-hour.test.ts and desktop-chat-handlers.test.ts.
      codingOutageWindowMs: 0,
    }),
    true,
  );
  runtimeConfig.recordVerifiedCapability(
    "breaker-chat",
    { conversationReady: true },
    new Date().toISOString(),
    runtimeConfig.generation(),
  );
  expect(currentConversationReady(deps, "breaker-chat")).toBe(true);
}

async function createGatewayBreakerFixture(): Promise<GatewayBreakerFixture> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-breaker-"));
  const projectPath = join(root, "repo");
  let deps: UiHandlerDeps | undefined;
  try {
    mkdirSync(projectPath);
    deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence"),
      // Keiko's data folder sits beside the project, never around it (#4847).
      uiDbPath: join(root, "data", "ui.db"),
      env: {},
    });
    configureBreakerGateway(deps);
    deps.store.createProject(projectPath, "repo");
    const chat = deps.store.createChat(projectPath, "Breaker", "breaker-chat");
    return { root, projectPath, chatId: chat.id, deps };
  } catch (error) {
    try {
      await deps?.dispose?.();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    throw error;
  }
}

async function disposeGatewayBreakerFixture(fixture: GatewayBreakerFixture): Promise<void> {
  try {
    await fixture.deps.dispose?.();
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

async function sendBreakerChat(
  fixture: GatewayBreakerFixture,
  content: string,
  correlationId?: string,
  memoryMode?: "governed-assist" | "supervised-coding" | "autonomous-delivery",
): Promise<Awaited<ReturnType<typeof handleSendDesktopChat>>> {
  return handleSendDesktopChat(
    requestContext(
      {
        chatId: fixture.chatId,
        projectPath: fixture.projectPath,
        modelId: "breaker-chat",
        content,
        ...(memoryMode === undefined
          ? {}
          : { memory: { enabled: false, budgetTokens: 0, mode: memoryMode, context: {} } }),
      },
      correlationId,
    ),
    fixture.deps,
  );
}

describe("desktop chat production gateway reuse", () => {
  it("logs the returned grounding rejection instead of concurrent model unreadiness", async () => {
    const fixture = await createGatewayBreakerFixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      fixture.deps.gatewayConfig?.clearVerifiedCapability("breaker-chat");
      const chat = fixture.deps.store.updateChat(fixture.chatId, {
        connectedScope: {
          kind: "workspace-root",
          relativePaths: [],
          connectedAtMs: 42,
        },
      });

      const result = captureDesktopChatExecutionAdmission(
        {
          chatId: fixture.chatId,
          projectPath: fixture.projectPath,
          content: "body must stay out of evidence",
          modelId: "breaker-chat",
          documentContext: [],
          attachments: [],
          memory: undefined,
          discussionMode: undefined,
        },
        chat,
        "breaker-chat",
        fixture.deps,
        { operation: "chat.send.rejected", correlationId: "corr-grounding-changed" },
      );

      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "GROUNDING_SCOPE_CHANGED" } },
      });
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "gateway",
          op: "chat.send.rejected",
          correlationId: "corr-grounding-changed",
          status: 409,
          errorKind: "invalid-request",
          extra: {
            reason: "grounding-scope",
            modelKind: "chat",
            modelIdDigest: BREAKER_CHAT_DIGEST,
            completeness: "complete",
            loss: "none",
          },
        }),
      );
      expect(JSON.stringify(sink.events)).not.toContain("body must stay out of evidence");
    } finally {
      resetServerLogger();
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it.each([undefined, "breaker-chat"])(
    "opens an empty Chat with selection %s before its first model check",
    async (modelId) => {
      const fixture = await createGatewayBreakerFixture();
      try {
        await stopConfiguredConversationReadiness(fixture.deps);
        fixture.deps.gatewayConfig?.clearVerifiedCapability("breaker-chat");
        const fetchSpy = vi.fn();
        vi.stubGlobal("fetch", fetchSpy);
        const result = await handleCreateDesktopChat(
          requestContext({ modelId, projectPath: fixture.projectPath }),
          fixture.deps,
        );
        expect(result).toMatchObject({
          status: 201,
          body: { chat: { selectedModel: "breaker-chat" }, messages: [] },
        });
        expect(currentConversationReady(fixture.deps, "breaker-chat")).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        await disposeGatewayBreakerFixture(fixture);
      }
    },
  );

  it.each(["explicit", "fallback", "program", "replay", "registered"])(
    "refuses Keiko's data folder before Chat registration (%s)",
    async (selection) => {
      const fixture = await createGatewayBreakerFixture();
      const data = join(fixture.root, selection === "explicit" ? "data" : "private-memory");
      mkdirSync(data, { recursive: true });
      if (selection !== "explicit") vi.stubEnv("KEIKO_MEMORY_DIR", data);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      if (selection === "program") vi.stubEnv("KEIKO_LAUNCH_FROM_PROGRAM_FOLDER", "1");
      const cwd = vi
        .spyOn(process, "cwd")
        .mockReturnValue(selection === "explicit" ? fixture.projectPath : data);
      try {
        fixture.deps.store.deleteProject(fixture.projectPath);
        if (selection === "registered") fixture.deps.store.createProject(data, "previous");
        const before = fixture.deps.store.listProjects();
        const body = selection === "explicit" ? { projectPath: data } : {};
        const replay =
          selection === "replay"
            ? { creationRequestId: "6f3a5db7-9adc-4944-9560-85978b395193" }
            : {};
        const result = await handleCreateDesktopChat(
          requestContext({ ...body, ...replay }, "chat-folder-selection"),
          fixture.deps,
        );
        expect(result.status).toBe(403);
        expect(fixture.deps.store.listProjects()).toEqual(before);
        const denials = sink.events.filter((event) => event.op === "workspace.root.denied");
        expect(denials).toHaveLength(1);
        expect(denials[0]).toMatchObject({
          correlationId: "chat-folder-selection",
          errorKind: "authority-denied",
          extra: { reason: "keiko-data-folder" },
        });
        expect(JSON.stringify(sink.events)).not.toContain(data);
      } finally {
        cwd.mockRestore();
        resetServerLogger();
        vi.unstubAllEnvs();
        await disposeGatewayBreakerFixture(fixture);
      }
    },
  );

  it("checks a registered Chat alias inside the data folder before adopting it", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      const link = join(fixture.root, "data", "link");
      symlinkSync(fixture.root, link, process.platform === "win32" ? "junction" : "dir");
      fixture.deps.store.deleteProject(fixture.projectPath);
      const alias = join(link, "repo");
      fixture.deps.store.createProject(alias, "old");
      const result = await handleCreateDesktopChat(
        requestContext({ projectPath: fixture.projectPath }),
        fixture.deps,
      );
      expect(result.status).toBe(403);
      expect(fixture.deps.store.listChats(alias)).toEqual([]);
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  // ADR-0121 D9: a folder package and a desktop installation run inside their program folder. A
  // person who has chosen no folder still gets a Chat there (refusing it left New chat dead on
  // every fresh installation), and the folder that keeps it is listed unreadable, so it is never a
  // window's starting folder. Without the launcher's declaration the same folder stays readable.
  it.each([
    { declared: "1", readable: false },
    { declared: undefined, readable: true },
  ])(
    "keeps a first Chat under the launch folder, readable=$readable when the program folder is declared as $declared",
    async ({ declared, readable }) => {
      const fixture = await createGatewayBreakerFixture();
      const launchFolder = join(fixture.root, "program");
      mkdirSync(launchFolder);
      if (declared !== undefined) vi.stubEnv("KEIKO_LAUNCH_FROM_PROGRAM_FOLDER", declared);
      // Only the program-folder declaration varies here: Keiko's runtime state lives elsewhere, as
      // a launch folder holding `<cwd>/.keiko` is refused by the data-folder rule (#4847).
      vi.stubEnv("KEIKO_STATE_DIR", join(fixture.root, "state"));
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(launchFolder);
      try {
        fixture.deps.store.deleteProject(fixture.projectPath);
        const result = await handleCreateDesktopChat(requestContext({}), fixture.deps);
        expect(result).toMatchObject({
          status: 201,
          body: { project: { path: launchFolder, available: true, readable } },
        });
        expect(fixture.deps.store.listProjects().map((project) => project.path)).toEqual([
          launchFolder,
        ]);
      } finally {
        cwd.mockRestore();
        vi.unstubAllEnvs();
        await disposeGatewayBreakerFixture(fixture);
      }
    },
  );

  // The UI resolves a Chat's project in the project list, so the payload folder that keeps a
  // folderless Chat stays listed (unreadable), whatever the launcher declared.
  it("keeps a first Chat under a standalone payload folder listed and unreadable", async () => {
    const fixture = await createGatewayBreakerFixture();
    const payloadApp = join(fixture.root, "Keiko", "system", "Keiko", "app");
    mkdirSync(payloadApp, { recursive: true });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(payloadApp);
    try {
      fixture.deps.store.deleteProject(fixture.projectPath);
      const result = await handleCreateDesktopChat(requestContext({}), fixture.deps);
      expect(result).toMatchObject({
        status: 201,
        body: {
          project: { path: payloadApp, available: true, readable: false },
          projects: [{ path: payloadApp, readable: false }],
        },
      });
    } finally {
      cwd.mockRestore();
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("never picks a payload folder as the default project of a new Chat", async () => {
    const fixture = await createGatewayBreakerFixture();
    const payloadApp = join(fixture.root, "Keiko159", "system", "Keiko", "app");
    mkdirSync(payloadApp, { recursive: true });
    try {
      fixture.deps.store.deleteProject(fixture.projectPath);
      fixture.deps.store.createProject(payloadApp);
      fixture.deps.store.createProject(fixture.projectPath);
      const result = await handleCreateDesktopChat(requestContext({}), fixture.deps);
      expect(result).toMatchObject({
        status: 201,
        body: { project: { path: fixture.projectPath, readable: true } },
      });
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("still requires a configured chat model to open a Chat", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      await stopConfiguredConversationReadiness(fixture.deps);
      fixture.deps.gatewayConfig?.set(undefined, false);
      const result = await handleCreateDesktopChat(
        requestContext({ projectPath: fixture.projectPath }),
        fixture.deps,
      );
      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("keeps user content off the provider while initializing an unready model before chat admission", async () => {
    const fixture = await createGatewayBreakerFixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      fixture.deps.gatewayConfig?.clearVerifiedCapability("breaker-chat");
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      await ensureOnDemandConversationReadiness(
        fixture.deps,
        "breaker-chat",
        "corr-initialize-unready",
      );
      const initializationCalls = fetchSpy.mock.calls.length;

      const created = await handleCreateDesktopChat(
        requestContext(
          {
            modelId: "breaker-chat",
            projectPath: fixture.projectPath,
            title: "private empty chat title",
          },
          "corr-create-unready",
        ),
        fixture.deps,
      );
      const rejected = await sendBreakerChat(
        fixture,
        "must not leave the server",
        "corr-send-unready",
      );

      expect(created).toMatchObject({
        status: 201,
        body: { chat: { selectedModel: "breaker-chat" }, messages: [] },
      });
      expect(rejected).toEqual({
        status: 400,
        body: {
          error: {
            code: "CONVERSATION_MODEL_NOT_READY",
            message:
              "The selected model is not activated or failed its readiness check. Open Settings > Models and activate the model.",
          },
        },
      });
      // Configuration-owned initialization above sends only the static readiness prompt.
      // Local creation and rejected inference both leave the provider untouched.
      expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(fetchSpy).toHaveBeenCalledTimes(initializationCalls);
      for (const call of fetchSpy.mock.calls) {
        const init = call[1] as { body?: unknown } | undefined;
        const body = typeof init?.body === "string" ? init.body : "";
        expect(body).not.toContain("must not leave the server");
        expect(body).not.toContain("private empty chat title");
      }
      expect(
        fixture.deps.gatewayConfig?.verifiedCapability("breaker-chat")?.fields.conversationReady,
      ).not.toBe(true);
      expect(JSON.stringify(rejected.body)).not.toContain("must not leave the server");
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "gateway",
          op: "chat.creation.opened",
          correlationId: "corr-create-unready",
          extra: {
            modelIdDigest: BREAKER_CHAT_DIGEST,
            readinessObservation: "not-ready",
            completeness: "complete",
            loss: "none",
          },
        }),
      );
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "gateway",
          op: "chat.send.rejected",
          correlationId: "corr-send-unready",
          status: 400,
          errorKind: "unavailable",
          extra: {
            reason: "readiness",
            modelKind: "chat",
            modelIdDigest: BREAKER_CHAT_DIGEST,
            readinessObservation: "not-ready",
            completeness: "complete",
            loss: "none",
          },
        }),
      );
      expect(JSON.stringify(sink.events)).not.toContain("must not leave the server");
    } finally {
      vi.unstubAllGlobals();
      resetServerLogger();
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("logs an invalid model creation rejection with the undefined-context fallback", async () => {
    const fixture = await createGatewayBreakerFixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const rejected = await handleCreateDesktopChat(
        requestContext({
          modelId: "missing-model",
          projectPath: fixture.projectPath,
          title: "must not be created",
        }),
        fixture.deps,
      );

      expect(rejected).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
      // #3557 review finding A: "missing-model" is an unvalidated, caller-supplied request value
      // that names no model the gateway configures (only "breaker-chat" is). It must never be
      // logged raw. (This pin used to expect `modelId: "missing-model"` here, which was the
      // vulnerability itself: any caller-chosen string, PII or not, passed straight through as if
      // it were safe Activity Log evidence.) The refused candidate is still evidence, as a one-way
      // digest only, so two refused candidates stay apart (#3557 review).
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "gateway",
          op: "chat.creation.rejected",
          correlationId: UNKNOWN_CORRELATION_ID,
          status: 400,
          errorKind: "invalid-request",
          extra: {
            reason: "configuration",
            modelKind: "unknown",
            modelIdDigest: expect.stringMatching(/^[a-f0-9]{16}$/) as unknown,
            completeness: "complete",
            loss: "none",
          },
        }),
      );
      const [rejectionEvent] = sink.events.filter((event) => event.op === "chat.creation.rejected");
      expect(rejectionEvent?.extra).not.toHaveProperty("modelId");
      expect(JSON.stringify(sink.events)).not.toContain("missing-model");
    } finally {
      resetServerLogger();
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("digests a configured model id that is not itself body-free when opening the chat", async () => {
    // A date-bearing registry id can be a valid selection, but only its digest may reach the log.
    const fixture = await createGatewayBreakerFixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      await stopConfiguredConversationReadiness(fixture.deps);
      const runtimeConfig = fixture.deps.gatewayConfig;
      if (runtimeConfig === undefined) throw new Error("expected runtime gateway config");
      runtimeConfig.set(
        parseGatewayConfig({
          providers: [
            {
              modelId: "fixture-archive-1931-07-23",
              baseUrl: "https://provider.example.invalid/v1",
              apiKey: "fake-test-key",
              timeoutMs: 5_000,
              maxRetries: 0,
              retryBaseDelayMs: 1,
            },
          ],
          circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 1 },
        }),
        true,
      );
      // The request consumes the stored initialization state without probing this newly
      // configured provider. No user content or caller-supplied model label may reach evidence.
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const created = await handleCreateDesktopChat(
        requestContext({
          modelId: "fixture-archive-1931-07-23",
          projectPath: fixture.projectPath,
          title: "private empty chat title",
        }),
        fixture.deps,
      );

      expect(created.status).toBe(201);
      const openedEvents = sink.events.filter((event) => event.op === "chat.creation.opened");
      expect(openedEvents).toHaveLength(1);
      const opened = openedEvents[0];
      if (opened === undefined) throw new TypeError("Expected chat opening evidence.");
      const line = formatActivityLogProofLine(opened);
      expect(expectActivityLogProof("chat.creation.opened.line", line)).toMatchObject({
        readinessObservation: "unobserved",
        modelIdDigest: expect.stringMatching(/^[a-f0-9]{16}$/) as unknown,
      });
      expect(opened.extra).not.toHaveProperty("modelId");
      expect(JSON.stringify(sink.events)).not.toContain("fixture-archive-1931-07-23");
      expect(JSON.stringify(sink.events)).not.toContain("private empty chat title");
    } finally {
      vi.unstubAllGlobals();
      resetServerLogger();
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("defaults an omitted modelId to a conversation-ready chat model", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      const runtimeConfig = fixture.deps.gatewayConfig;
      if (runtimeConfig === undefined) throw new Error("expected runtime gateway config");
      runtimeConfig.set(
        parseGatewayConfig({
          providers: [
            {
              // A changed credential discards the fixture's activation of this model (owner
              // decision 2026-11-28); an unchanged one would keep it ready across the save.
              modelId: "breaker-chat",
              baseUrl: "https://provider.example.invalid/v1",
              apiKey: "fake-rotated-test-key",
              timeoutMs: 5_000,
              maxRetries: 0,
              retryBaseDelayMs: 1,
            },
            {
              modelId: "ready-chat",
              baseUrl: "https://provider.example.invalid/v1",
              apiKey: "fake-test-key",
              timeoutMs: 5_000,
              maxRetries: 0,
              retryBaseDelayMs: 1,
            },
          ],
        }),
        true,
      );
      // Only the SECOND configured chat model has a current successful probe: the optional
      // public modelId must not funnel the request into the unready first model's 400 while
      // a usable model exists.
      runtimeConfig.recordVerifiedCapability(
        "ready-chat",
        { conversationReady: true },
        new Date().toISOString(),
        runtimeConfig.generation(),
      );
      expect(currentConversationReady(fixture.deps, "ready-chat")).toBe(true);
      expect(currentConversationReady(fixture.deps, "breaker-chat")).toBe(false);

      const created = await handleCreateDesktopChat(
        requestContext({ projectPath: fixture.projectPath, title: "defaulted model" }),
        fixture.deps,
      );

      expect(created.status).toBe(201);
      const body = created.body as { readonly chat?: { readonly selectedModel?: unknown } };
      expect(body.chat?.selectedModel).toBe("ready-chat");
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("opens one shared breaker across separate route requests", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      const fetchSpy = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: "unavailable" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
      vi.stubGlobal("fetch", fetchSpy);
      for (let index = 0; index < 5; index += 1) {
        const result = await sendBreakerChat(fixture, `failure ${String(index)}`);
        expect(gatewayErrorCode(result)).toBe("GATEWAY_PROVIDER_ERROR");
        expect(fetchSpy).toHaveBeenCalledTimes(index + 1);
      }

      const rejected = await sendBreakerChat(fixture, "must fail before transport");
      expect(gatewayErrorCode(rejected)).toBe("GATEWAY_CIRCUIT_OPEN");
      // KEIKO-0353: a circuit-open failure must surface as 503 "temporarily unavailable"
      // like a transport failure does — not 502, which the pre-fix code returned because
      // CircuitOpenError has retryable=false (the breaker's internal auto-recovery signal,
      // not the client's "give up" signal).
      expect(rejected.status).toBe(503);
      expect(fetchSpy).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllGlobals();
      await disposeGatewayBreakerFixture(fixture);
    }
  });
});

// ADR-0173 D5 g9 — `chatTurnShapeFields` is the exact production formula `chat.turn.started`
// logs; these tests derive their expectations by calling it directly rather than restating the
// counting logic as a second copy that could drift from it (AGENTS.md §7).
describe("chatTurnShapeFields", () => {
  it("counts a 3-message turn by role and totals a single image attachment", () => {
    const messages = [{ role: "system" }, { role: "user" }, { role: "assistant" }];
    const attachments = [
      { kind: "image" as const, mimeType: "image/png", sizeBytes: 40_000 },
      { kind: "document" as const, mimeType: "application/pdf", sizeBytes: 12_000 },
    ];

    expect(chatTurnShapeFields(messages, attachments)).toEqual({
      messageCount: 3,
      systemCount: 1,
      userCount: 1,
      assistantCount: 1,
      toolCount: 0,
      imageAttachmentCount: 1,
      imageAttachmentBytes: 40_000,
    });
  });

  it("sums bytes across multiple image attachments and ignores an unrecognised role", () => {
    const messages = [{ role: "system" }, { role: "tool" }, { role: "unknown-role" }];
    const attachments = [
      { kind: "image" as const, mimeType: "image/png", sizeBytes: 1_000 },
      { kind: "image" as const, mimeType: "image/jpeg", sizeBytes: 2_500 },
    ];

    const fields = chatTurnShapeFields(messages, attachments);
    expect(fields.messageCount).toBe(3);
    expect(fields.systemCount).toBe(1);
    expect(fields.userCount).toBe(0);
    expect(fields.assistantCount).toBe(0);
    expect(fields.toolCount).toBe(1);
    expect(fields.imageAttachmentCount).toBe(2);
    expect(fields.imageAttachmentBytes).toBe(3_500);
  });

  it("returns zeroed counts for an empty turn", () => {
    expect(chatTurnShapeFields([], [])).toEqual({
      messageCount: 0,
      systemCount: 0,
      userCount: 0,
      assistantCount: 0,
      toolCount: 0,
      imageAttachmentCount: 0,
      imageAttachmentBytes: 0,
    });
  });
});

function turnShapeGatewayConfig(modelId: string): GatewayConfig {
  return {
    // `listConfiguredCapabilities` cross-references `capabilities` against `providers` by
    // `modelId` (`model-selection.ts`) — a capability with no matching provider entry is
    // filtered out of the registry, so `modelCapabilityRegistry` would see this model as
    // "not chat-capable" without one, even though this test never dials out to it.
    providers: [
      {
        modelId,
        baseUrl: "https://provider.example.invalid/v1",
        apiKey: "unused-test-key",
        timeoutMs: 5_000,
        maxRetries: 0,
        retryBaseDelayMs: 1,
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 1_000, halfOpenProbes: 1 },
    capabilities: [
      {
        id: modelId,
        kind: "chat",
        contextWindow: 64_000,
        maxOutputTokens: 4_096,
        toolCalling: false,
        structuredOutput: false,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: false,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "test",
        preferredUseCases: [],
        knownLimitations: [],
      },
    ],
  };
}

function turnShapeModel(): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      return Promise.resolve({
        modelId: request.modelId,
        content: "Hallo!",
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "turn-shape-test",
          promptTokens: 3,
          completionTokens: 2,
          latencyMs: 5,
          costClass: "low",
        },
      });
    },
  };
}

describe("chat.turn.started", () => {
  afterEach(() => {
    resetServerLogger();
  });

  it("logs scalar message and role counts once per turn with the request correlation id", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const modelId = "turn-shape-chat";
    const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-turn-shape-"));
    const projectPath = join(root, "repo");
    try {
      mkdirSync(projectPath);
      const store = createInMemoryUiStore();
      store.createProject(projectPath, "repo");
      const chat = store.createChat(projectPath, "Turn shape", modelId);
      const deps: UiHandlerDeps = {
        config: turnShapeGatewayConfig(modelId),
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
        modelPortFactory: () => turnShapeModel(),
        store,
      };
      // A prior completed turn — sent through the SAME production path, not hand-seeded into the
      // store — so the second turn's assembled prompt carries 4 messages: the fixed system
      // prompt, the prior user+assistant pair, and the current user message being sent. The exact
      // "3-message" formula case is covered precisely by chatTurnShapeFields above; this send only
      // needs a real, non-trivial shape to prove the wiring counts what the assembled prompt
      // actually contains, not a restated expectation.
      const priorResult = await handleSendDesktopChat(
        {
          ...requestContext({
            chatId: chat.id,
            projectPath,
            modelId,
            content: "What is on the roadmap?",
          }),
          correlationId: "turn-shape-prior",
        },
        deps,
      );
      if (priorResult.status !== 200) {
        throw new Error(
          `expected the seeded prior turn to succeed: ${JSON.stringify(priorResult)}`,
        );
      }
      const result = await handleSendDesktopChat(
        {
          ...requestContext({ chatId: chat.id, projectPath, modelId, content: "Hello there" }),
          correlationId: "turn-shape-correlation-1",
        },
        deps,
      );
      expect(result.status).toBe(200);
      const events = sink.events.filter(
        (event) =>
          event.op === "chat.turn.started" && event.correlationId === "turn-shape-correlation-1",
      );
      expect(events).toHaveLength(1);
      const [event] = events;
      if (event === undefined) throw new Error("expected a chat.turn.started event");
      expect(event.category).toBe("gateway");
      expect(event.extra).toEqual({
        messageCount: 4,
        systemCount: 1,
        userCount: 2,
        assistantCount: 1,
        toolCount: 0,
        imageAttachmentCount: 0,
        imageAttachmentBytes: 0,
        completeness: "complete",
        loss: "none",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ADR-0173 D5 g25 — the buffered `/api/desktop/chat` path used to map a GatewayError straight to
// an HTTP body with no operator diagnostic at all, unlike the SSE `/api/desktop/chat/stream` path
// (`chat-stream-handlers.test.ts` pins that side). This is the fails-before proof for the shared
// symmetry fix: before it, `events` below stayed empty on a RateLimitError.
describe("desktopChatErrorResult gateway diagnostic symmetry", () => {
  it("emits the same diagnostic shape as the streaming path on a RateLimitError", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      const events: ServerDiagnosticRecord[] = [];
      const diagnostics: ServerDiagnosticSink = {
        record: (record): void => {
          events.push(record);
        },
      };
      const deps: UiHandlerDeps = { ...fixture.deps, diagnostics };
      const fetchSpy = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: "slow down" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "2" },
          }),
        ),
      );
      vi.stubGlobal("fetch", fetchSpy);

      const result = await handleSendDesktopChat(
        {
          ...requestContext({
            chatId: fixture.chatId,
            projectPath: fixture.projectPath,
            modelId: "breaker-chat",
            content: "please respond",
          }),
          correlationId: "rate-limit-correlation-1",
        },
        deps,
      );

      expect(gatewayErrorCode(result)).toBe("GATEWAY_RATE_LIMIT");
      expect(result.status).toBe(503);
      expect(events).toHaveLength(1);
      const [event] = events;
      if (event === undefined) throw new Error("expected a diagnostic record");
      expect(event.correlationId).toBe("rate-limit-correlation-1");
      expect(event.operation).toBe("POST /api/desktop/chat");
      expect(event.source).toBe("chat.send");
      expect(event.errorClass).toBe("RateLimitError");
    } finally {
      vi.unstubAllGlobals();
      await disposeGatewayBreakerFixture(fixture);
    }
  });
});

describe("explicit session activity on regeneration", () => {
  it("protects an admitted pending regeneration and releases on cancellation", async () => {
    const fixture = await createGatewayBreakerFixture();
    const entered = deferredActivity();
    const finish = deferredActivity();
    let clock = 0;
    const registry = createSessionRegistry({ now: () => clock });
    const minted = registry.mint("regeneration-test");
    const channel = createCodingAppSessionChannel({ registry });
    const model: ModelPort = {
      call: async (request) => {
        entered.resolve();
        await finish.promise;
        return {
          modelId: request.modelId,
          content: "regenerated",
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "regeneration-test",
            promptTokens: 1,
            completionTokens: 1,
            latencyMs: 1,
            costClass: "low",
          },
        };
      },
    };
    try {
      const user = fixture.deps.store.createMessage({
        chatId: fixture.chatId,
        role: "user",
        content: "question",
        timestamp: 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
      const assistant = fixture.deps.store.createMessage({
        ...user,
        role: "assistant",
        content: "old answer",
        timestamp: 2,
      });
      const request = requestContext(
        {
          chatId: fixture.chatId,
          projectPath: fixture.projectPath,
          modelId: "breaker-chat",
          assistantMessageId: assistant.id,
        },
        "regeneration-session-test",
      );
      request.req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${minted.cookieToken}` };
      const outcome = handleRegenerateDesktopChat(request, {
        ...fixture.deps,
        codingAppSessionChannel: channel,
        modelPortFactory: () => model,
      });
      await entered.promise;
      clock = 31 * 60_000;
      const activeDuringWait = registry.inspect(minted.cookieToken);
      request.req.emit("aborted");
      finish.resolve();
      expect((await outcome).status).toBe(499);
      expect(activeDuringWait).toBeDefined();
      clock += 31 * 60_000;
      expect(registry.inspect(minted.cookieToken)).toBeUndefined();
    } finally {
      finish.resolve();
      await disposeGatewayBreakerFixture(fixture);
    }
  });
  it(
    "protects admitted Git-description work and releases before an uncooperative gateway completes",
    async () => {
      const fixture = await createGatewayBreakerFixture();
      const entered = deferredActivity();
      const finish = deferredActivity();
      let clock = 0;
      const registry = createSessionRegistry({ now: () => clock });
      const minted = registry.mint("description-test");
      const channel = createCodingAppSessionChannel({ registry });
      try {
        const description = await initializeGitChangeDescriptionFixture(fixture.projectPath);
        fixture.deps.store.updateChat(fixture.chatId, { gitChangeScopes: [description.scope] });
        const generation = description.deps.prDescriptionGeneration;
        if (generation === undefined)
          throw new TypeError("Expected description generation fixture");
        const generationDeps: UiHandlerDeps = {
          ...fixture.deps,
          ...description.deps,
          codingAppSessionChannel: channel,
          codingRuntimeDeploymentCeiling: "autonomous-delivery",
          mintDescriptionAuthority: vi.fn(),
          gitChangeDescriptionAuthorityPort: {
            current: (scope) => ({
              scope,
              effectiveMode: "governed-assist",
              expiresAt: "2100-01-01T00:00:00.000Z",
            }),
          },
          prDescriptionGeneration: {
            ...generation,
            gateway: {
              ...generation.gateway,
              chat: async (request) => {
                entered.resolve();
                await finish.promise;
                return generation.gateway.chat(request);
              },
            },
          },
        };
        const request = requestContext(
          {
            chatId: fixture.chatId,
            projectPath: fixture.projectPath,
            modelId: "breaker-chat",
            content: "Refine the description.",
            memory: { enabled: false, budgetTokens: 0, mode: "supervised-coding", context: {} },
          },
          "description-session-test",
        );
        request.req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${minted.cookieToken}` };
        const outcome = handleSendDesktopChat(request, generationDeps);
        await entered.promise;
        clock = 31 * 60_000;
        const authorityDuringWork = registry.inspect(minted.cookieToken);
        request.req.emit("aborted");
        expect(registry.inspectOperationCount(minted.cookieToken)).toBe(0);
        finish.resolve();
        expect((await outcome).status).toBe(499);
        expect(authorityDuringWork).toBeDefined();
        clock += 31 * 60_000;
        expect(registry.inspect(minted.cookieToken)).toBeUndefined();
      } finally {
        finish.resolve();
        await disposeGatewayBreakerFixture(fixture);
      }
    },
    GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  );
});

// Issue #3400 (epic #3384, contract correction 4) — a Chat turn on a git-change-connected chat
// must re-derive the server-minted description authority before any snapshot content reaches the
// Model Gateway. Before this admission gate existed, a chat carrying `gitChangeScopes` sent its
// turn straight to the gateway like any other chat; these tests prove the gate now denies it
// closed (no authority port is wired in `buildUiHandlerDeps` yet — #3399's own production-wiring
// item — so "no port" must mean "no admission", never a silent bypass) and never reaches the
// network to do so.
describe("git-change description-authority admission (#3400)", () => {
  function attachGitChangeScope(deps: UiHandlerDeps, chatId: string): void {
    deps.store.updateChat(chatId, {
      gitChangeScopes: [
        {
          kind: "git-change",
          relationshipId: "rel-1",
          remoteDigest: "d".repeat(64),
          comparisonLabel: "main...feature/x",
          baseRef: "main",
          headRef: "feature/x",
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          mergeBaseSha: "c".repeat(40),
          snapshotDigest: "e".repeat(64),
          fileCount: 1,
          totalFiles: 1,
          omittedFiles: 0,
          truncatedFiles: 0,
          descriptionStatus: "current",
          connectedAtMs: 10,
        },
      ],
    });
  }

  it("refuses an active skill on the separate Git description workflow before persistence", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      attachGitChangeScope(fixture.deps, fixture.chatId);
      const skill = fixture.deps.store.markdownSkills.import({
        fileName: "synthetic.md",
        contentBase64: Buffer.from("# Synthetic\nCheck boundaries.\n").toString("base64"),
      });
      fixture.deps.store.markdownSkills.select(fixture.chatId, skill, 0);
      const result = await sendBreakerChat(fixture, "refine description", "skill-description");
      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "SKILL_SURFACE_UNSUPPORTED" } },
      });
      expect(fixture.deps.store.listMessages(fixture.chatId)).toHaveLength(0);
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it(
    "refuses a stale source identity before persisting a Git description turn",
    async () => {
      const fixture = await createGatewayBreakerFixture();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        const original = fixture.deps.store.findChatById(fixture.chatId);
        if (original === undefined) throw new TypeError("Missing fixture chat");
        const expectedGroundingScopeIdentity = canonicalChatTurnGroundingScopeIdentity(original);
        const description = await initializeGitChangeDescriptionFixture(fixture.projectPath);
        fixture.deps.store.updateChat(fixture.chatId, { gitChangeScopes: [description.scope] });
        const result = await handleSendDesktopChat(
          requestContext(
            {
              chatId: fixture.chatId,
              projectPath: fixture.projectPath,
              content: "refine description",
              expectedGroundingScopeIdentity,
              memory: { enabled: false, budgetTokens: 0, mode: "supervised-coding", context: {} },
            },
            "stale-git-description",
          ),
          {
            ...fixture.deps,
            ...description.deps,
            codingRuntimeDeploymentCeiling: "autonomous-delivery",
            mintDescriptionAuthority: vi.fn(),
            gitChangeDescriptionAuthorityPort: {
              current: (scope) => ({
                scope,
                effectiveMode: "supervised-coding",
                expiresAt: "9999-12-31T23:59:59.999Z",
              }),
            },
          },
        );
        expect(result).toMatchObject({
          status: 409,
          body: { error: { code: "GROUNDING_SCOPE_CHANGED" } },
        });
        expect(fixture.deps.store.listMessages(fixture.chatId)).toEqual([]);
        const rejection = sink.events.find((event) => event.op === "chat.send.rejected");
        expect(rejection?.correlationId).toBe("stale-git-description");
        expect(rejection?.extra?.reason).toBe("grounding-scope");
      } finally {
        resetServerLogger();
        await disposeGatewayBreakerFixture(fixture);
      }
    },
    GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  );

  // #4885: the description prompt gets the stored words, led by the cut note, and no tool data.
  it(
    "names a cut answer to the description model and sends it no tool data",
    async () => {
      const fixture = await createGatewayBreakerFixture();
      try {
        const description = await initializeGitChangeDescriptionFixture(fixture.projectPath);
        const generation = description.deps.prDescriptionGeneration;
        if (generation === undefined)
          throw new TypeError("Expected description generation fixture");
        const { store } = fixture.deps;
        store.updateChat(fixture.chatId, { gitChangeScopes: [description.scope] });
        const said = "The risk is";
        const row = { chatId: fixture.chatId, runId: undefined, workflowId: undefined };
        const rest = { workflowStatus: undefined, shortResult: undefined, taskType: undefined };
        const user = store.createMessage({
          ...row,
          ...rest,
          role: "user",
          content: "What is the risk?",
          timestamp: 1,
        });
        const call = { id: "call-1", name: "jira_read", arguments: { jql: "key = SECRET-1" } };
        store.updateChatToolTranscript(user.id, { kind: "started", call }, "seed");
        store.updateChatToolTranscript(
          user.id,
          {
            kind: "answer-cut",
            cut: { reason: "length", answer: chatTurnEndAnswerFingerprint(said) },
          },
          "seed",
        );
        store.createMessage({ ...row, ...rest, role: "assistant", content: said, timestamp: 2 });
        const prompts: string[] = [];
        const send = handleSendDesktopChat(
          requestContext(
            {
              chatId: fixture.chatId,
              projectPath: fixture.projectPath,
              modelId: "breaker-chat",
              content: "Refine the description.",
              memory: { enabled: false, budgetTokens: 0, mode: "supervised-coding", context: {} },
            },
            "cut-git-description",
          ),
          {
            ...fixture.deps,
            ...description.deps,
            codingRuntimeDeploymentCeiling: "autonomous-delivery",
            mintDescriptionAuthority: vi.fn(),
            gitChangeDescriptionAuthorityPort: {
              current: (scope) => ({
                scope,
                effectiveMode: "governed-assist",
                expiresAt: "2100-01-01T00:00:00.000Z",
              }),
            },
            prDescriptionGeneration: {
              ...generation,
              gateway: {
                ...generation.gateway,
                chat: (request) => {
                  prompts.push(JSON.stringify(request.messages));
                  return generation.gateway.chat(request);
                },
              },
            },
          },
        );
        await send;
        expect(prompts.join("")).toContain("is not complete");
        expect(prompts.join("")).not.toContain("SECRET-1");
      } finally {
        await disposeGatewayBreakerFixture(fixture);
      }
    },
    GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  );

  it("refuses plain regeneration on a Git-scoped chat before any model call", async () => {
    const fixture = await createGatewayBreakerFixture();
    const call = vi.fn<ModelPort["call"]>().mockResolvedValue({
      modelId: "breaker-chat",
      content: "would bypass authority",
      toolCalls: [],
      structuredOutput: null,
      finishReason: "stop",
      usage: {
        requestId: "unexpected-git-regeneration",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "low",
      },
    });
    try {
      attachGitChangeScope(fixture.deps, fixture.chatId);
      const user = fixture.deps.store.createMessage({
        chatId: fixture.chatId,
        role: "user",
        content: "question",
        timestamp: 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
      const assistant = fixture.deps.store.createMessage({
        ...user,
        role: "assistant",
        content: "answer",
        timestamp: 2,
      });
      const result = await handleRegenerateDesktopChat(
        requestContext({
          chatId: fixture.chatId,
          projectPath: fixture.projectPath,
          assistantMessageId: assistant.id,
        }),
        { ...fixture.deps, modelPortFactory: () => ({ call }) },
      );
      expect(result).toMatchObject({ status: 409, body: { error: { code: "NOT_APPLIABLE" } } });
      expect(call).not.toHaveBeenCalled();
      expect(fixture.deps.store.listMessages(fixture.chatId)).toHaveLength(2);
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("denies the turn before any network call when no description authority port is wired", async () => {
    const fixture = await createGatewayBreakerFixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const fetchSpy = vi.fn(() => {
      throw new Error("must not reach the network");
    });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      attachGitChangeScope(fixture.deps, fixture.chatId);
      const result = await sendBreakerChat(
        fixture,
        "refine the description",
        "corr-git-change-1",
        "supervised-coding",
      );

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({
        error: { code: "GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED" },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "security",
          op: "pr-description.chat.turn.denied",
          correlationId: "corr-git-change-1",
          errorKind: "authority-denied",
          extra: {
            relationshipId: "rel-1",
            reason: "model-egress-denied",
            completeness: "complete",
            loss: "none",
          },
        }),
      );
    } finally {
      vi.unstubAllGlobals();
      resetServerLogger();
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  // #3400/#3401 final-audit F1: an expired description-authority record remains distinct from a
  // scope that was never authorized, both in its reason and in its failure cluster.
  it("denies with authority-expired when the description authority record has expired", async () => {
    const fixture = await createGatewayBreakerFixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const fetchSpy = vi.fn(() => {
      throw new Error("must not reach the network");
    });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      attachGitChangeScope(fixture.deps, fixture.chatId);
      const expiredDeps = {
        ...fixture.deps,
        mintDescriptionAuthority: vi.fn(),
        gitChangeDescriptionAuthorityPort: {
          current: (): undefined => undefined,
          expired: (): boolean => true,
        },
      } as unknown as UiHandlerDeps;
      const result = await handleSendDesktopChat(
        requestContext(
          {
            chatId: fixture.chatId,
            projectPath: fixture.projectPath,
            modelId: "breaker-chat",
            content: "refine the description",
            memory: {
              enabled: false,
              budgetTokens: 0,
              mode: "supervised-coding",
              context: {},
            },
          },
          "corr-git-change-expired",
        ),
        expiredDeps,
      );

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({
        error: { code: "GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED" },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "security",
          op: "pr-description.chat.turn.denied",
          correlationId: "corr-git-change-expired",
          errorKind: "validation-failed",
          extra: {
            relationshipId: "rel-1",
            reason: "authority-expired",
            completeness: "complete",
            loss: "none",
          },
        }),
      );
    } finally {
      vi.unstubAllGlobals();
      resetServerLogger();
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it(
    "admits the turn once a live description authority record exists for the exact scope",
    async () => {
      const fixture = await createGatewayBreakerFixture();
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        const description = await initializeGitChangeDescriptionFixture(fixture.projectPath);
        fixture.deps.store.updateChat(fixture.chatId, { gitChangeScopes: [description.scope] });
        const mintDescriptionAuthority =
          vi.fn<NonNullable<UiHandlerDeps["mintDescriptionAuthority"]>>();
        const admittingDeps = {
          ...fixture.deps,
          ...description.deps,
          codingRuntimeDeploymentCeiling: "autonomous-delivery",
          mintDescriptionAuthority,
          gitChangeDescriptionAuthorityPort: {
            current: (): { readonly effectiveMode: string } => ({
              effectiveMode: "governed-assist",
            }),
          },
        } as unknown as UiHandlerDeps;
        const fetchSpy = vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({ error: { message: "still no real provider" } }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "1" },
            }),
          ),
        );
        vi.stubGlobal("fetch", fetchSpy);

        const result = await handleSendDesktopChat(
          requestContext(
            {
              chatId: fixture.chatId,
              projectPath: fixture.projectPath,
              modelId: "breaker-chat",
              content: "refine the description",
              memory: {
                enabled: false,
                budgetTokens: 0,
                mode: "supervised-coding",
                context: {},
              },
            },
            "corr-git-change-2",
          ),
          admittingDeps,
        );

        expect(result.status).toBe(200);
        expect(JSON.stringify(result.body)).toContain("Update the exported value.");
        expect(fetchSpy).not.toHaveBeenCalled();
        const mintRequest = mintDescriptionAuthority.mock.calls.at(-1)?.[0];
        expect(mintRequest).toMatchObject({
          scope: { snapshotDigest: description.scope.snapshotDigest },
          requestedMode: "supervised-coding",
          correlationId: "corr-git-change-2",
        });
        expect(Date.parse(mintRequest?.nowIso ?? "")).not.toBeNaN();
        expect(sink.events).toContainEqual(
          expect.objectContaining({
            category: "security",
            op: "pr-description.chat.turn.admitted",
            correlationId: "corr-git-change-2",
            extra: {
              relationshipId: "rel-description",
              completeness: "complete",
              loss: "none",
            },
          }),
        );
      } finally {
        vi.unstubAllGlobals();
        resetServerLogger();
        await disposeGatewayBreakerFixture(fixture);
      }
    },
    GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  );

  it("denies an unmodeled connected turn even when an older authority record remains", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      attachGitChangeScope(fixture.deps, fixture.chatId);
      const mintDescriptionAuthority = vi.fn();
      const result = await handleSendDesktopChat(
        requestContext(
          {
            chatId: fixture.chatId,
            projectPath: fixture.projectPath,
            modelId: "breaker-chat",
            content: "refine the description",
          },
          "corr-git-change-unmodeled",
        ),
        {
          ...fixture.deps,
          mintDescriptionAuthority,
          gitChangeDescriptionAuthorityPort: {
            current: (scope) => ({
              scope,
              effectiveMode: "autonomous-delivery",
              expiresAt: "9999-12-31T23:59:59.999Z",
            }),
          },
        },
      );

      expect(result.status).toBe(409);
      expect(mintDescriptionAuthority).not.toHaveBeenCalled();
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });

  it("never gates a normal chat with no connected git-change scope", async () => {
    const fixture = await createGatewayBreakerFixture();
    try {
      const result = await sendBreakerChat(fixture, "hello", "corr-no-git-change");
      expect(result.body).not.toMatchObject({
        error: { code: "GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED" },
      });
    } finally {
      await disposeGatewayBreakerFixture(fixture);
    }
  });
});

// Frozen Product Decision 6 / issue correction 1 — the apply action is a body-only description
// application (#3399's service), never the coupled title+body+base `executeGovernedPullRequest`
// path. `executeGovernedPullRequestSpy` below mocks the ENTIRE module chat-handlers.ts would have
// to import to reach that path, so a call through it during `applyGitChangeDescription` would be
// directly observable — proving the absence is not merely "no import happens to exist today".
const executeGovernedPullRequestSpy = vi.hoisted(() => vi.fn());
// F5's own preview -> approve -> apply round trip (below) exercises the REAL
// `PrDescriptionApplicationService.allowed()`, which reads the REAL `KEIKO_DEFAULT_PR_POLICY_PACK`
// through this exact module — so only `executeGovernedPullRequest` is replaced; the real pack
// (and everything else this module exports) passes through via `importActual`, never a
// hand-rolled `{}` stand-in that would throw inside `assertPolicyPackMintable`.
vi.mock("./gitDelivery/prExecution.js", async () => {
  const actual = await vi.importActual<typeof import("./gitDelivery/prExecution.js")>(
    "./gitDelivery/prExecution.js",
  );
  // Delegates to the REAL implementation by default -- the older tests below never reach it at
  // all (a fully fake service), while F5's real end-to-end tests need the real body-only PATCH to
  // actually execute; both keep full call-observability through the same spy.
  executeGovernedPullRequestSpy.mockImplementation(actual.executeGovernedPullRequest);
  return { ...actual, executeGovernedPullRequest: executeGovernedPullRequestSpy };
});

// The GitHub-reader grant itself is proven elsewhere (gitChangeRoutes.test.ts, coding-context's own
// suite); stubbed here — mirroring gitChangeRoutes.test.ts's own convention for this exact module —
// so this file's F5 tests isolate what THEY must prove: admission, service reuse, and the one-use
// approval reaching `executeApproved`.
const gitHubReaderAuthorized = vi.hoisted(() => vi.fn((): boolean => true));
vi.mock("./coding-context/githubIssueReaderAuthorization.js", () => ({
  isGitHubIssueReaderAuthorized: gitHubReaderAuthorized,
  githubRemoteOriginFor: (): Promise<object> =>
    Promise.resolve({ webUrl: "https://github.com", ownerAndRepo: "owner/repo" }),
  unreadableConnectionRecorder: () => (): (() => undefined) => () => undefined,
  unrecognisedOriginRecorder: (): (() => undefined) => () => undefined,
}));

describe("applyGitChangeDescription routes only through the description application service (#3400)", () => {
  afterEach(() => {
    executeGovernedPullRequestSpy.mockClear();
  });

  it("returns undefined and calls no PR-update adapter when the service is not yet composed", () => {
    const result = applyGitChangeDescription({} as UiHandlerDeps, "proposal-1", {});
    expect(result).toBeUndefined();
    expect(executeGovernedPullRequestSpy).not.toHaveBeenCalled();
  });

  it("calls the port's executeApproved and never executeGovernedPullRequest", async () => {
    const executeApproved = vi.fn((): Promise<{ readonly outcome: string }> =>
      Promise.resolve({ outcome: "applied" }),
    );
    const deps = {
      prDescriptionApplicationService: { executeApproved },
    } as unknown as UiHandlerDeps;
    const lease = { token: "lease-1" };

    const result = await applyGitChangeDescription(deps, "proposal-1", lease);

    expect(result).toEqual({ outcome: "applied" });
    expect(executeApproved).toHaveBeenCalledWith("proposal-1", lease);
    expect(executeApproved).toHaveBeenCalledTimes(1);
    expect(executeGovernedPullRequestSpy).not.toHaveBeenCalled();
  });
});

// Final-audit F5 (#3400): `applyGitChangeDescription` above had zero production callers.
// `createHandleGitChangeApplyDescription` is the real handler Chat reaches for the apply action —
// proven here against a REAL `PrDescriptionApplicationService` (the `DescriptionFixture` prDescriptionRoutes.test.ts
// itself proves a full preview -> approve -> apply round trip against) reused through the SAME
// admitted, per-(project, repository, PR) service factory, never a second surface.
describe("createHandleGitChangeApplyDescription — the real handler Chat reaches (final-audit F5)", () => {
  let fixture: DescriptionFixture;
  let store: ReturnType<typeof createInMemoryUiStore>;
  let projectId: string;

  beforeEach(() => {
    fixture = new DescriptionFixture();
    store = createInMemoryUiStore();
    projectId = store.createProject(fixture.root).path;
    executeGovernedPullRequestSpy.mockClear();
    gitHubReaderAuthorized.mockReturnValue(true);
  });
  afterEach(() => {
    fixture.close();
    store.close();
  });

  function fixtureDeps(): UiHandlerDeps {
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
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store,
      gitDeliveryAuthority: permittedGitDeliveryAuthority(
        () => projectId,
        () => fixture.root,
        "autonomous-delivery",
        {
          headRef: "feature",
          baseRef: "main",
          allowDetachedHead: false,
          allowedPrefixes: ["feature"],
        },
      ),
    };
  }

  function fixtureOptions(): PrDescriptionRouteOptions {
    return { execution: {}, serviceFactory: () => fixture.service };
  }

  function connectedScope(relationshipId: string): ChatGitChangeScope {
    return {
      kind: "git-change",
      relationshipId,
      remoteDigest: githubOriginDigest(githubComOrigin("owner/repo")),
      comparisonLabel: "PR #123",
      baseRef: "main",
      headRef: "feature",
      baseSha: fixture.remote.identity.baseSha,
      headSha: fixture.remote.identity.headSha,
      mergeBaseSha: fixture.remote.identity.baseSha,
      snapshotDigest: "a".repeat(64),
      pullRequestNumber: 123,
      fileCount: 1,
      totalFiles: 1,
      omittedFiles: 0,
      truncatedFiles: 0,
      descriptionStatus: "current",
      connectedAtMs: Date.now(),
    };
  }

  async function heldProposalId(deps: UiHandlerDeps): Promise<string> {
    const previewRes = await createHandlePrDescriptionPreview(fixtureOptions())(
      requestContext({
        schemaVersion: "1",
        projectId,
        ownerAndRepo: "owner/repo",
        prNumber: 123,
        language: "en",
      }),
      deps,
    );
    const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview.proposalId;
    await createHandlePrDescriptionApprove(fixtureOptions())(
      requestContext({
        schemaVersion: "1",
        projectId,
        ownerAndRepo: "owner/repo",
        prNumber: 123,
        proposalId,
      }),
      deps,
    );
    return proposalId;
  }

  it("approves the exact proposal held by the Chat generation path", async () => {
    const deps = fixtureDeps();
    const chat = store.createChat(projectId, "t", "m");
    const relationshipId = "rel-chat-approve";
    store.updateChat(chat.id, { gitChangeScopes: [connectedScope(relationshipId)] });
    const artifact = await fixture.generateArtifact();
    const preview = await fixture.service.previewArtifact(artifact);
    if (preview.outcome !== "preview") throw new Error("expected held Chat artifact");

    const approved = await createHandleGitChangeApproveDescription(fixtureOptions())(
      requestContext({
        schemaVersion: "1",
        chatId: chat.id,
        relationshipId,
        proposalId: preview.preview.proposalId,
      }),
      deps,
    );

    expect(approved).toMatchObject({
      status: 200,
      body: { schemaVersion: "1", proposalId: preview.preview.proposalId },
    });
    expect(fixture.service.consumeApproval(preview.preview.proposalId)).toBeDefined();
  });

  it("reviews the exact Chat-held proposal without a browser-authored repository identity", async () => {
    const deps = fixtureDeps();
    const chat = store.createChat(projectId, "t", "m");
    const relationshipId = "rel-chat-review";
    store.updateChat(chat.id, { gitChangeScopes: [connectedScope(relationshipId)] });
    const artifact = await fixture.generateArtifact();
    const preview = await fixture.service.previewArtifact(artifact);
    if (preview.outcome !== "preview") throw new Error("expected held Chat artifact");

    const reviewed = await createHandleGitChangeReviewDescription(fixtureOptions())(
      requestContext({
        schemaVersion: "1",
        chatId: chat.id,
        relationshipId,
        proposalId: preview.preview.proposalId,
      }),
      deps,
    );

    expect(reviewed).toEqual({ status: 200, body: preview });
  });

  it("distinguishes a withdrawn repository-reader grant from a comparison-only scope", async () => {
    gitHubReaderAuthorized.mockReturnValue(false);
    const events: {
      readonly op: string;
      readonly correlationId?: string;
      readonly errorKind?: string;
    }[] = [];
    const deps = {
      ...fixtureDeps(),
      activityLog: {
        write: (event: { op: string; correlationId?: string; errorKind?: string }): void => {
          events.push(event);
        },
      },
    } as UiHandlerDeps;
    const chat = store.createChat(projectId, "t", "m");
    const relationshipId = "rel-reader-denied";
    store.updateChat(chat.id, { gitChangeScopes: [connectedScope(relationshipId)] });

    const result = await createHandleGitChangeApplyDescription(fixtureOptions())(
      requestContext(
        { schemaVersion: "1", chatId: chat.id, relationshipId, proposalId: "proposal" },
        "corr-reader-denied",
      ),
      deps,
    );

    expect(result).toMatchObject({
      status: 403,
      body: { error: { code: "GIT_CHANGE_APPLY_READER_UNAUTHORIZED" } },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git-change.chat.description-target.denied",
        correlationId: "corr-reader-denied",
        errorKind: "authority-denied",
        extra: {
          reason: "reader-unauthorized",
          completeness: "complete",
          loss: "none",
        },
      }),
    );
  });

  it("returns 499 when apply request-body reading is cancelled", async () => {
    const request = new PassThrough();
    const ctx = { ...requestContext({}), req: request as unknown as IncomingMessage };
    const pending = createHandleGitChangeApplyDescription(fixtureOptions())(ctx, fixtureDeps());

    request.emit("aborted");

    await expect(pending).resolves.toMatchObject({
      status: 499,
      body: { error: { code: "REQUEST_CANCELLED" } },
    });
  });

  it("reaches executeApproved with a one-use approval and applies the real body-only PATCH", async () => {
    const sink = createBufferedServerLogSink();
    const deps = { ...fixtureDeps(), activityLog: sink };
    const chat = store.createChat(projectId, "t", "m");
    const relationshipId = "rel-apply-1";
    store.updateChat(chat.id, { gitChangeScopes: [connectedScope(relationshipId)] });
    const proposalId = await heldProposalId(deps);

    const applyHandler = createHandleGitChangeApplyDescription(fixtureOptions());
    const result = await applyHandler(
      requestContext({ schemaVersion: "1", chatId: chat.id, relationshipId, proposalId }),
      deps,
    );

    expect(result.status).toBe(200);
    expect((result.body as { outcome: string }).outcome).toBe("observed");
    expect(fixture.writes).toHaveLength(1);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        category: "process",
        op: "git-change.chat.apply",
        correlationId: UNKNOWN_CORRELATION_ID,
        extra: {
          outcome: "observed",
          completeness: "complete",
          loss: "none",
        },
      }),
    );

    // The SAME approval is one-use: a second apply with the SAME proposal id must not re-execute.
    const replay = await applyHandler(
      requestContext({ schemaVersion: "1", chatId: chat.id, relationshipId, proposalId }),
      deps,
    );
    expect(replay.status).toBe(409);
    expect(fixture.writes).toHaveLength(1);
    // The one real effect was already counted above; the replay reaches no second execution.
    expect(executeGovernedPullRequestSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks with 404 when the relationship names no connected git-change scope", async () => {
    const deps = fixtureDeps();
    const chat = store.createChat(projectId, "t", "m");

    const applyHandler = createHandleGitChangeApplyDescription(fixtureOptions());
    const result = await applyHandler(
      requestContext({
        schemaVersion: "1",
        chatId: chat.id,
        relationshipId: "rel-unknown",
        proposalId: "proposal-x",
      }),
      deps,
    );

    expect(result.status).toBe(404);
    expect(executeGovernedPullRequestSpy).not.toHaveBeenCalled();
  });

  it("blocks with 409 when the connected scope has no resolved pull request", async () => {
    const deps = fixtureDeps();
    const chat = store.createChat(projectId, "t", "m");
    const relationshipId = "rel-no-pr";
    // exactOptionalPropertyTypes: an unresolved PR is represented by OMITTING
    // `pullRequestNumber`, never by assigning it `undefined`.
    const { pullRequestNumber, ...scope } = connectedScope(relationshipId);
    store.updateChat(chat.id, { gitChangeScopes: [scope] });

    const applyHandler = createHandleGitChangeApplyDescription(fixtureOptions());
    const result = await applyHandler(
      requestContext({
        schemaVersion: "1",
        chatId: chat.id,
        relationshipId,
        proposalId: "proposal-x",
      }),
      deps,
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "GIT_CHANGE_APPLY_UNAVAILABLE" } });
  });

  // Approval-required: a proposal that was never previewed/approved for this (project, repository,
  // PR) has no consumable one-use lease -- apply must never fall through to a default/implicit
  // approval. Distinct from the one-use replay proof above (a proposal consumed ONCE already);
  // this proves the FIRST call with an unapproved id is refused just as closed.
  it("blocks with 409 when the proposal was never approved (approval-required)", async () => {
    const deps = fixtureDeps();
    const chat = store.createChat(projectId, "t", "m");
    const relationshipId = "rel-never-approved";
    store.updateChat(chat.id, { gitChangeScopes: [connectedScope(relationshipId)] });

    const applyHandler = createHandleGitChangeApplyDescription(fixtureOptions());
    const result = await applyHandler(
      requestContext({
        schemaVersion: "1",
        chatId: chat.id,
        relationshipId,
        proposalId: "never-previewed-or-approved",
      }),
      deps,
    );

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: { code: "GIT_CHANGE_APPLY_UNKNOWN_PROPOSAL" } });
    expect(fixture.writes).toHaveLength(0);
    expect(executeGovernedPullRequestSpy).not.toHaveBeenCalled();
  });

  // Epic negative qualification: #3399's own body-only apply effect (prDescriptionEffects.ts's
  // `applyDescription`) reuses `executeGovernedPullRequest` as its underlying git-mutation
  // primitive -- the SAME shared function every governed PR route uses -- so "never reached" is
  // the wrong invariant to pin (a prior version of this test asserted exactly that against a fully
  // FAKE injected service that could never call anything, which is why it never caught this: it
  // passed identically whether the real path was wired or not, proving nothing about production).
  // The invariant this item's write scope can actually enforce is the CONSTRAINED shape reaching
  // that call: `kind: "pr-update"` only (never "merge"/"commit"/"push"/"pr-create"/"pr-mark-ready"),
  // an empty `title` (no rename), and the identical base/head the connected scope already carries
  // (no re-target) -- so even though Chat's apply shares the primitive, it can never drive it into
  // a branch/commit/push/PR-create/merge/close effect.
  it("constrains the underlying git-mutation call to a body-only pr-update -- never merge/commit/push/PR-create/close", async () => {
    const deps = fixtureDeps();
    const chat = store.createChat(projectId, "t", "m");
    const relationshipId = "rel-negative";
    const scope = connectedScope(relationshipId);
    store.updateChat(chat.id, { gitChangeScopes: [scope] });
    const proposalId = await heldProposalId(deps);

    const applyHandler = createHandleGitChangeApplyDescription(fixtureOptions());
    const result = await applyHandler(
      requestContext({ schemaVersion: "1", chatId: chat.id, relationshipId, proposalId }),
      deps,
    );
    expect(result.status).toBe(200);

    expect(executeGovernedPullRequestSpy).toHaveBeenCalledTimes(1);
    const [request] = executeGovernedPullRequestSpy.mock.calls[0] as [Record<string, unknown>];
    expect(request).toMatchObject({
      kind: "pr-update",
      title: "",
      baseBranchName: scope.baseRef,
      headBranchName: scope.headRef,
      convertToDraft: false,
      convertFromDraft: false,
    });
    // The captured remote write carries the PR identity plus body only -- no title, base, or
    // merge/close-shaped field ever reaches the adapter.
    const write = fixture.writes[0] as Record<string, unknown> | undefined;
    expect(write).toBeDefined();
    expect(write).toHaveProperty("body");
    for (const forbidden of ["title", "base", "baseBranchName", "mergeMethod", "closeIssue"]) {
      expect(write).not.toHaveProperty(forbidden);
    }
  });

  // A request smuggling an operation-shaped field (mirrors prDescriptionRoutes.ts's own
  // "binding smuggling" guard) is rejected before any scope lookup or service resolution runs.
  it("rejects a request carrying an extra field before any lookup runs", async () => {
    const deps = fixtureDeps();
    const applyHandler = createHandleGitChangeApplyDescription(fixtureOptions());
    const result = await applyHandler(
      requestContext({
        schemaVersion: "1",
        chatId: "chat-1",
        relationshipId: "rel-1",
        proposalId: "proposal-1",
        mergeMethod: "squash",
      }),
      deps,
    );
    expect(result.status).toBe(400);
    expect(executeGovernedPullRequestSpy).not.toHaveBeenCalled();
  });
});

// ADR-0173 D5 g25 — scheduling wrapper around `enrichChatCompactionWithModelSummary`
// (`chat-handlers.ts`'s own `logCompactionSummaryFailure`, mirroring `recordPostCommitMemoryFailure`
// at chat-handlers.ts:1444-1452). `enrichChatCompactionWithModelSummary` already absorbs every
// failure it can reach internally (see chat-compaction-model-summary.test.ts), so this wrapper's
// own catch is exercised here by mocking that import — the only way to reach it without relying on
// an internal implementation detail of the mocked module.
describe("logCompactionSummaryFailure", () => {
  afterEach(() => {
    vi.doUnmock("./chat-compaction-model-summary.js");
    vi.resetModules();
  });

  it("routes a scheduled-enrichment rejection through the diagnostic sink instead of console.warn", async () => {
    // `chat-handlers.js` (and its static import of `chat-compaction-model-summary.js`) is already
    // cached from this file's top-level imports; the cache must be cleared BEFORE re-importing,
    // or the fresh import below would resolve to the same already-loaded, unmocked module graph.
    vi.resetModules();
    const enrichChatCompactionWithModelSummary = vi.fn((): Promise<void> =>
      Promise.reject(new Error("scheduled enrichment blew up")),
    );
    vi.doMock("./chat-compaction-model-summary.js", () => ({
      enrichChatCompactionWithModelSummary,
    }));
    const { recordChatCompaction } = await import("./chat-handlers.js");
    const events: ServerDiagnosticRecord[] = [];
    const diagnostics: ServerDiagnosticSink = {
      record: (record): void => {
        events.push(record);
      },
    };
    const deps = {
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: (value: unknown): unknown => value,
      diagnostics,
    } as unknown as UiHandlerDeps;

    recordChatCompaction(deps, {
      compaction: {
        laneId: "history-summary",
        reason: "exceeded effective input budget",
        itemsBefore: 2,
        itemsAfter: 1,
        tokensBefore: 100,
        tokensAfter: 20,
        preservedFacts: [],
        decisions: [],
      },
      request: { chatId: "chat-scheduling-failure-1" },
      modelId: "scheduling-failure-model",
      messageCount: 1,
      startedAt: Date.now(),
      historyPrefix: [],
      correlationId: "scheduling-failure-correlation-1",
    } as never);

    // The failure surfaces via a detached `setImmediate` + a rejected promise's `.catch`; give
    // both a turn of the event loop to run before asserting.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const scheduled = events.filter(
      (event) => event.operation === "chat.compaction.summary.scheduled",
    );
    expect(scheduled).toHaveLength(1);
    const [event] = scheduled;
    if (event === undefined) throw new Error("expected a diagnostic record");
    expect(event.correlationId).toBe("scheduling-failure-correlation-1");
    expect(event.source).toBe("chat.compaction.model-summary");
    expect(event.errorClass).toBe("Error");
    expect(enrichChatCompactionWithModelSummary).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({ correlationId: "scheduling-failure-correlation-1" }),
    );
  });

  it("no longer logs a scheduled-enrichment failure through console.warn", () => {
    const source = readFileSync(new URL("./chat-handlers.ts", import.meta.url), "utf8");
    expect(source).not.toContain("console.warn(");
  });
});

// PR #3678 review (P1): the window adoption can happen inside prompt preparation — the summary
// call of an oversized prompt is the first provider call of the turn. Its failure handler settled
// the admitted turn before the adoption retry ran, so the retried answer met a settled turn.
describe("window adoption during prompt preparation", () => {
  const ADOPT_MODEL = "adopt-prep-chat";

  function adoptingModel(depsRef: { current?: UiHandlerDeps }): {
    readonly model: ModelPort;
    readonly calls: () => number;
  } {
    let calls = 0;
    const model: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        calls += 1;
        const deps = depsRef.current;
        if (calls === 1 && deps !== undefined) {
          // What the Gateway's report hook does synchronously before the overflow is rethrown.
          adoptReportedContextWindow(
            deps,
            { modelId: ADOPT_MODEL, contextWindowTokens: 8_192, correlationId: "corr-adopt-prep" },
            "provider-overflow",
          );
          const overflow = new ContextOverflowError("provider reported context overflow");
          overflow.reportedContextWindowTokens = 8_192;
          return Promise.reject(overflow);
        }
        return Promise.resolve({
          modelId: request.modelId,
          content: "Kurze Antwort.",
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "adopt-prep",
            promptTokens: 12,
            completionTokens: 3,
            latencyMs: 1,
            costClass: "low",
          },
        });
      },
    };
    return { model, calls: () => calls };
  }

  it("keeps the admitted turn open for the retry after a summary call taught the window", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-adopt-prep-"));
    const projectPath = join(root, "repo");
    const depsRef: { current?: UiHandlerDeps } = {};
    const { model, calls } = adoptingModel(depsRef);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence"),
      uiDbPath: join(root, "ui.db"),
      env: {},
      modelPortFactory: () => model,
    });
    depsRef.current = deps;
    try {
      mkdirSync(projectPath);
      const runtimeConfig = deps.gatewayConfig;
      if (runtimeConfig === undefined) throw new Error("expected runtime gateway config");
      runtimeConfig.set(
        parseGatewayConfig({
          providers: [
            {
              modelId: ADOPT_MODEL,
              baseUrl: "https://provider.example.invalid/v1",
              apiKey: "fake-test-key",
              timeoutMs: 5_000,
              maxRetries: 0,
              retryBaseDelayMs: 1,
            },
          ],
          capabilities: [
            {
              ...createDefaultChatCapability(ADOPT_MODEL),
              contextWindow: 16_000,
              maxOutputTokens: 2_000,
            },
          ],
          circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 1 },
        }),
        true,
      );
      runtimeConfig.recordVerifiedCapability(
        ADOPT_MODEL,
        { conversationReady: true },
        new Date().toISOString(),
        runtimeConfig.generation(),
      );
      expect(currentConversationReady(deps, ADOPT_MODEL)).toBe(true);
      deps.store.createProject(projectPath, "repo");
      const chat = deps.store.createChat(projectPath, "Adoption", ADOPT_MODEL);
      const content = "Wir planen die Migration der Kontoführung Schritt für Schritt. ".repeat(
        1_100,
      );
      const result = await handleSendDesktopChat(
        requestContext({ chatId: chat.id, projectPath, modelId: ADOPT_MODEL, content }),
        deps,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(calls()).toBeGreaterThan(1);
      // The admitted user turn survives the retry and carries exactly one answer.
      const roles = deps.store.listMessages(chat.id).map((message) => message.role);
      expect(roles).toEqual(["user", "assistant"]);
    } finally {
      await deps.dispose?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // PR #3678 audit: buffered regeneration called the model without the adoption retry, so the first
  // regeneration on a model whose overflow taught the real window failed and only the second worked.
  it("re-plans and retries a regeneration once after the overflow taught the window", async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chat-adopt-regenerate-"));
    const projectPath = join(root, "repo");
    const depsRef: { current?: UiHandlerDeps } = {};
    const { model, calls } = adoptingModel(depsRef);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence"),
      uiDbPath: join(root, "ui.db"),
      env: {},
      modelPortFactory: () => model,
    });
    depsRef.current = deps;
    try {
      mkdirSync(projectPath);
      const runtimeConfig = deps.gatewayConfig;
      if (runtimeConfig === undefined) throw new Error("expected runtime gateway config");
      runtimeConfig.set(
        parseGatewayConfig({
          providers: [
            {
              modelId: ADOPT_MODEL,
              baseUrl: "https://provider.example.invalid/v1",
              apiKey: "fake-test-key",
              timeoutMs: 5_000,
              maxRetries: 0,
              retryBaseDelayMs: 1,
            },
          ],
          capabilities: [
            {
              ...createDefaultChatCapability(ADOPT_MODEL),
              contextWindow: 16_000,
              maxOutputTokens: 2_000,
            },
          ],
          circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 1 },
        }),
        true,
      );
      runtimeConfig.recordVerifiedCapability(
        ADOPT_MODEL,
        { conversationReady: true },
        new Date().toISOString(),
        runtimeConfig.generation(),
      );
      expect(currentConversationReady(deps, ADOPT_MODEL)).toBe(true);
      deps.store.createProject(projectPath, "repo");
      const chat = deps.store.createChat(projectPath, "Regenerate", ADOPT_MODEL);
      const stamped = { runId: undefined, workflowId: undefined, workflowStatus: undefined };
      deps.store.createMessage({
        chatId: chat.id,
        role: "user",
        content: "Wie plane ich die Migration?",
        timestamp: 1,
        ...stamped,
        shortResult: undefined,
        taskType: undefined,
      });
      const assistant = deps.store.createMessage({
        chatId: chat.id,
        role: "assistant",
        content: "Veraltete Antwort.",
        timestamp: 2,
        ...stamped,
        shortResult: undefined,
        taskType: undefined,
      });
      const result = await handleRegenerateDesktopChat(
        requestContext({
          chatId: chat.id,
          projectPath,
          modelId: ADOPT_MODEL,
          assistantMessageId: assistant.id,
        }),
        deps,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(calls()).toBe(2);
      expect(deps.store.findMessageById(assistant.id)).toMatchObject({
        content: "Kurze Antwort.",
        responseVersion: 2,
      });
    } finally {
      await deps.dispose?.();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
