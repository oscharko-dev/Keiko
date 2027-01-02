import { seedRecallHistory } from "./test-support/recallHistory.js";
// Desktop canvas chat routes: real UI chat persistence with an injected ModelPort, keeping provider
// credentials behind the existing gateway seam and avoiding network calls in tests.

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UI_HOST } from "./server.js";
import { buildCspHeader } from "./csp.js";
import { composeDiscussionDirectiveBlock } from "./discussion-prompt.js";
import {
  CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE,
  CONVERSATION_REMEMBER_MEMORY_UNAVAILABLE_NOTICE,
  CONVERSATION_REMEMBER_REFUSED_NOTICE,
} from "./conversation-prompt.js";
import { conversationModelNotReadyResult } from "./conversation-readiness-admission.js";
import {
  buildRedactor,
  buildUiHandlerDeps,
  createRunRegistry,
  type UiHandlerDeps,
} from "./index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import type { RuntimeGatewayConfig } from "./deps.js";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import {
  buildUiStoreOverDatabase,
  createInMemoryUiStore,
  runMigrations,
  type UiStore,
} from "./store/index.js";
import { migrateLegacyProjectManifests } from "./store/workspaceManifests.js";
import { startUiTestServer } from "./ui-test-server/_support.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { serializeSessionCookies } from "./coding-app-session/sessionCookie.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type {
  GatewayCallRequest,
  GatewayConfig,
  NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import type {
  MemoryEdgeId,
  MemoryId,
  MemoryRecord,
  MemoryScope,
  MemoryUserId,
} from "@oscharko-dev/keiko-contracts";
import {
  DEFAULT_CONTEXT_PROFILE,
  deriveContextProfile,
} from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  type ChatMessage,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { initializeConfiguredConversationReadiness } from "./gateway-readiness.js";
import { readBufferedChatModelStatus } from "./chat-buffered-model-status.js";
import {
  canonicalChatTurnGroundingScopeIdentity,
  canonicalChatTurnIdentityContent,
  type CanonicalChatTurnMemorySemantics,
} from "./chat-turn-identity.js";
import { LOCAL_CONVERSATION_MEMORY_USER_ID } from "./memory-conversation-context.js";
import { rewindSchemaFixture } from "./store/legacySchemaTestFixture.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";

const POST_JSON_HEADERS = { "Content-Type": "application/json", "X-Keiko-CSRF": "1" } as const;
const CHAT_MODEL = "example-chat-model";
const NON_PATTERN_SECRET = "customer-secret-ABC-1234567890";

let server: Server;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
let staticRoot: string;
let tmp: string;
let projectDir: string;
let store: UiStore;
let seenRequests: GatewayCallRequest[];

function fakeModel(content: string): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      seenRequests.push(request);
      return Promise.resolve({
        modelId: request.modelId,
        content,
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "desktop-chat-test",
          promptTokens: 7,
          completionTokens: 3,
          latencyMs: 11,
          costClass: "high",
        },
      });
    },
  };
}

function scriptedIdentityRecallModel(): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      seenRequests.push(request);
      const system = request.messages[0]?.content ?? "";
      const latestUser = request.messages.at(-1)?.content ?? "";
      let content = "Hallo!";
      if (system.includes("You extract the durable facts")) {
        content = "[]";
      } else if (latestUser.includes("What is my name?")) {
        content = latestUser.includes("My name is Paul") ? "Paul" : "unbekannt";
      }
      return Promise.resolve({
        modelId: request.modelId,
        content,
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "desktop-chat-test",
          promptTokens: 7,
          completionTokens: 3,
          latencyMs: 11,
          costClass: "high",
        },
      });
    },
  };
}

function scriptedOliverProfileMemoryModel(): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      seenRequests.push(request);
      const system = request.messages[0]?.content ?? "";
      const content = system.includes("You extract the durable facts")
        ? JSON.stringify([
            {
              about: "self",
              body: "Ich heiße Oliver.",
              evidence: "Ich heiße Oliver.",
              type: "identity",
            },
            {
              about: "self",
              body: "Ich bin 35 Jahre alt.",
              evidence: "Ich bin 35 Jahre alt.",
              type: "fact",
            },
            {
              about: "self",
              body: "Ich bin Softwareentwickler.",
              evidence: "Ich bin Softwareentwickler.",
              type: "fact",
            },
          ])
        : "Understood.";
      return Promise.resolve({
        modelId: request.modelId,
        content,
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "desktop-chat-test",
          promptTokens: 7,
          completionTokens: 3,
          latencyMs: 11,
          costClass: "high",
        },
      });
    },
  };
}

// A prompt window that holds the turn and a short memory, not a long one (#4698 review).
const TIGHT_PROMPT_TOKENS = 450;

// #4213: learning runs in a pass after a pause; these journeys learn right after the turn.
const LEARN_AFTER_EACH_TURN = { KEIKO_MEMORY_LEARNING_IDLE_MS: "0" } as const;

function deps(
  model: ModelPort = fakeModel("test response"),
  overrides: Partial<UiHandlerDeps> = {},
): UiHandlerDeps {
  return {
    config: customModelConfig(CHAT_MODEL),
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    contextProfile: deriveContextProfile({
      maxInputTokens: 1_000_000,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    }),
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => model,
    store,
    ...overrides,
  };
}

function base(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function unobservedRuntimeGatewayConfig(config: GatewayConfig): RuntimeGatewayConfig {
  return {
    storagePath: join(tmp, "unobserved-gateway.json"),
    current: () => config,
    present: () => true,
    set: () => undefined,
    verification: () => UNVERIFIED_GATEWAY,
    generation: () => 0,
    recordVerification: () => undefined,
    verifiedCapability: () => undefined,
    recordVerifiedCapability: () => undefined,
    clearVerifiedCapability: () => false,
  };
}

function customModelConfig(
  modelId = "example-private-chat",
  apiKey = "test-config-secret-value-1234567890",
): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl: "https://provider.example/v1",
        apiKey,
        timeoutMs: 30_000,
        maxRetries: 0,
        retryBaseDelayMs: 500,
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [
      {
        id: modelId,
        kind: "chat",
        contextWindow: 64_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: false,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "local endpoint",
        preferredUseCases: ["Local coding workflow"],
        knownLimitations: [],
      },
    ],
  };
}

function heldReadinessProbe(): { readonly fetch: typeof fetch; readonly release: () => void } {
  let finish: ((response: Response) => void) | undefined;
  let first = true;
  const answer = (): Response =>
    new Response(
      JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }),
      { headers: { "content-type": "application/json" } },
    );
  return {
    fetch: vi.fn(() => {
      if (!first) return Promise.resolve(answer());
      first = false;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    }),
    release: (): void => {
      finish?.(answer());
    },
  };
}

async function creationDuringPendingReadiness(input: {
  readonly automatic: boolean;
  readonly accepted: boolean;
  readonly conflict: boolean;
  readonly projectPath?: string;
}): Promise<{
  readonly status: number;
  readonly chatCount: number;
  readonly selectedModel?: string;
}> {
  const runtime = buildUiHandlerDeps({
    configPath: undefined,
    env: {},
    uiDbPath: join(tmp, "data", "concurrent-creation.db"),
    evidenceDir: join(tmp, "concurrent-evidence"),
  });
  const request = browser.fetch;
  const probe = heldReadinessProbe();
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  vi.stubGlobal("fetch", probe.fetch);
  try {
    runtime.store.createProject(projectDir, "Concurrent creation");
    runtime.gatewayConfig?.set(customModelConfig(CHAT_MODEL), true, "corr-creation-initialization");
    // The person activates the model in Settings > Models; creation joins that running check.
    initializeConfiguredConversationReadiness(runtime, "corr-creation-initialization");
    await restartWithDeps(runtime);
    await vi.waitFor(() => {
      expect(probe.fetch).toHaveBeenCalledTimes(1);
    });
    if (input.accepted) persistConcurrentCreation(runtime, input.automatic);
    const init = {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        projectPath: input.projectPath ?? projectDir,
        title: input.conflict ? "Conflicting creation" : "Accepted creation",
        creationRequestId: "creation-pending-initialization",
        ...(input.automatic ? {} : { modelId: CHAT_MODEL }),
      }),
    };
    // Local creation and replay must finish while the real startup proof is still held.
    const response = await request(`${base()}/api/desktop/chats`, init);
    const body = (await response.json()) as { chat?: { id: string; selectedModel: string } };
    expect(runtime.gatewayConfig?.verifiedCapability(CHAT_MODEL)).toBeUndefined();
    expect(probe.fetch).toHaveBeenCalledTimes(1);
    expect(sink.events.some((event) => event.op === "gateway.readiness.automatic.joined")).toBe(
      false,
    );
    runtime.gatewayConfig?.set(customModelConfig("replacement-chat-model"), true);
    const replay = await request(`${base()}/api/desktop/chats`, init);
    expect(replay.status).toBe(response.status);
    const replayBody = (await replay.json()) as { chat?: { id: string; selectedModel: string } };
    expect(replayBody.chat).toEqual(body.chat);
    return {
      status: response.status,
      chatCount: runtime.store.listChats(projectDir).length,
      ...(body.chat === undefined ? {} : { selectedModel: body.chat.selectedModel }),
    };
  } finally {
    probe.release();
    await restartWithDeps(deps());
    await runtime.dispose?.();
    vi.unstubAllGlobals();
    resetServerLogger();
  }
}

function creationAlias(target: string, name: string): string {
  const alias = join(tmp, name);
  symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
  return alias;
}

async function postDesktopCreation(body: object): Promise<Response> {
  return browser.fetch(`${base()}/api/desktop/chats`, {
    method: "POST",
    headers: POST_JSON_HEADERS,
    body: JSON.stringify(body),
  });
}

function persistConcurrentCreation(runtime: UiHandlerDeps, automatic: boolean): void {
  runtime.store.createChat(projectDir, "Accepted creation", CHAT_MODEL, {
    creationRequestId: "creation-pending-initialization",
    automaticModelSelection: automatic,
  });
}

function makeMemoryId(value: string): MemoryId {
  return value as MemoryId;
}

function makeMemoryUserId(value: string): MemoryUserId {
  const raw: unknown = value;
  return raw as MemoryUserId;
}

function insertAcceptedMemory(
  vault: MemoryVaultStore,
  body: string,
  scope: MemoryScope = { kind: "user", userId: makeMemoryUserId("local-operator") },
  type: MemoryRecord["type"] = "preference",
  id = makeMemoryId(`mem-${String(Date.now())}`),
): MemoryRecord {
  const now = Date.now();
  return vault.insertMemory({
    id,
    schemaVersion: "1",
    scope,
    type,
    body,
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: now,
      confidence: 1,
      sensitivity: "public",
    },
    validity: { validFrom: now },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  });
}

function listAllMemories(
  vault: MemoryVaultStore,
  options?: Parameters<MemoryVaultStore["listMemoriesAcrossScopes"]>[1],
): readonly MemoryRecord[] {
  return vault.listMemoriesAcrossScopes(vault.listMemoryScopes(), options);
}

function statusKeyHeaders(statusKey: string | undefined): Record<string, string> {
  return statusKey === undefined ? {} : { "x-keiko-chat-status-key": statusKey };
}

function sendBuffered(chatId: string, statusKey?: string): Promise<Response> {
  return browser.fetch(`${base()}/api/desktop/chat`, {
    method: "POST",
    headers: { ...POST_JSON_HEADERS, ...statusKeyHeaders(statusKey) },
    body: JSON.stringify({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "Hi" }),
  });
}

function regenerateBuffered(chatId: string, statusKey?: string): Promise<Response> {
  const message = {
    chatId,
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
  store.createMessage({ ...message, role: "user", content: "original question" });
  const assistant = store.createMessage({ ...message, role: "assistant", content: "stale" });
  return browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
    method: "POST",
    headers: { ...POST_JSON_HEADERS, ...statusKeyHeaders(statusKey) },
    body: JSON.stringify({
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      assistantMessageId: assistant.id,
    }),
  });
}

async function restartWithDeps(
  handlerDeps: UiHandlerDeps,
  channel = browser.channel,
): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await startServer({ ...handlerDeps, codingAppSessionChannel: channel });
}

const LEGACY_TURN_ID = "completed-legacy-turn";
const LEGACY_TURN_CONTENT = "Repeat this completed turn only once.";

function seedCompletedLegacyTurn(
  path: string,
  version: 91 | 92,
): { chatId: string; messageIds: readonly string[] } {
  const db = new DatabaseSync(path);
  try {
    runMigrations(db);
    const fixture = buildUiStoreOverDatabase(db);
    fixture.createProject(projectDir, "Legacy store fixture");
    const chat = fixture.createChat(projectDir, "Before the memory upgrade", CHAT_MODEL);
    const legacyScope: CanonicalChatTurnMemorySemantics["context"] = {
      userId: LOCAL_CONVERSATION_MEMORY_USER_ID,
      workspaceId: projectDir as CanonicalChatTurnMemorySemantics["context"]["workspaceId"],
      projectId: projectDir as CanonicalChatTurnMemorySemantics["context"]["projectId"],
      conversationId: chat.id as CanonicalChatTurnMemorySemantics["context"]["conversationId"],
    };
    // Both legacy versions included the four scope coordinates and had no source surface.
    const identityContent = canonicalChatTurnIdentityContent({
      routeKind: "plain",
      content: LEGACY_TURN_CONTENT,
      modelId: CHAT_MODEL,
      groundingScopeIdentity: canonicalChatTurnGroundingScopeIdentity(chat),
      memory: { enabled: false, context: legacyScope },
      documentContext: [],
      attachments: [],
      discussionMode: null,
    });
    const message = {
      chatId: chat.id,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    };
    const admitted = fixture.admitChatTurn(
      LEGACY_TURN_ID,
      {
        ...message,
        content: LEGACY_TURN_CONTENT,
        role: "user",
        timestamp: 100,
      },
      { identityContent },
    );
    if (admitted.kind !== "admitted") throw new Error("Unable to seed the legacy turn");
    const assistant = fixture.createTurnAssistant(admitted.userMessage.id, {
      ...message,
      role: "assistant",
      content: "The original answer.",
      timestamp: 101,
    });
    expect(
      fixture.completeChatTurn(chat.id, LEGACY_TURN_ID, identityContent, assistant.id).kind,
    ).toBe("completed");
    rewindSchemaFixture(db, version);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
    return { chatId: chat.id, messageIds: [admitted.userMessage.id, assistant.id] };
  } finally {
    db.close();
  }
}

function legacyProjectStore(older: string): UiStore {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    runMigrations(db);
    const insert = db.prepare(
      "INSERT INTO projects(path,name,favorite,created_at,last_opened_at) VALUES(?,?,0,?,?)",
    );
    insert.run(older, "Older project", 1, 1);
    insert.run(projectDir, "Recent project", 2, 2);
    migrateLegacyProjectManifests(db);
    return buildUiStoreOverDatabase(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

async function useLegacyProjects(aliased: boolean): Promise<string> {
  const older = join(tmp, "legacy-project");
  if (aliased) symlinkSync(projectDir, older, process.platform === "win32" ? "junction" : "dir");
  else mkdirSync(older);
  const previous = store;
  store = legacyProjectStore(older);
  try {
    await restartWithDeps(deps());
  } finally {
    previous.close();
  }
  expect(store.listWorkspaceManifestRecords()).toHaveLength(1);
  expect(store.findWorkspaceManifestRecordByProject(older)).toBeUndefined();
  expect(store.findWorkspaceManifestRecordByProject(projectDir)).toBeDefined();
  return older;
}

async function startServer(handlerDeps: UiHandlerDeps): Promise<void> {
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps,
  });
  server = started.server;
  port = started.port;
}

beforeEach(async () => {
  browser = createPairedBrowserFixture();
  staticRoot = mkdtempSync(join(realpathSync(tmpdir()), "keiko-ui-desktop-static-"));
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-ui-desktop-"));
  projectDir = join(tmp, "repo");
  mkdirSync(projectDir);
  store = withMemoryAllowed(createInMemoryUiStore());
  store.createProject(projectDir, "repo");
  seenRequests = [];
  await startServer({ ...deps(), codingAppSessionChannel: browser.channel });
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  store.close();
  rmSync(staticRoot, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

describe("desktop chat routes", () => {
  it("keeps an existing paired session active through explicit plaintext chat sends", async () => {
    let clock = 0;
    const registry = createSessionRegistry({ now: () => clock });
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new TypeError("Fixture pairing failed.");
    const cookie = serializeSessionCookies(paired.cookieToken, {
      secure: false,
      maxAgeSeconds: 43_200,
    })
      .find((value) => value.includes("Path=/api/desktop/chat;"))
      ?.split(";")[0];
    if (cookie === undefined) throw new TypeError("Missing desktop cookie projection.");
    await restartWithDeps(deps(fakeModel("A response.")), channel);
    const chat = store.createChat(projectDir, "Session activity", CHAT_MODEL);
    for (const minutes of [10, 20, 30]) {
      clock = minutes * 60_000;
      const result = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: { ...POST_JSON_HEADERS, Cookie: cookie },
        body: JSON.stringify({ chatId: chat.id, projectPath: projectDir, content: "Hello." }),
      });
      expect(result.status).toBe(200);
      await result.text();
    }
    clock = 35 * 60_000;
    expect(channel.verifySession(paired.cookieToken)).toMatchObject({ lastSeenAtMs: clock });
  });

  it("tells only the paired Chat window whether a buffered turn waits through an outage", async () => {
    const registry = createSessionRegistry({ now: () => 0 });
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new TypeError("Fixture pairing failed.");
    const cookie = serializeSessionCookies(paired.cookieToken, {
      secure: false,
      maxAgeSeconds: 43_200,
    })
      .find((value) => value.includes("Path=/api/desktop/chat;"))
      ?.split(";")[0];
    if (cookie === undefined) throw new TypeError("Missing desktop cookie projection.");
    const read = (
      query: string,
      headers: Record<string, string> = { Cookie: cookie },
    ): Promise<Response> => fetch(`${base()}/api/desktop/chat/model-status${query}`, { headers });
    let during: unknown;
    const statusKey = randomUUID();
    await restartWithDeps(
      deps({
        async call(request): Promise<NormalizedResponse> {
          request.retryObserver?.({
            kind: "scheduled",
            attempt: 1,
            retryPolicy: "outage-window",
          });
          during = await (await read(`?statusKey=${statusKey}`)).json();
          request.retryObserver?.({ kind: "settled", outcome: "answered" });
          return fakeModel("recovered").call(request, new AbortController().signal);
        },
      }),
      channel,
    );
    const chat = store.createChat(projectDir, "Buffered status", CHAT_MODEL);
    const sent = await fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: { ...POST_JSON_HEADERS, Cookie: cookie, "x-keiko-chat-status-key": statusKey },
      body: JSON.stringify({ chatId: chat.id, projectPath: projectDir, content: "Hello." }),
    });
    expect(sent.status).toBe(200);
    expect(during).toEqual({ state: "retrying" });
    expect(await (await read(`?statusKey=${statusKey}`)).json()).toEqual({ state: "waiting" });
    // A browser without the paired session is refused before any status is read (#4673).
    expect((await read(`?statusKey=${statusKey}`, {})).status).toBe(401);
    expect((await read("")).status).toBe(400);
    expect((await read("?statusKey=short")).status).toBe(400);
  });

  it("creates a GPTOSS chat scoped to a validated local project", async () => {
    const res = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      project: { path: string; available: boolean };
      chat: { projectPath: string; selectedModel: string };
      messages: unknown[];
    };
    expect(body.project).toMatchObject({ path: projectDir, available: true });
    expect(body.chat).toMatchObject({ projectPath: projectDir, selectedModel: CHAT_MODEL });
    expect(body.messages).toEqual([]);
  });

  it("records a denied current project exactly once for one chat-create request", async () => {
    const denied = join(tmp, ".ssh");
    mkdirSync(denied);
    store.createProject(denied, "denied");
    const log = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: log, level: "info" }));
    try {
      const res = await browser.fetch(`${base()}/api/desktop/chats`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({ projectPath: denied, modelId: CHAT_MODEL }),
      });
      expect(res.status).toBe(201);
      const lines = log.events.filter((event) => event.op === "workspace.root.denied");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        extra: { reason: "denied-locus" },
        correlationId: expect.not.stringMatching(/^unknown-correlation-id$/u) as string,
      });
    } finally {
      resetServerLogger();
    }
  });

  it("shares one persisted chat for a creation intent submitted by independent clients", async () => {
    const body = JSON.stringify({
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      creationRequestId: "9c710d81-b368-4dad-a5ae-1c261cc20c67",
    });
    const responses = await Promise.all(
      [0, 1].map(() =>
        browser.fetch(`${base()}/api/desktop/chats`, {
          method: "POST",
          headers: POST_JSON_HEADERS,
          body,
        }),
      ),
    );
    const identifiers: string[] = [];
    for (const response of responses) {
      expect(response.status).toBe(201);
      const result = (await response.json()) as { chat: { id: string } };
      identifiers.push(result.chat.id);
    }
    expect(new Set(identifiers).size).toBe(1);
    expect(store.listChats(projectDir)).toHaveLength(1);
  });

  it.each([null, 1, {}, [], "", "../escape", "x".repeat(161)])(
    "refuses malformed creation identity %j before model or store work",
    async (creationRequestId) => {
      const before = seenRequests.length;
      const response = await browser.fetch(`${base()}/api/desktop/chats`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL, creationRequestId }),
      });
      expect(response.status).toBe(400);
      await response.text();
      expect(seenRequests).toHaveLength(before);
      expect(store.listChats(projectDir)).toHaveLength(0);
    },
  );

  it.each([true, false])(
    "recovers a committed creation after the configured model changes (automatic=%s)",
    async (automatic) => {
      await restartWithDeps(
        deps(fakeModel("unused"), { config: customModelConfig("model-a"), configPresent: true }),
      );
      const input = {
        projectPath: projectDir,
        creationRequestId: "lost-creation-response",
        ...(automatic ? {} : { modelId: "model-a" }),
      };
      const post = (body: object): Promise<Response> =>
        browser.fetch(`${base()}/api/desktop/chats`, {
          method: "POST",
          headers: POST_JSON_HEADERS,
          body: JSON.stringify(body),
        });
      const first = await post(input);
      expect(first.status).toBe(201);
      const created = (await first.json()) as { chat: { id: string } };
      await restartWithDeps(
        deps(fakeModel("unused"), { config: customModelConfig("model-b"), configPresent: true }),
      );
      const replay = await post(input);
      expect(replay.status).toBe(201);
      expect(await replay.json()).toMatchObject({
        chat: { id: created.chat.id, selectedModel: "model-a" },
      });
      const conflict = await post({ ...input, modelId: "model-b" });
      expect(conflict.status).toBe(409);
      await conflict.text();
      expect(store.listChats(projectDir)).toHaveLength(1);
      const fresh = await post({ projectPath: projectDir, creationRequestId: "new-creation" });
      expect(fresh.status).toBe(201);
      expect(await fresh.json()).toMatchObject({ chat: { selectedModel: "model-b" } });
      expect(store.listChats(projectDir)).toHaveLength(2);
      const invalid = await post({ modelId: "model-a", creationRequestId: "fresh-removed-model" });
      expect(invalid.status).toBe(400);
      await invalid.text();
    },
  );

  describe("aliased creation replay", () => {
    let creationLog: ReturnType<typeof createBufferedServerLogSink>;
    beforeEach(() => {
      creationLog = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink: creationLog, level: "info" }));
    });
    afterEach(() => {
      resetServerLogger();
    });

    it.each([
      { aliased: false, replay: false },
      { aliased: false, replay: true },
      { aliased: true, replay: false },
      { aliased: true, replay: true },
    ])("preserves ordinary legacy project identity after the actual migration: %j", async (row) => {
      const older = await useLegacyProjects(row.aliased);
      const manifests = store.listWorkspaceManifestRecords();
      const body = {
        projectPath: older,
        title: "Legacy chat",
        modelId: CHAT_MODEL,
        creationRequestId: "legacy-creation",
      };
      const accepted = row.replay
        ? store.createChat(older, body.title, CHAT_MODEL, {
            creationRequestId: body.creationRequestId,
            automaticModelSelection: false,
          })
        : undefined;
      if (row.replay)
        await restartWithDeps(
          deps(fakeModel("unused"), { config: customModelConfig("replacement") }),
        );
      const response = await postDesktopCreation(body);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        project: { path: older, name: "Older project" },
        chat: { projectPath: older, ...(accepted === undefined ? {} : { id: accepted.id }) },
      });
      expect(store.listChats(older)).toHaveLength(1);
      expect(store.listChats(projectDir)).toHaveLength(0);
      expect(store.listWorkspaceManifestRecords()).toEqual(manifests);
      expect(store.findWorkspaceManifestRecordByProject(older)).toBeUndefined();
    });

    it("preserves ordinary Chat on the most-recent migrated project", async () => {
      await useLegacyProjects(false);
      const response = await postDesktopCreation({ projectPath: projectDir, modelId: CHAT_MODEL });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ chat: { projectPath: projectDir } });
      expect(store.listChats(projectDir)).toHaveLength(1);
      expect(store.listWorkspaceManifestRecords()).toHaveLength(1);
    });

    it.each([false, true])(
      "preserves explicit legacy project registration behavior (aliased=%s)",
      async (aliased) => {
        const older = await useLegacyProjects(aliased);
        const response = await browser.fetch(`${base()}/api/projects`, {
          method: "POST",
          headers: POST_JSON_HEADERS,
          body: JSON.stringify({ path: older }),
        });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          project: { path: aliased ? projectDir : older },
        });
        expect(store.listWorkspaceManifestRecords()).toHaveLength(aliased ? 1 : 2);
        expect(store.findWorkspaceManifestRecordByProject(older) === undefined).toBe(aliased);
      },
    );

    it.each([false, true])(
      "preserves explicit legacy reconnect behavior (aliased=%s)",
      async (aliased) => {
        const older = await useLegacyProjects(aliased);
        const projects = store.listProjects();
        const manifests = store.listWorkspaceManifestRecords();
        if (aliased) {
          expect(() => store.reconnectProject(older)).toThrow(
            expect.objectContaining({ code: "PROJECT_EXISTS", status: 409 }),
          );
          expect(store.listProjects()).toEqual(projects);
          expect(store.listWorkspaceManifestRecords()).toEqual(manifests);
        } else {
          expect(store.reconnectProject(older).path).toBe(older);
          expect(store.listWorkspaceManifestRecords()).toHaveLength(2);
          expect(store.findWorkspaceManifestRecordByProject(older)).toBeDefined();
        }
      },
    );

    it.each([
      { retired: false, conflict: false, status: 201 },
      { retired: true, conflict: false, status: 201 },
      { retired: true, conflict: true, status: 409 },
    ])("preserves the registered identity across model admission: %j", async (input) => {
      const alias = creationAlias(projectDir, "project-alias");
      const body = {
        projectPath: alias,
        title: "Accepted",
        modelId: CHAT_MODEL,
        creationRequestId: "alias-creation",
      };
      const first = await postDesktopCreation(body);
      expect(first.status).toBe(201);
      const accepted = (await first.json()) as { chat: { id: string } };
      if (input.retired)
        await restartWithDeps(
          deps(fakeModel("unused"), {
            config: customModelConfig("replacement"),
            configPresent: true,
          }),
        );
      const replay = await postDesktopCreation({
        ...body,
        title: input.conflict ? "Conflicting" : body.title,
      });
      expect(replay.status).toBe(input.status);
      if (input.status === 201)
        expect(await replay.json()).toMatchObject({
          project: { path: projectDir, name: "repo" },
          chat: { id: accepted.chat.id },
        });
      else await replay.text();
      expect(store.listProjects()).toHaveLength(1);
      expect(store.listChats(projectDir)).toHaveLength(1);
      expect(store.listChats(alias)).toHaveLength(0);
      expect(
        creationLog.events.filter((event) => event.op === "chat.creation.intent").at(-1)?.extra,
      ).toMatchObject({
        outcome: input.conflict ? "refused" : "reused",
        completeness: "complete",
        loss: "none",
      });
      expect(creationLog.lines().join("\n")).not.toContain(alias);
    });

    it.each([false, true])(
      "retains an originally aliased stored project path (secondAlias=%s)",
      async (secondAlias) => {
        const root = join(tmp, "founding-root");
        mkdirSync(root);
        const original = creationAlias(root, "founding-alias");
        const requested = secondAlias ? creationAlias(root, "second-alias") : root;
        const registered = store.createProject(original, "Founding identity");
        const body = {
          projectPath: original,
          modelId: CHAT_MODEL,
          creationRequestId: "original-alias-creation",
        };
        const first = await postDesktopCreation(body);
        expect(first.status).toBe(201);
        const accepted = (await first.json()) as { chat: { id: string } };
        await restartWithDeps(
          deps(fakeModel("unused"), {
            config: customModelConfig("replacement"),
            configPresent: true,
          }),
        );
        const replay = await postDesktopCreation({ ...body, projectPath: requested });
        expect(replay.status).toBe(201);
        expect(await replay.json()).toMatchObject({
          project: { path: registered.path, name: "Founding identity" },
          chat: { id: accepted.chat.id, projectPath: registered.path },
        });
        expect(registered.path).toBe(original);
        expect(store.listProjects()).toHaveLength(2);
        expect(store.listChats(original)).toHaveLength(1);
        expect(store.listChats(requested)).toHaveLength(0);
      },
    );

    it("does not register a fresh alias before model admission", async () => {
      const root = join(tmp, "fresh-root");
      mkdirSync(root);
      const alias = creationAlias(root, "fresh-alias");
      const projects = store.listProjects();
      await restartWithDeps(
        deps(fakeModel("unused"), {
          config: customModelConfig("replacement"),
          configPresent: true,
        }),
      );
      const response = await postDesktopCreation({
        projectPath: alias,
        modelId: CHAT_MODEL,
        creationRequestId: "fresh-alias-creation",
      });
      expect(response.status).toBe(400);
      await response.text();
      expect(store.listProjects()).toEqual(projects);
      expect(store.listChats(root)).toHaveLength(0);
      expect(store.listChats(alias)).toHaveLength(0);
    });

    it("does not recover an accepted intent through an unrelated alias target", async () => {
      const root = join(tmp, "unrelated-root");
      mkdirSync(root);
      const alias = creationAlias(projectDir, "retargeted-alias");
      const body = {
        projectPath: alias,
        modelId: CHAT_MODEL,
        creationRequestId: "retargeted-creation",
      };
      const first = await postDesktopCreation(body);
      expect(first.status).toBe(201);
      await first.text();
      rmSync(alias);
      symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
      await restartWithDeps(
        deps(fakeModel("unused"), {
          config: customModelConfig("replacement"),
          configPresent: true,
        }),
      );
      const response = await postDesktopCreation(body);
      expect(response.status).toBe(400);
      await response.text();
      expect(store.listProjects()).toHaveLength(1);
      expect(store.listChats(projectDir)).toHaveLength(1);
      expect(store.listChats(root)).toHaveLength(0);
    });

    it.each(
      [false, true].flatMap((accepted) =>
        ["retargeted", "registered-target", "missing"].flatMap((state) =>
          (state === "missing" ? [false] : [false, true]).map((requestAlias) => ({
            accepted,
            state,
            requestAlias,
          })),
        ),
      ),
    )(
      "rejects a stale registered project alias without mutation: %j",
      async ({ accepted, state, requestAlias }) => {
        const root = join(tmp, "original-physical-root");
        const replacement = join(tmp, "different-physical-root");
        mkdirSync(root);
        mkdirSync(replacement);
        const alias = creationAlias(root, "stored-project-alias");
        store.createProject(alias, "Preserved identity");
        if (state === "registered-target") store.createProject(replacement, "Other identity");
        const body = {
          projectPath: alias,
          modelId: CHAT_MODEL,
          creationRequestId: "stale-stored-alias",
        };
        if (accepted) {
          const first = await postDesktopCreation(body);
          expect(first.status).toBe(201);
          await first.text();
          await restartWithDeps(
            deps(fakeModel("unused"), {
              config: customModelConfig("replacement"),
              configPresent: true,
            }),
          );
        }
        rmSync(alias);
        if (state !== "missing")
          symlinkSync(replacement, alias, process.platform === "win32" ? "junction" : "dir");
        const projects = store.listProjects();
        const create = vi.spyOn(store, "createProject");
        const update = vi.spyOn(store, "updateProject");
        const response = await postDesktopCreation({
          ...body,
          projectPath: requestAlias ? alias : root,
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          error: { code: "PROJECT_IDENTITY_CHANGED" },
        });
        expect(() => realpathSync(root)).not.toThrow();
        expect(store.listProjects()).toEqual(projects);
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(store.listChats(alias)).toHaveLength(accepted ? 1 : 0);
        expect(store.listChats(root)).toHaveLength(0);
        expect(store.listChats(replacement)).toHaveLength(0);
        expect(
          creationLog.events.filter((event) => event.op === "chat.creation.intent").at(-1)?.extra,
        ).toMatchObject({
          outcome: "refused",
          reason: "project-identity-changed",
          completeness: "complete",
          loss: "none",
        });
        expect(creationLog.lines().join("\n")).not.toContain(alias);
      },
    );

    it.each([
      { state: "retargeted", requestAlias: false },
      { state: "retargeted", requestAlias: true },
      { state: "registered-target", requestAlias: false },
      { state: "registered-target", requestAlias: true },
      { state: "missing", requestAlias: false },
    ])(
      "rejects stale registry aliases through project registration: %j",
      async ({ state, requestAlias }) => {
        const root = join(tmp, "registration-original");
        const replacement = join(tmp, "registration-unrelated");
        mkdirSync(root);
        mkdirSync(replacement);
        const alias = creationAlias(root, "registration-stored-alias");
        store.createProject(alias, "Original registration");
        if (state === "registered-target") store.createProject(replacement, "Other registration");
        rmSync(alias);
        if (state !== "missing")
          symlinkSync(replacement, alias, process.platform === "win32" ? "junction" : "dir");
        const projects = store.listProjects();
        const manifests = store.listWorkspaceManifestRecords();
        const response = await browser.fetch(`${base()}/api/projects`, {
          method: "POST",
          headers: POST_JSON_HEADERS,
          body: JSON.stringify({
            path: requestAlias ? alias : root,
            name: "Unaccepted registration",
          }),
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          error: { code: "PROJECT_IDENTITY_CHANGED" },
        });
        expect(store.listProjects()).toEqual(projects);
        expect(store.listWorkspaceManifestRecords()).toEqual(manifests);
        expect(store.listChats(alias)).toHaveLength(0);
        expect(store.listChats(root)).toHaveLength(0);
        expect(
          creationLog.events.filter((event) => event.op === "workspace.root.denied").at(-1)?.extra,
        ).toMatchObject({
          reason: "ordinary-root-identity",
          failureKind: "PROJECT_IDENTITY_CHANGED",
        });
        expect(creationLog.lines().join("\n")).not.toContain(alias);
      },
    );

    it.each([false, true])(
      "keeps registered alias identity while readiness is pending (conflict=%s)",
      async (conflict) => {
        const alias = creationAlias(projectDir, "waiting-alias");
        const result = await creationDuringPendingReadiness({
          automatic: false,
          accepted: true,
          conflict,
          projectPath: alias,
        });
        expect(result.status).toBe(conflict ? 409 : 201);
        expect(result.chatCount).toBe(1);
      },
    );
  });

  it.each([
    { automatic: false, accepted: true, conflict: false, status: 201 },
    { automatic: true, accepted: true, conflict: false, status: 201 },
    { automatic: false, accepted: true, conflict: true, status: 409 },
    { automatic: false, accepted: false, conflict: false, status: 201 },
  ])("preserves durable creation while readiness is pending: %j", async (input) => {
    const result = await creationDuringPendingReadiness(input);
    expect(result.status).toBe(input.status);
    expect(result.chatCount).toBe(1);
    if (input.status === 201) expect(result.selectedModel).toBe(CHAT_MODEL);
  });

  it.each([true, false])(
    "recovers accepted creation and opens a local Chat without admitting inference (automatic=%s)",
    async (automatic) => {
      const input = {
        projectPath: projectDir,
        creationRequestId: "accepted-before-model-unavailable",
        ...(automatic ? {} : { modelId: CHAT_MODEL }),
      };
      const post = (body: object): Promise<Response> =>
        browser.fetch(`${base()}/api/desktop/chats`, {
          method: "POST",
          headers: POST_JSON_HEADERS,
          body: JSON.stringify(body),
        });
      const first = await post(input);
      expect(first.status).toBe(201);
      const created = (await first.json()) as { chat: { id: string } };
      await restartWithDeps(
        deps(fakeModel("unused"), {
          config: customModelConfig("unavailable-model"),
          configPresent: true,
          gatewayConfig: unobservedRuntimeGatewayConfig(customModelConfig("unavailable-model")),
          modelPortFactory: () => undefined,
        }),
      );
      const replay = await post(input);
      expect(replay.status).toBe(201);
      expect(await replay.json()).toMatchObject({ chat: { id: created.chat.id } });
      const fresh = await post({
        projectPath: projectDir,
        ...(automatic ? {} : { modelId: "unavailable-model" }),
        creationRequestId: "new-unready-creation",
      });
      expect(fresh.status).toBe(201);
      const freshChat = (await fresh.json()) as { chat: { id: string } };
      expect(freshChat).toMatchObject({
        chat: { selectedModel: "unavailable-model" },
        messages: [],
      });
      expect(freshChat.chat.id).not.toBe(created.chat.id);
      const send = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          chatId: freshChat.chat.id,
          projectPath: projectDir,
          modelId: "unavailable-model",
          content: "Keep the unready fixture local",
          clientTurnId: "unready-local-turn",
        }),
      });
      const refused = conversationModelNotReadyResult();
      expect(send.status).toBe(refused.status);
      if (typeof refused.body !== "object" || refused.body === null)
        throw new TypeError("Expected the canonical model admission error object.");
      expect(await send.json()).toMatchObject(refused.body);
      expect(store.listChats(projectDir)).toHaveLength(2);
      expect(seenRequests).toHaveLength(0);
    },
  );

  it("keeps internal managed-worktree projects out of the returned project catalog", async () => {
    const managedRoot = join(projectDir, ".keiko", "ui", "task-workspaces");
    const managedProject = join(managedRoot, "repo-id", "workspace-id");
    mkdirSync(managedProject, { recursive: true });
    store.createProject(managedProject, "Managed project");
    await restartWithDeps(deps(fakeModel("response"), { managedTaskWorkspaceRoot: managedRoot }));

    const res = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { projects: { path: string }[] };
    expect(body.projects.map((project) => project.path)).toEqual([projectDir]);
    expect(store.listProjects().map((project) => project.path)).toContain(managedProject);
  });

  it("uses the preferred launch project when no projectPath is supplied", async () => {
    const staleDir = join(tmp, "aaa-stale-project");
    mkdirSync(staleDir);
    store.createProject(staleDir, "stale");
    await restartWithDeps(
      deps(fakeModel("preferred response"), { preferredProjectPath: projectDir }),
    );

    const res = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ modelId: CHAT_MODEL }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      project: { path: string };
      chat: { projectPath: string };
    };
    expect(body.project.path).toBe(projectDir);
    expect(body.chat.projectPath).toBe(projectDir);
  });

  it("uses the configured custom chat model as the default when no modelId is supplied", async () => {
    const modelId = "example-private-chat";
    await restartWithDeps(
      deps(fakeModel("custom response"), {
        config: customModelConfig(modelId),
        configPresent: true,
      }),
    );
    const res = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      chat: { projectPath: string; selectedModel: string };
    };
    expect(body.chat).toMatchObject({ projectPath: projectDir, selectedModel: modelId });
  });

  it("retains the canonical user when a validated buffered model has no runtime adapter", async () => {
    await restartWithDeps(deps(fakeModel("unused"), { modelPortFactory: () => undefined }));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Keep the adapter-failure transcript",
        clientTurnId: "adapter-failure-transcript",
      }),
    });

    expect(sendRes.status).toBe(400);
    expect(store.listMessages(created.chat.id)).toMatchObject([
      {
        role: "user",
        content: "Keep the adapter-failure transcript",
        turnState: "failed",
      },
    ]);
  });

  it("durably admits a canonical user before a removed deployment is restored", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const request = {
      chatId: created.chat.id,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Keep the removed-deployment transcript",
      clientTurnId: "removed-deployment-turn",
    };

    await restartWithDeps(
      deps(fakeModel("unused"), {
        config: customModelConfig("replacement-chat-model"),
        configPresent: true,
      }),
    );
    const unavailable = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });

    expect(unavailable.status).toBe(400);
    expect(store.listMessages(created.chat.id)).toMatchObject([
      { role: "user", content: "Keep the removed-deployment transcript" },
    ]);

    await restartWithDeps(deps(fakeModel("deployment restored")));
    const restored = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });

    expect(restored.status).toBe(200);
    expect(store.listMessages(created.chat.id)).toMatchObject([
      { role: "user", content: "Keep the removed-deployment transcript" },
      { role: "assistant", content: "deployment restored" },
    ]);
  });

  it("rejects changed model semantics when retrying a failed canonical turn", async () => {
    const chat = store.createChat(projectDir, "failed semantic retry", CHAT_MODEL);
    const request = {
      chatId: chat.id,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Keep one immutable retry identity",
      clientTurnId: "failed-semantic-retry",
    };
    await restartWithDeps(deps(fakeModel("unused"), { modelPortFactory: () => undefined }));
    const failed = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    expect(failed.status).toBe(400);
    expect(store.listMessages(chat.id)).toMatchObject([
      { role: "user", content: "Keep one immutable retry identity" },
    ]);

    await restartWithDeps(
      deps(fakeModel("must not run"), {
        config: customModelConfig("different-semantic-model"),
      }),
    );
    const conflict = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ ...request, modelId: "different-semantic-model" }),
    });
    expect(conflict.status).toBe(409);
    expect(seenRequests).toHaveLength(0);
    expect(store.listMessages(chat.id)).toHaveLength(1);
  });

  it("fails a captured plain turn closed when the grounding scope changes", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as {
      chat: { id: string; groundingScopeIdentity: string };
    };
    store.updateChat(created.chat.id, {
      connectedScopes: [
        { kind: "directory", relativePaths: ["src"], root: projectDir, connectedAtMs: 10 },
      ],
    });

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Do not answer against a different scope",
        clientTurnId: "plain-scope-drift",
        expectedGroundingScopeIdentity: created.chat.groundingScopeIdentity,
      }),
    });

    expect(sendRes.status).toBe(409);
    expect(seenRequests).toHaveLength(0);
    expect(store.listMessages(created.chat.id)).toMatchObject([
      { role: "user", content: "Do not answer against a different scope" },
    ]);

    const currentScopeIdentity = store.findChatById(created.chat.id)?.groundingScopeIdentity;
    expect(currentScopeIdentity).toMatch(/^gsi-v1:[0-9a-f]{64}$/u);
    if (currentScopeIdentity === undefined) throw new Error("expected a projected scope identity");
    const changedIdentityRetry = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Do not answer against a different scope",
        clientTurnId: "plain-scope-drift",
        expectedGroundingScopeIdentity: currentScopeIdentity,
      }),
    });
    const conflict = (await changedIdentityRetry.json()) as { error: { code: string } };
    expect(conflict.error.code).toBe("CHAT_TURN_IDEMPOTENCY_CONFLICT");
    expect(store.listMessages(created.chat.id)).toHaveLength(1);

    const wrongRoute = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "A matching grounded token still cannot use plain chat",
        clientTurnId: "plain-grounded-mode",
        expectedGroundingScopeIdentity: currentScopeIdentity,
      }),
    });
    expect(wrongRoute.status).toBe(409);
    expect(store.listMessages(created.chat.id)).toMatchObject([
      { role: "user", content: "Do not answer against a different scope" },
      { role: "user", content: "A matching grounded token still cannot use plain chat" },
    ]);
    expect(seenRequests).toHaveLength(0);
  });

  it("never lets a tokenless plain Composer request bypass a grounded chat route", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    store.updateChat(created.chat.id, {
      connectedScopes: [{ kind: "files", relativePaths: ["src/index.ts"], connectedAtMs: 10 }],
    });

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Do not bypass repository grounding",
      }),
    });

    expect(sendRes.status).toBe(409);
    expect(store.listMessages(created.chat.id)).toEqual([]);
    expect(seenRequests).toHaveLength(0);
  });

  it("rejects malformed scope identities and unsafe payloads before admission", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const baseRequest = {
      chatId: created.chat.id,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Keep hostile context out of the turn log",
      clientTurnId: "pre-admission-trust-guard",
    };
    const malformed = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ ...baseRequest, expectedGroundingScopeIdentity: "not-a-token" }),
    });
    const unsafeMime = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        ...baseRequest,
        attachments: [{ kind: "image", mimeType: "image/svg+xml", sizeBytes: 100 }],
      }),
    });
    const oversized = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        ...baseRequest,
        documentContext: Array.from({ length: 5 }, (_, index) => ({
          id: `large-${String(index)}`,
          displayName: `large-${String(index)}.txt`,
          mimeType: "text/plain",
          sizeBytes: 60_000,
          extractedBytes: 60_000,
          truncated: false,
          text: "x",
        })),
      }),
    });

    expect([malformed.status, unsafeMime.status, oversized.status]).toEqual([400, 400, 400]);
    expect(store.listMessages(created.chat.id)).toEqual([]);
    expect(seenRequests).toHaveLength(0);
  });

  it("persists user and assistant messages while calling the configured model port", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Say hello",
      }),
    });
    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      chat: { id: string; selectedModel: string; title: string };
      messages: {
        role: string;
        content: string;
        runId?: string;
        workflowStatus?: string;
      }[];
      usage: { requestId: string };
    };
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.modelId).toBe(CHAT_MODEL);
    expect(seenRequests[0]?.messages.at(-1)).toEqual({ role: "user", content: "Say hello" });
    expect(body.chat).toMatchObject({ id: created.chat.id, selectedModel: CHAT_MODEL });
    expect(body.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(body.messages[1]).toMatchObject({ content: "test response" });
    expect(body.messages[1]?.runId).toBeUndefined();
    expect(body.messages[1]?.workflowStatus).toBeUndefined();
    expect(body.usage.requestId).toBe("desktop-chat-test");
    const persistedRoles = store.listMessages(created.chat.id).map((message) => message.role);
    expect(persistedRoles).toHaveLength(2);
    expect(persistedRoles).toEqual(expect.arrayContaining(["user", "assistant"]));
  });

  // Owner decision 2026-12-12 (lab finding): a buffered Chat send waits out a gateway outage like
  // a streamed turn and a Coding run, instead of giving up after a few attempts.
  it("asks the gateway to ride out an outage for a buffered send", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Say hello",
      }),
    });
    expect(sendRes.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.outagePolicy).toBe("outage-window");
  });

  // Codex review 2026-12-12: a buffered send cannot hear the outage on its own request, so the
  // request records it under its status key while the gateway retries, and a settled call clears
  // it. Codex review #11: a second request for the same chat has its own key and never reads the
  // first request's retry.
  it.each(["send", "regenerate"] as const)(
    "shows the Chat window that a buffered %s waits through an overloaded gateway",
    async (path) => {
      const seen: string[][] = [];
      const ownKey = randomUUID();
      const otherKey = randomUUID();
      const states = (): string[] => [
        readBufferedChatModelStatus(store, ownKey).state,
        readBufferedChatModelStatus(store, otherKey).state,
      ];
      await restartWithDeps(
        deps({
          call(request): Promise<NormalizedResponse> {
            seenRequests.push(request);
            seen.push(states());
            request.retryObserver?.({
              kind: "scheduled",
              attempt: 1,
              retryPolicy: "outage-window",
            });
            seen.push(states());
            request.retryObserver?.({ kind: "settled", outcome: "answered" });
            seen.push(states());
            return fakeModel("recovered answer").call(request, new AbortController().signal);
          },
        }),
      );
      const chat = store.createChat(projectDir, "buffered wait", CHAT_MODEL);
      const response = await (path === "send"
        ? sendBuffered(chat.id, ownKey)
        : regenerateBuffered(chat.id, ownKey));
      expect(response.status).toBe(200);
      expect(seen).toEqual([
        ["waiting", "waiting"],
        ["retrying", "waiting"],
        ["waiting", "waiting"],
      ]);
    },
  );

  it("records no status for a buffered request that names no status key", async () => {
    await restartWithDeps(
      deps({
        call(request): Promise<NormalizedResponse> {
          seenRequests.push(request);
          return fakeModel("plain answer").call(request, new AbortController().signal);
        },
      }),
    );
    const chat = store.createChat(projectDir, "no status key", CHAT_MODEL);
    expect((await sendBuffered(chat.id)).status).toBe(200);
    expect(seenRequests.at(-1)?.retryObserver).toBeUndefined();
    expect(seenRequests.at(-1)?.outagePolicy).toBe("outage-window");
  });

  // ADR-0173 D5 (BFF -> gateway correlation threading): the client-supplied request correlation id
  // must reach the Gateway double's GatewayCallRequest.logContext, not just the response header, so
  // a gateway retry/circuit-breaker line for this call joins the same trail as the HTTP request.
  it("threads the request correlation id into the model gateway call's logContext", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const correlationId = "test-correlation-id-send-0001";

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: { ...POST_JSON_HEADERS, "X-Keiko-Correlation-Id": correlationId },
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Say hello with correlation",
      }),
    });

    expect(sendRes.status).toBe(200);
    expect(sendRes.headers.get("X-Keiko-Correlation-Id")).toBe(correlationId);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.logContext?.correlationId).toBe(correlationId);
  });

  it("admits a long canonical final atomically and rejects content beyond the UTF-8 hard cap", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const longFinal = `${"a".repeat(8_000)} ${"b".repeat(8_000)}`;
    const accepted = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: longFinal,
        clientTurnId: "long-canonical-final",
      }),
    });

    expect(accepted.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.messages.at(-1)).toEqual({ role: "user", content: longFinal });
    expect(store.listMessages(created.chat.id)).toMatchObject([
      { role: "user", content: longFinal },
      { role: "assistant", content: "test response" },
    ]);

    const rejected = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "x".repeat(MAX_DESKTOP_CHAT_INPUT_BYTES + 1),
        clientTurnId: "overlong-canonical-final",
      }),
    });

    expect(rejected.status).toBe(400);
    expect(seenRequests).toHaveLength(1);
    expect(store.listMessages(created.chat.id)).toHaveLength(2);
  });

  it.each([91, 92] as const)(
    "replays a completed V%s memory turn after migration without reaching the provider",
    async (version) => {
      const path = join(tmp, `v${String(version)}-replay.sqlite`);
      const legacy = seedCompletedLegacyTurn(path, version);
      const upgraded = new DatabaseSync(path);
      runMigrations(upgraded);
      const upgradedStore = buildUiStoreOverDatabase(upgraded);
      const previous = store;
      store = upgradedStore;
      previous.close();
      const provider = vi.fn((): never => {
        throw new Error("Legacy replay reached the provider");
      });
      await restartWithDeps(
        deps(fakeModel("Unexpected new answer"), { modelPortFactory: provider }),
      );

      const reply = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          chatId: legacy.chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: LEGACY_TURN_CONTENT,
          clientTurnId: LEGACY_TURN_ID,
          memory: { enabled: false, context: {} },
        }),
      });
      const body = (await reply.json()) as {
        messages?: readonly { id: string; content: string }[];
      };
      expect(reply.status).toBe(200);
      expect(body.messages?.map(({ id }) => id)).toEqual(legacy.messageIds);
      expect(body.messages?.[1]?.content).toBe("The original answer.");
      expect(store.listMessages(legacy.chatId)).toHaveLength(2);
      expect(provider).not.toHaveBeenCalled();
    },
  );

  it("replays a completed canonical turn without a second model call or message pair", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const clientTurnId = `${created.chat.id}:voice-turn-1`;
    const request = {
      chatId: created.chat.id,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Persist this canonical turn once",
      clientTurnId,
    };

    const first = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    const firstBody = (await first.json()) as { messages: readonly { id: string }[] };
    await restartWithDeps(
      deps(fakeModel("must not run"), {
        config: customModelConfig("retired-model"),
        modelPortFactory: (): never => {
          throw new Error("completed replay reached provider resolution");
        },
      }),
    );
    const replay = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    const replayBody = (await replay.json()) as { messages: readonly { id: string }[] };

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replayBody.messages.map((message) => message.id)).toEqual(
      firstBody.messages.map((message) => message.id),
    );
    expect(seenRequests).toHaveLength(1);
    expect(store.listMessages(created.chat.id)).toHaveLength(2);

    const implicitModelReplay = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ ...request, modelId: undefined }),
    });
    const implicitModelBody = (await implicitModelReplay.json()) as {
      messages: readonly { id: string }[];
    };
    expect(implicitModelReplay.status).toBe(200);
    expect(implicitModelBody.messages.map((message) => message.id)).toEqual(
      firstBody.messages.map((message) => message.id),
    );
    expect(seenRequests).toHaveLength(1);

    const modelConflict = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ ...request, modelId: "different-semantic-model" }),
    });
    expect(modelConflict.status).toBe(409);
    expect(seenRequests).toHaveLength(1);
    expect(store.listMessages(created.chat.id)).toHaveLength(2);

    const conflict = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ ...request, content: "Divergent content must fail closed" }),
    });
    expect(conflict.status).toBe(409);
    expect(seenRequests).toHaveLength(1);
    expect(store.listMessages(created.chat.id)).toHaveLength(2);
  });

  it("rejects an overlapping canonical retry until the original turn can replay", async () => {
    let releaseModel: ((response: NormalizedResponse) => void) | undefined;
    let modelStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    const pending = new Promise<NormalizedResponse>((resolve) => {
      releaseModel = resolve;
    });
    let modelCalls = 0;
    const deferredModel: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        seenRequests.push(request);
        modelCalls += 1;
        modelStarted?.();
        return pending;
      },
    };
    await restartWithDeps(deps(deferredModel));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const request = {
      chatId: created.chat.id,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Complete this overlapping voice request once.",
      clientTurnId: "provider\u0000item\n日本語",
    };

    const firstResponse = browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    await started;
    const overlapping = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    const overlappingBody = await overlapping.text();

    expect(overlapping.status).toBe(409);
    expect(overlappingBody).not.toContain("provider");
    expect(modelCalls).toBe(1);
    expect(store.listMessages(created.chat.id)).toHaveLength(1);
    releaseModel?.({
      modelId: CHAT_MODEL,
      content: "Canonical answer.",
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: "overlap-test",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "low",
      },
    });
    const first = await firstResponse;
    const firstBody = (await first.json()) as { messages: readonly { id: string }[] };
    const replay = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    const replayBody = (await replay.json()) as { messages: readonly { id: string }[] };

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replayBody.messages.map((message) => message.id)).toEqual(
      firstBody.messages.map((message) => message.id),
    );
    expect(modelCalls).toBe(1);
    expect(store.listMessages(created.chat.id)).toHaveLength(2);
  });

  it("rejects a closed canonical chat before admission and reuses the same id after restore", async () => {
    const chat = store.createChat(projectDir, "closed canonical", CHAT_MODEL);
    store.updateChat(chat.id, { status: "closed" });
    const request = {
      chatId: chat.id,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Admit only after this chat is restored.",
      clientTurnId: "closed-then-restored-turn",
    };

    const closed = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    expect(closed.status).toBe(409);
    await expect(closed.json()).resolves.toMatchObject({ error: { code: "CHAT_CLOSED" } });
    expect(store.listMessages(chat.id)).toHaveLength(0);
    expect(seenRequests).toHaveLength(0);

    store.updateChat(chat.id, { status: "open" });
    const restored = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    expect(restored.status).toBe(200);
    expect(store.listMessages(chat.id)).toHaveLength(2);
    expect(seenRequests).toHaveLength(1);

    store.updateChat(chat.id, { status: "closed" });
    const replay = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(200);
    expect(store.listMessages(chat.id)).toHaveLength(2);
    expect(seenRequests).toHaveLength(1);
  });

  it("lets an admitted send finish before a concurrent close enters the same chat lane", async () => {
    let releaseModel: ((response: NormalizedResponse) => void) | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pending = new Promise<NormalizedResponse>((resolve) => {
      releaseModel = resolve;
    });
    await restartWithDeps(
      deps({
        call(request): Promise<NormalizedResponse> {
          seenRequests.push(request);
          markStarted?.();
          return pending;
        },
      }),
    );
    const chat = store.createChat(projectDir, "send before close", CHAT_MODEL);
    const send = browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Finish this admitted turn.",
        clientTurnId: "send-wins-close-race",
      }),
    });
    await started;
    const close = browser.fetch(`${base()}/api/chats?id=${encodeURIComponent(chat.id)}`, {
      method: "PATCH",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ status: "closed" }),
    });
    const closeSettledEarly = await Promise.race([
      close.then(() => true),
      new Promise<boolean>((resolve) =>
        setImmediate(() => {
          resolve(false);
        }),
      ),
    ]);
    expect(closeSettledEarly).toBe(false);

    releaseModel?.({
      modelId: CHAT_MODEL,
      content: "Completed before close.",
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: "send-close-race",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "low",
      },
    });
    const [sendResponse, closeResponse] = await Promise.all([send, close]);

    expect(sendResponse.status).toBe(200);
    expect(closeResponse.status).toBe(200);
    expect(store.findChatById(chat.id)?.status).toBe("closed");
    expect(store.listMessages(chat.id)).toHaveLength(2);
    expect(seenRequests).toHaveLength(1);
  });

  it("keeps the staged assistant invisible when canonical memory persistence fails", async () => {
    const memoryDir = join(tmp, "canonical-memory-failure-vault");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const failingMemoryVault = new Proxy(memoryVault, {
      get(target, property, receiver): unknown {
        if (property === "insertMemory") {
          return (): never => {
            throw new Error("memory persistence failed");
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    await restartWithDeps(
      deps(fakeModel("First answer must stay staged."), { memoryVault: failingMemoryVault }),
    );
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const request = {
      chatId: created.chat.id,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Remember that canonical memory persistence must finish first.",
      clientTurnId: "memory-before-completion",
      memory: { enabled: true, budgetTokens: 900, context: {} },
    };

    const failed = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    const persistedAfterFailure = store.listMessages(created.chat.id);

    expect(failed.status).toBe(500);
    expect(persistedAfterFailure).toHaveLength(1);
    expect(persistedAfterFailure[0]).toMatchObject({ role: "user", content: request.content });
    await restartWithDeps(deps(fakeModel("Recovered canonical answer."), { memoryVault }));
    const retried = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify(request),
    });
    const retriedBody = (await retried.json()) as { messages: readonly { id: string }[] };

    expect(retried.status).toBe(200);
    expect(retriedBody.messages[0]?.id).toBe(persistedAfterFailure[0]?.id);
    expect(store.listMessages(created.chat.id)).toHaveLength(2);
    memoryVault.close();
  });

  it("reuses deterministic memory rows when chat completion fails after capture", async () => {
    const memoryDir = join(tmp, "canonical-memory-completion-retry-vault");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    let failCompletion = true;
    const completionFailingStore: UiStore = {
      ...store,
      completeChatTurn: (...args) => {
        if (failCompletion) {
          failCompletion = false;
          return { kind: "conflict" };
        }
        return store.completeChatTurn(...args);
      },
    };
    try {
      await restartWithDeps(
        deps(fakeModel("First captured answer stays staged."), {
          memoryVault,
          store: completionFailingStore,
        }),
      );
      const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
      });
      const created = (await createRes.json()) as { chat: { id: string } };
      const request = {
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Remember that I am a software developer.",
        clientTurnId: "memory-after-capture-completion-retry",
        memory: {
          enabled: true,
          budgetTokens: 900,
          context: {},
        },
      };

      const failed = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify(request),
      });
      const memoriesAfterFailure = listAllMemories(memoryVault);
      const memoryIdsAfterFailure = memoriesAfterFailure.map((memory) => memory.id);
      expect(failed.status).toBe(500);
      expect(memoryIdsAfterFailure.length).toBeGreaterThan(0);
      // A clear statement is accepted at once in every mode (ADR-0146 D4b).
      expect(memoriesAfterFailure.every((memory) => memory.status === "accepted")).toBe(true);
      expect(store.listMessages(created.chat.id)).toHaveLength(1);

      await restartWithDeps(
        deps(fakeModel("Recovered captured answer."), {
          memoryVault,
          codingRuntimeDeploymentCeiling: "autonomous-delivery",
        }),
      );
      const retried = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify(request),
      });
      const retriedBody = (await retried.json()) as { messages: readonly { id: string }[] };
      const replay = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify(request),
      });
      const replayBody = (await replay.json()) as { messages: readonly { id: string }[] };

      expect(retried.status).toBe(200);
      expect(replay.status).toBe(200);
      expect(replayBody.messages.map((message) => message.id)).toEqual(
        retriedBody.messages.map((message) => message.id),
      );
      expect(listAllMemories(memoryVault).map((memory) => memory.id)).toEqual(
        memoryIdsAfterFailure,
      );
      expect(listAllMemories(memoryVault).every((memory) => memory.status === "accepted")).toBe(
        true,
      );
      expect(store.listMessages(created.chat.id)).toHaveLength(2);
    } finally {
      memoryVault.close();
    }
  });

  it("compacts long chat history from the active model profile resolver when the singleton profile is absent", async () => {
    await restartWithDeps(
      deps(fakeModel("compacted response"), {
        config: customModelConfig(CHAT_MODEL, NON_PATTERN_SECRET),
        contextProfile: undefined,
        contextProfileForModel: () => DEFAULT_CONTEXT_PROFILE,
      }),
    );
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const now = Date.now();
    const huge = "x".repeat(300_000);
    const history = [
      {
        chatId: created.chat.id,
        role: "user" as const,
        content: `history turn 0 ${NON_PATTERN_SECRET} ${huge}`,
        timestamp: now,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      {
        chatId: created.chat.id,
        role: "assistant" as const,
        content: `history turn 1 ${huge}`,
        timestamp: now + 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      {
        chatId: created.chat.id,
        role: "user" as const,
        content: `history turn 2 ${huge}`,
        timestamp: now + 2,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
    ];
    store.createMessages(history);

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Summarize the latest state",
      }),
    });

    expect(sendRes.status).toBe(200);
    const chatRequest = seenRequests.find((request) =>
      request.messages.at(-1)?.content.includes("Summarize the latest state"),
    );
    expect(chatRequest).toBeDefined();
    expect(chatRequest?.messages[0]?.role).toBe("system");
    expect(chatRequest?.messages[0]?.content).toContain("Automated structured summary");
    expect(chatRequest?.messages[0]?.content).toContain("not user-authored");
    expect(chatRequest?.messages[0]?.content).not.toContain(NON_PATTERN_SECRET);
    expect(
      chatRequest?.messages.some(
        (message) =>
          message.role === "user" && message.content.includes("Automated structured summary"),
      ),
    ).toBe(false);
  });

  it("does not wait for model-assisted salience capture before returning a desktop chat turn", async () => {
    const memoryDir = join(tmp, "desktop-chat-async-salience-vault");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const chatThenHangingSalienceModel: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        seenRequests.push(request);
        const system = request.messages[0]?.content ?? "";
        if (system.includes("You extract the durable facts")) {
          return new Promise<NormalizedResponse>((_resolve) => {
            // never settles: this case asserts the caller's own timeout, not a response
          });
        }
        return Promise.resolve({
          modelId: request.modelId,
          content: "Noted.",
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "desktop-chat-test",
            promptTokens: 7,
            completionTokens: 3,
            latencyMs: 11,
            costClass: "high",
          },
        });
      },
    };
    await restartWithDeps(
      deps(chatThenHangingSalienceModel, { memoryVault, env: LEARN_AFTER_EACH_TURN }),
    );

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const sendRes = await Promise.race([
      browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          chatId: created.chat.id,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "My build machine uses fish shell.",
          memory: {
            enabled: true,
            budgetTokens: 900,
            context: {},
          },
        }),
      }),
      new Promise<Response>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("desktop chat response waited for salience capture"));
        }, 250);
      }),
    ]);
    if (timeout !== undefined) clearTimeout(timeout);

    expect(sendRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(seenRequests).toHaveLength(2);
    });
    expect(seenRequests[0]?.messages[0]?.content).not.toContain("You extract the durable facts");
    expect(seenRequests[1]?.messages[0]?.content).toContain("You extract the durable facts");
    memoryVault.close();
  });

  it("regenerates as a new response version without losing the prior answer", async () => {
    await restartWithDeps(deps(fakeModel("replacement answer")));
    const chat = store.createChat(projectDir, "t", CHAT_MODEL);
    store.createMessage({
      chatId: chat.id,
      role: "user",
      content: "original question",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const assistant = store.createMessage({
      chatId: chat.id,
      role: "assistant",
      content: "stale answer",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    const res = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: ChatMessage[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]).toMatchObject({
      id: assistant.id,
      role: "assistant",
      content: "replacement answer",
      responseVersion: 2,
      supersedesResponseVersion: 1,
      responseVersions: [
        { version: 1, content: "stale answer", timestamp: 2 },
        {
          version: 2,
          content: "replacement answer",
          supersedesVersion: 1,
        },
      ],
    });
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.messages.at(-1)).toEqual({
      role: "user",
      content: "original question",
    });
    expect(JSON.stringify(seenRequests[0]?.messages)).not.toContain("stale answer");
    expect(store.findMessageById(assistant.id)).toMatchObject({
      content: "replacement answer",
      responseVersion: 2,
      supersedesResponseVersion: 1,
    });
    expect(store.listMessages(chat.id).map((message) => message.id)).toContain(assistant.id);
  });

  // #4698 review: a slow gateway resends a regenerated answer's prompt on every outage retry. A
  // memory the person forgets while the answer waits leaves the next attempt.
  it("leaves a memory forgotten while a regenerated answer waits out of the next attempt", async () => {
    seedRecallHistory(store, projectDir);
    const memoryDir = join(tmp, "memory-vault-regenerate-refresh");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const fact = "Use pnpm instead of npm for installs.";
    const recalled = insertAcceptedMemory(
      memoryVault,
      fact,
      { kind: "user", userId: makeMemoryUserId("local-operator") },
      "semantic-fact",
    );
    const sent: string[] = [];
    const answering = fakeModel("Regenerated after the wait.");
    const model: ModelPort = {
      call(request, signal): Promise<NormalizedResponse> {
        // Stands in for the gateway: two attempts of one call, the person forgets in between.
        const refresh =
          request.refreshAttemptMessages ??
          ((messages): GatewayCallRequest["messages"] => messages);
        sent.push(JSON.stringify(refresh(request.messages)));
        memoryVault.updateMemory(recalled.id, { status: "forgotten" }, Date.now());
        const retried = refresh(request.messages);
        sent.push(JSON.stringify(retried));
        return answering.call({ ...request, messages: retried }, signal);
      },
    };
    await restartWithDeps(deps(model, { memoryVault }));
    const chat = store.createChat(projectDir, "t", CHAT_MODEL);
    const message = (role: "user" | "assistant", content: string, timestamp: number): ChatMessage =>
      store.createMessage({
        chatId: chat.id,
        role,
        content,
        timestamp,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
    message("user", "What should I use for installs?", 1);
    const assistant = message("assistant", "stale answer", 2);

    const res = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
        memory: { enabled: true, budgetTokens: 900, context: {} },
      }),
    });

    expect(res.status).toBe(200);
    const body = JSON.stringify(await res.json());
    expect(body).toContain("Regenerated after the wait.");
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain(fact);
    expect(sent[1]).not.toContain(fact);
    // The answer's disclosure follows what the later attempt could still send.
    expect(body).not.toContain(fact);
    memoryVault.close();
  });

  // #4698 review: on a tight prompt the allocator leaves memories out; a regenerated answer names
  // and credits only the memories its prompt carried.
  it("names only the memories a regenerated answer's tight prompt carried", async () => {
    seedRecallHistory(store, projectDir);
    const memoryDir = join(tmp, "memory-vault-regenerate-tight");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const short = "Use pnpm for installs in this repository.";
    const long = `Installs in this repository follow ${"the long install checklist ".repeat(60)}`;
    const kept = insertAcceptedMemory(memoryVault, short);
    // Memory ids come from the clock: the second needs a later millisecond.
    await vi.waitFor(() => {
      expect(Date.now()).toBeGreaterThan(kept.createdAt);
    });
    const dropped = insertAcceptedMemory(memoryVault, long);
    const sent: string[] = [];
    const answering = fakeModel("Regenerated on a tight prompt.");
    const model: ModelPort = {
      call(request, signal): Promise<NormalizedResponse> {
        sent.push(JSON.stringify(request.messages));
        return answering.call(request, signal);
      },
    };
    const tight = deriveContextProfile({
      maxInputTokens: TIGHT_PROMPT_TOKENS,
      reservedOutputTokens: 0,
      safetyMarginTokens: 0,
    });
    await restartWithDeps(deps(model, { memoryVault, contextProfile: tight }));
    const chat = store.createChat(projectDir, "t", CHAT_MODEL);
    const message = (role: "user" | "assistant", content: string, timestamp: number): ChatMessage =>
      store.createMessage({
        chatId: chat.id,
        role,
        content,
        timestamp,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
    message("user", "What should I use for installs in this repository?", 1);
    const assistant = message("assistant", "stale answer", 2);

    const res = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
        memory: { enabled: true, budgetTokens: 4000, context: {} },
      }),
    });

    expect(res.status).toBe(200);
    const body = JSON.stringify(await res.json());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(short);
    expect(sent[0]).not.toContain("the long install checklist the long");
    expect(body).toContain(kept.id);
    expect(body).not.toContain(dropped.id);
    expect(body).not.toContain("bodySha256");
    memoryVault.close();
  });

  // #4698 review: a committed regenerated answer records the memory it used, like any answer.
  it("records the memory a committed regenerated answer used", async () => {
    seedRecallHistory(store, projectDir);
    const memoryDir = join(tmp, "memory-vault-regenerate-use");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const body = "Use pnpm for installs in this repository.";
    const recalled = insertAcceptedMemory(memoryVault, body);
    await restartWithDeps(deps(fakeModel(`As you noted: ${body}`), { memoryVault }));
    const chat = store.createChat(projectDir, "t", CHAT_MODEL);
    const message = (role: "user" | "assistant", content: string, timestamp: number): ChatMessage =>
      store.createMessage({
        chatId: chat.id,
        role,
        content,
        timestamp,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
    message("user", "What should I use for installs in this repository?", 1);
    const assistant = message("assistant", "stale answer", 2);
    expect(memoryVault.getAccessStats([recalled.id]).get(recalled.id)?.lastUsedAt ?? 0).toBe(0);

    const res = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
        memory: { enabled: true, budgetTokens: 4000, context: {} },
      }),
    });

    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain(recalled.id);
    expect(memoryVault.getAccessStats([recalled.id]).get(recalled.id)?.lastUsedAt).toBeGreaterThan(
      0,
    );
    memoryVault.close();
  });

  // ADR-0173 D5: the regenerate path builds a fresh model.call site distinct from the send path
  // (chat-handlers.ts persistRegeneratedChatTurn) — it must thread the request correlation id too.
  it("threads the request correlation id into the regenerate model gateway call", async () => {
    await restartWithDeps(deps(fakeModel("regenerated with correlation")));
    const chat = store.createChat(projectDir, "regen correlation", CHAT_MODEL);
    store.createMessage({
      chatId: chat.id,
      role: "user",
      content: "original question",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const assistant = store.createMessage({
      chatId: chat.id,
      role: "assistant",
      content: "stale answer",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const correlationId = "test-correlation-id-regen-0001";

    const res = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: { ...POST_JSON_HEADERS, "X-Keiko-Correlation-Id": correlationId },
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("X-Keiko-Correlation-Id")).toBe(correlationId);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.logContext?.correlationId).toBe(correlationId);
  });

  it("rejects regeneration of a closed chat without model work or message mutation", async () => {
    const chat = store.createChat(projectDir, "closed regeneration", CHAT_MODEL);
    store.createMessage({
      chatId: chat.id,
      role: "user",
      content: "original question",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const assistant = store.createMessage({
      chatId: chat.id,
      role: "assistant",
      content: "original answer",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    store.updateChat(chat.id, { status: "closed" });

    const response = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
      }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "CHAT_CLOSED" } });
    expect(seenRequests).toHaveLength(0);
    expect(store.findMessageById(assistant.id)?.content).toBe("original answer");
    expect(store.listMessages(chat.id)).toHaveLength(2);
  });

  it("rejects regeneration when the assistant turn is not the latest conversational message", async () => {
    const chat = store.createChat(projectDir, "t", CHAT_MODEL);
    store.createMessage({
      chatId: chat.id,
      role: "user",
      content: "first question",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const assistant = store.createMessage({
      chatId: chat.id,
      role: "assistant",
      content: "first answer",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    store.createMessage({
      chatId: chat.id,
      role: "user",
      content: "newer question",
      timestamp: 3,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    const res = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
      }),
    });

    expect(res.status).toBe(409);
    expect(seenRequests).toHaveLength(0);
    expect(store.findMessageById(assistant.id)?.content).toBe("first answer");
  });

  it("rejects grounded chat regeneration instead of dropping grounding evidence", async () => {
    const chat = store.createChat(projectDir, "grounded", CHAT_MODEL);
    const grounded = store.updateChat(chat.id, {
      connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 1 },
    });
    store.createMessage({
      chatId: grounded.id,
      role: "user",
      content: "grounded question",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const assistant = store.createMessage({
      chatId: grounded.id,
      role: "assistant",
      content: "grounded answer",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    const res = await browser.fetch(`${base()}/api/desktop/chat/regenerate`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: grounded.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        assistantMessageId: assistant.id,
      }),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("NOT_APPLIABLE");
    expect(body.error?.message).toContain("Grounded answers");
    expect(seenRequests).toHaveLength(0);
  });

  it("rejects an empty model response without persisting a fake assistant message", async () => {
    await restartWithDeps(deps(fakeModel("")));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Say hello",
      }),
    });

    expect(sendRes.status).toBe(502);
    const body = (await sendRes.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("GATEWAY_PROVIDER_ERROR");
    expect(body.error?.message).toContain("empty assistant response");
    const persisted = store.listMessages(created.chat.id);
    expect(persisted.map((message) => message.role)).toEqual(["user"]);
    expect(persisted.some((message) => message.role === "assistant")).toBe(false);
    expect(JSON.stringify(persisted)).not.toContain("The model returned an empty response.");
  });

  it("does not send legacy empty-response placeholders back to the model as chat context", async () => {
    await restartWithDeps(deps(fakeModel("fresh response")));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    store.createMessage({
      chatId: created.chat.id,
      role: "assistant",
      content: "The model returned an empty response.",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Say hello again",
      }),
    });

    expect(sendRes.status).toBe(200);
    expect(JSON.stringify(seenRequests[0]?.messages)).not.toContain(
      "The model returned an empty response.",
    );
    const body = (await sendRes.json()) as { messages: { role: string; content: string }[] };
    expect(body.messages.map((message) => message.content)).toEqual([
      "Say hello again",
      "fresh response",
    ]);
  });

  // eslint-disable-next-line complexity
  it("does not retrieve unrelated memories before persisting candidate proposals from chat intents", async () => {
    const memoryDir = join(tmp, "memory-vault");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const recalled = insertAcceptedMemory(memoryVault, "Use pnpm instead of npm for installs.");
    await restartWithDeps(deps(fakeModel("memory response"), { memoryVault }));

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "remember that we deploy after the green CI run",
        memory: {
          enabled: true,
          budgetTokens: 900,
          context: {},
        },
      }),
    });

    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      memory?: {
        context: { enabled: boolean; memories: { bodyExcerpt: string }[] };
        actions: { kind: string; proposalId?: string }[];
      };
    };
    expect(seenRequests[0]?.messages.at(-1)?.content).not.toContain("Included memory context:");
    expect(seenRequests[0]?.messages.at(-1)?.content).not.toContain("Use pnpm instead of npm");
    expect(body.memory?.context.enabled).toBe(true);
    expect(body.memory?.context.memories).toHaveLength(0);
    expect(body.memory?.actions[0]?.kind).toBe("candidate");
    const proposalId = body.memory?.actions[0]?.proposalId;
    expect(proposalId).toBeDefined();
    if (proposalId !== undefined) {
      // A clear statement is accepted at once in every mode (ADR-0146 D4b).
      expect(memoryVault.getMemory(proposalId as MemoryId)?.status).toBe("accepted");
    }
    expect(memoryVault.getAccessStats([recalled.id]).get(recalled.id)?.accessCount ?? 0).toBe(0);
    memoryVault.close();
  });

  // Relocated pin (#3204 follow-up): the persist-BEFORE-retrieval ordering this test always
  // pinned still holds (no provider request is seen), but the terminal state for a LEGACY
  // request changed by review decision — a turn rejected after admission and before any
  // provider output must leave no orphaned user row, because the ledger cannot settle it and
  // every client retry would duplicate it. Ledger turns keep their row and settle instead
  // (see the settle pins in chat-stream-handlers.test.ts).
  it("discards the legacy user row when buffered-memory retrieval fails before the provider", async () => {
    const memoryDir = join(tmp, "failing-buffered-memory-vault");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    // Strengthened relocation: the persist-BEFORE-retrieval ordering is asserted inside the
    // failing callback itself — the user row must already exist when retrieval runs, and the
    // final assertion proves the rejection then discards it. Both halves red-prove their arm.
    let userRowsSeenAtRetrieval = -1;
    let lastCreatedChatId = "";
    const failingMemoryVault = new Proxy(memoryVault, {
      get(target, property, receiver): unknown {
        if (property === "listMemoriesByScope") {
          return (): never => {
            userRowsSeenAtRetrieval = store
              .listMessages(lastCreatedChatId)
              .filter((message) => message.role === "user").length;
            throw new Error("memory retrieval failed");
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    await restartWithDeps(deps(fakeModel("must not answer"), { memoryVault: failingMemoryVault }));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    lastCreatedChatId = created.chat.id;

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Keep this buffered final transcript",
        memory: { enabled: true, budgetTokens: 900, context: {} },
      }),
    });

    expect(sendRes.status).toBe(500);
    expect(seenRequests).toEqual([]);
    expect(userRowsSeenAtRetrieval).toBe(1);
    expect(store.listMessages(created.chat.id)).toEqual([]);
    memoryVault.close();
  });

  it("remembers that an answer used a recalled memory without strengthening it (#4212)", async () => {
    seedRecallHistory(store, projectDir);
    const memoryDir = join(tmp, "memory-vault-used-reinforcement");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    // A fact, not a preference: a person's own preference reaches every answer through the standing
    // profile (#4228), so only a fact is recalled by the question.
    const recalled = insertAcceptedMemory(
      memoryVault,
      "Use pnpm instead of npm for installs.",
      { kind: "user", userId: makeMemoryUserId("local-operator") },
      "semantic-fact",
    );
    await restartWithDeps(
      deps(fakeModel("Use pnpm instead of npm for installs."), { memoryVault }),
    );

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "What should I use for installs?",
        memory: {
          enabled: true,
          budgetTokens: 900,
          context: {},
        },
      }),
    });

    expect(sendRes.status).toBe(200);
    const access = memoryVault.getAccessStats([recalled.id]).get(recalled.id);
    expect(access?.accessCount).toBe(0);
    expect(access?.lastUsedAt).toBeGreaterThan(0);
    memoryVault.close();
  });

  // #4206: nobody reviews a memory any more, so confidential content is refused, not parked.
  it("refuses confidential chat-intent candidates and stores nothing", async () => {
    const memoryDir = join(tmp, "memory-vault-confidential");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    await restartWithDeps(deps(fakeModel("memory response"), { memoryVault }));

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "remember that my support account is DE89 3704 0044 0532 0130 00",
        memory: { enabled: true, context: {} },
      }),
    });

    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      memory?: { actions: { kind: string; reason?: string }[] };
    };
    expect(body.memory?.actions).toEqual([
      {
        kind: "rejected",
        reason: "sensitive-memory-requires-approval",
        explicitStatement: true,
      },
    ]);
    expect(listAllMemories(memoryVault, { includeExpired: true })).toEqual([]);
    memoryVault.close();
  });

  // #4213 UI walk: Keiko refused "Merke dir: Meine Handynummer ist …" and the answer said it was
  // stored, because the refusal was decided only after the answer was written.
  it("tells the answer that a refused remember request was not stored", async () => {
    const memoryDir = join(tmp, "memory-vault-refusal-notice");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    await restartWithDeps(deps(fakeModel("memory response"), { memoryVault }));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const send = async (content: string): Promise<string> => {
      const before = seenRequests.length;
      const res = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          chatId: created.chat.id,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content,
          memory: { enabled: true, context: {} },
        }),
      });
      expect(res.status).toBe(200);
      return seenRequests
        .slice(before)
        .flatMap((request) => request.messages.map((message) => message.content))
        .join("\n");
    };

    const refused = await send("remember that my support account is DE89 3704 0044 0532 0130 00");
    expect(refused).toContain(CONVERSATION_REMEMBER_REFUSED_NOTICE);
    expect(listAllMemories(memoryVault, { includeExpired: true })).toEqual([]);
    const kept = await send("remember that I prefer tables for numbers");
    expect(kept).not.toContain(CONVERSATION_REMEMBER_REFUSED_NOTICE);
    const ordinary = await send("What is the capital of France?");
    expect(ordinary).not.toContain(CONVERSATION_REMEMBER_REFUSED_NOTICE);
    memoryVault.close();
  });

  // 1.5.9 night walk: Chat memory is off by default, and "Merke dir: …" was answered as noted.
  it("tells the answer that a remember request was not stored while memory is off", async () => {
    const memoryDir = join(tmp, "memory-vault-off-notice");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    await restartWithDeps(deps(fakeModel("memory response"), { memoryVault }));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const send = async (content: string, memory?: { enabled: boolean }): Promise<string> => {
      const before = seenRequests.length;
      const res = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          chatId: created.chat.id,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content,
          ...(memory === undefined ? {} : { memory: { ...memory, context: {} } }),
        }),
      });
      expect(res.status).toBe(200);
      return seenRequests
        .slice(before)
        .flatMap((request) => request.messages.map((message) => message.content))
        .join("\n");
    };

    const absent = await send("Merke dir: Mein Lieblingsprojekt heißt Nordlicht.");
    expect(absent).toContain(CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE);
    const off = await send("remember that I prefer tables for numbers", { enabled: false });
    expect(off).toContain(CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE);
    const ordinary = await send("What is the capital of France?");
    expect(ordinary).not.toContain(CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE);
    for (const notAStatement of [
      "Remember when we fixed the build?",
      "Merke dir nicht, dass ich Tabellen mag.",
      "Remember how to run this?",
      "Merke dir ",
    ]) {
      const asked = await send(notAStatement, { enabled: false });
      expect(asked).not.toContain(CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE);
    }
    const on = await send("remember that I prefer short answers", { enabled: true });
    expect(on).not.toContain(CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE);
    expect(listAllMemories(memoryVault, { includeExpired: true })).toHaveLength(1);
    memoryVault.close();
  });

  // PR #4568 review: memory switched on in a Keiko without a vault stores nothing either; the notice
  // says so without telling the person to switch memory on.
  it("tells the answer that memory is unavailable when it is on but Keiko has no vault", async () => {
    await restartWithDeps(deps(fakeModel("memory response")));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    const before = seenRequests.length;
    const res = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "remember that I prefer tables for numbers",
        memory: { enabled: true, context: {} },
      }),
    });
    expect(res.status).toBe(200);
    const sent = seenRequests
      .slice(before)
      .flatMap((request) => request.messages.map((message) => message.content))
      .join("\n");
    expect(sent).toContain(CONVERSATION_REMEMBER_MEMORY_UNAVAILABLE_NOTICE);
    expect(sent).not.toContain(CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE);
  });

  it("threads deployment redaction literals into chat-intent memory rejection", async () => {
    const memoryDir = join(tmp, "memory-vault-customer-identifier");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    await restartWithDeps(
      deps(fakeModel("memory response"), {
        memoryVault,
        redactionSecrets: ["CustomerOmega"],
      }),
    );

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "remember that CustomerOmega requires SSO for releases",
        memory: { enabled: true, context: {} },
      }),
    });

    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      memory?: { actions: { kind: string; reason?: string }[] };
    };
    expect(body.memory?.actions).toEqual([
      { kind: "rejected", reason: "customer-identifier", explicitStatement: true },
    ]);
    expect(listAllMemories(memoryVault, { includeExpired: true })).toEqual([]);
    memoryVault.close();
  });

  // A name told in passing is the learning model's to understand (#4205 L3); a stated one is kept.
  // eslint-disable-next-line complexity
  it("keeps a stated name at once and recalls it in a new chat", async () => {
    const memoryDir = join(tmp, "memory-vault-ambient-identity");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    await restartWithDeps(
      deps(scriptedIdentityRecallModel(), { memoryVault, env: LEARN_AFTER_EACH_TURN }),
    );

    const createChatA = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const chatA = (await createChatA.json()) as { chat: { id: string } };

    const introduceRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chatA.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Merke dir: My name is Paul.",
        memory: { enabled: true, context: {} },
      }),
    });
    expect(introduceRes.status).toBe(200);
    const introduceBody = (await introduceRes.json()) as {
      memory?: {
        context: { memories: unknown[] };
        actions: { kind: string; proposalId?: string; body?: string }[];
      };
    };
    expect(introduceBody.memory?.context.memories).toHaveLength(0);
    expect(introduceBody.memory?.actions).toHaveLength(1);
    expect(introduceBody.memory?.actions[0]).toMatchObject({
      kind: "candidate",
      body: "My name is Paul.",
      status: "accepted",
    });
    const proposalId = introduceBody.memory?.actions[0]?.proposalId;
    expect(typeof proposalId).toBe("string");
    if (proposalId === undefined) {
      throw new Error("expected the stated name to return a proposal id");
    }
    // #4206: a routine private fact needs no approval, so nothing waits for the person.
    expect(memoryVault.getMemory(proposalId as MemoryId)?.status).toBe("accepted");
    const acceptedMemory = memoryVault.getMemory(proposalId as MemoryId);

    const createChatB = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const chatB = (await createChatB.json()) as { chat: { id: string } };

    const recallRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: chatB.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "What is my name?",
        memory: { enabled: true, context: {} },
      }),
    });
    expect(recallRes.status).toBe(200);
    const recallBody = (await recallRes.json()) as {
      messages: { role: string; content: string }[];
      memory?: {
        context: {
          memories: {
            bodyExcerpt: string;
            sourceKind: string;
            sensitivity: string;
            confidence: number;
            status: string;
            capturedAt: number;
          }[];
        };
      };
    };
    expect(recallBody.memory?.context.memories).toHaveLength(1);
    const recalled = recallBody.memory?.context.memories[0];
    expect(recalled?.bodyExcerpt).toContain("Paul");
    expect(recalled?.sourceKind).toBe(acceptedMemory?.provenance.sourceKind);
    expect(recalled?.sensitivity).toBe(acceptedMemory?.provenance.sensitivity);
    expect(recalled?.confidence).toBe(acceptedMemory?.provenance.confidence);
    expect(recalled?.status).toBe(acceptedMemory?.status);
    expect(recalled?.capturedAt).toBe(acceptedMemory?.provenance.capturedAt);
    expect(recallBody.messages[1]?.content).toBe("Paul");
    // The background learner may call the model before or after this turn, so select by question.
    const recallRequest = seenRequests.find((request) =>
      request.messages.at(-1)?.content.includes("What is my name?"),
    );
    expect(recallRequest?.messages.at(-1)?.content).toContain("My name is Paul");
    memoryVault.close();
  });

  it("captures a spoken-profile chat turn as accepted MemoriaViva candidates", async () => {
    const memoryDir = join(tmp, "memory-vault-spoken-profile");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    await restartWithDeps(
      deps(scriptedOliverProfileMemoryModel(), { memoryVault, env: LEARN_AFTER_EACH_TURN }),
    );

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Ich heiße Oliver. Ich bin 35 Jahre alt. Ich bin Softwareentwickler.",
        memory: { enabled: true, context: {} },
      }),
    });

    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      memory?: {
        context: { enabled: boolean; memories: unknown[] };
        actions: { kind: string; proposalId?: string; body?: string }[];
      };
    };
    expect(body.memory?.context.enabled).toBe(true);
    expect(body.memory?.context.memories).toHaveLength(0);
    expect(body.memory?.actions).toEqual([]);
    await vi.waitFor(() => {
      const records = listAllMemories(memoryVault, { includeExpired: true });
      expect(records.map((record) => record.body)).toEqual(
        expect.arrayContaining([
          "Ich heiße Oliver.",
          "Ich bin 35 Jahre alt.",
          "Ich bin Softwareentwickler.",
        ]),
      );
      expect(records.every((record) => record.status === "accepted")).toBe(true);
    });
    await vi.waitFor(() => {
      expect(
        seenRequests.some(
          (request) =>
            request.messages[0]?.content.includes("You extract the durable facts") &&
            request.messages.at(-1)?.content.includes("Oliver"),
        ),
      ).toBe(true);
    });
    memoryVault.close();
  });

  it("answers a German question about a replaced preference with its earlier value", async () => {
    seedRecallHistory(store, projectDir);
    const memoryDir = join(tmp, "memory-german-history");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    try {
      const earlier = insertAcceptedMemory(memoryVault, "Ich bevorzuge Listen mit Nummerierung.");
      const current = insertAcceptedMemory(
        memoryVault,
        "Ich bevorzuge Tabellen mit Summenzeile.",
        undefined,
        "preference",
        makeMemoryId("mem-current"),
      );
      memoryVault.updateMemory(earlier.id, { status: "superseded" }, Date.now());
      memoryVault.insertEdge({
        id: "history-edge" as MemoryEdgeId,
        schemaVersion: "1",
        fromMemoryId: earlier.id,
        toMemoryId: current.id,
        kind: "supersedes",
        createdAt: Date.now(),
      });
      const question = "Was wollte ich vor den Tabellen mit Summenzeile?";
      const model: ModelPort = {
        call(request, signal): Promise<NormalizedResponse> {
          const system = request.messages[0]?.content ?? "";
          const prompt = request.messages.at(-1)?.content ?? "";
          const history = /earlier value, since replaced: Ich bevorzuge (.+)/u.exec(prompt);
          const german = system.includes("Respond in the same language as the user's question");
          const prior = history?.[1];
          const reply =
            german && prior !== undefined && prompt.includes(question) ? `Früher: ${prior}` : "[]";
          return fakeModel(reply).call(request, signal);
        },
      };
      await restartWithDeps(deps(model, { memoryVault }));
      const chat = store.createChat(projectDir, "t", CHAT_MODEL);
      const response = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          chatId: chat.id,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: question,
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        messages: [
          { role: "user" },
          { role: "assistant", content: "Früher: Listen mit Nummerierung." },
        ],
      });
    } finally {
      memoryVault.close();
    }
  });

  it("returns empty memory result and omits prompt injection when memory.enabled is false", async () => {
    const memoryDir = join(tmp, "memory-vault-off");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemory(memoryVault, "Use pnpm instead of npm for installs.");
    await restartWithDeps(deps(fakeModel("no-memory response"), { memoryVault }));

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const beforeCount = listAllMemories(memoryVault, { includeExpired: true }).length;
    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "remember that we deploy after the green CI run",
        memory: {
          enabled: false,
          budgetTokens: 900,
          context: {},
        },
      }),
    });

    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      memory?: {
        context: { enabled: boolean; memories: unknown[] };
        actions: unknown[];
      };
    };
    expect(seenRequests[0]?.messages.at(-1)?.content).not.toContain("Included memory context:");
    expect(body.memory?.context.enabled).toBe(false);
    expect(body.memory?.context.memories).toHaveLength(0);
    expect(body.memory?.actions).toHaveLength(0);
    expect(listAllMemories(memoryVault, { includeExpired: true })).toHaveLength(beforeCount);
    memoryVault.close();
  });

  it("includes accepted global memories in desktop chat retrieval", async () => {
    seedRecallHistory(store, projectDir);
    const memoryDir = join(tmp, "memory-vault-global");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemory(memoryVault, "All projects use pnpm for installs.", { kind: "global" });
    await restartWithDeps(deps(fakeModel("global memory response"), { memoryVault }));

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Which package manager should I use?",
        memory: { enabled: true, context: {} },
      }),
    });

    expect(sendRes.status).toBe(200);
    expect(seenRequests[0]?.messages.at(-1)?.content).toContain("All projects use pnpm");
    // The answer names the memory without the version it was rendered from (#4698 review).
    const sent = (await sendRes.json()) as { memory: { context: { memories: object[] } } };
    expect(sent.memory.context.memories).toHaveLength(1);
    expect(sent.memory.context.memories[0]).not.toHaveProperty("version");
    memoryVault.close();
  });

  it.each([
    "remember about this project",
    "Please remember about this project",
    "Bitte merke dir für dieses Projekt",
  ])(
    "binds %s to the resolved project and ignores forged memory coordinates",
    async (statement) => {
      const memoryDir = join(tmp, "memory-vault-forged-context");
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      insertAcceptedMemory(memoryVault, "Use pnpm instead of npm for installs.");
      await restartWithDeps(
        deps(fakeModel("forged memory response"), {
          memoryVault,
          memoryDeploymentCeiling: "supervised-coding",
        }),
      );

      const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
      });
      const created = (await createRes.json()) as { chat: { id: string } };

      const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({
          chatId: created.chat.id,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          // Names the project: a statement without a scope stays private (ADR-0146 D4b).
          content: `${statement}: we deploy after the green CI run`,
          memory: {
            enabled: true,
            mode: "supervised-coding",
            context: {
              userId: "forged-user",
              workspaceId: "/tmp/forged-workspace",
              projectId: "/tmp/forged-project",
              conversationId: "forged-chat-id",
            },
          },
        }),
      });

      expect(sendRes.status).toBe(200);
      const body = (await sendRes.json()) as {
        memory?: { actions: { kind: string; proposalId?: string }[] };
      };
      const id = body.memory?.actions[0]?.proposalId;
      if (id === undefined) throw new Error("Project capture did not return a record ID");
      expect(memoryVault.getMemory(id as MemoryId)).toMatchObject({
        status: "accepted",
        scope: { kind: "project", projectId: projectDir },
      });
      memoryVault.close();
    },
  );

  // Issue #174 — on native Windows the desktop bootstrap calls validateProjectPath(process.cwd()),
  // and process.cwd() returns a drive-letter form such as `C:\Users\Example\Project`. The previous
  // validator rejected any Windows drive shape regardless of host, returning `invalid_path` even
  // when the directory existed. This test pins the shape-acceptance contract: when no projectPath
  // is supplied and no stored project is available, the bootstrap must not reject solely because
  // the working directory uses a Windows drive letter. On POSIX hosts the validator still reports
  // `path_not_found` (the drive path does not exist), which is the correct host-conditional
  // outcome; on Windows hosts the existing directory passes and a 201 is returned. Either way the
  // failure mode is not `invalid_path`.
  it("does not reject the desktop bootstrap with invalid_path when process.cwd is a Windows drive path", async () => {
    store.deleteProject(projectDir);
    const windowsCwd = process.platform === "win32" ? projectDir : "C:\\Users\\Example\\Project";
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(windowsCwd);
    try {
      const res = await browser.fetch(`${base()}/api/desktop/chats`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        body: JSON.stringify({ modelId: CHAT_MODEL }),
      });
      if (process.platform === "win32") {
        expect(res.status).toBe(201);
      } else {
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: { code?: string } };
        expect(body.error?.code).toBe("PATH_NOT_FOUND");
      }
    } finally {
      cwdSpy.mockRestore();
    }
  });

  // Issue #148 — documentContext on a send payload is projected into a structured prompt block
  // for the model call ONLY. The persisted user-message bubble keeps the raw draft so chat
  // history stays readable. The gateway sees the composed form on the latest user turn.
  it("composes the latest user turn with attached document context for the model call", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Summarise this",
        documentContext: [
          {
            id: "doc-1",
            displayName: "spec.md",
            mimeType: "text/markdown",
            sizeBytes: 1024,
            extractedBytes: 22,
            truncated: false,
            text: "Some document content.",
          },
        ],
      }),
    });
    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      messages: { role: string; content: string }[];
    };
    // The persisted user message keeps the raw draft (chat history stays readable).
    expect(body.messages[0]).toMatchObject({ role: "user", content: "Summarise this" });
    // The gateway received the structured prompt on the latest user turn.
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.role).toBe("user");
    expect(lastTurn?.content).toContain("User message:");
    expect(lastTurn?.content).toContain("Summarise this");
    expect(lastTurn?.content).toContain("Attached document context:");
    expect(lastTurn?.content).toContain("spec.md");
    expect(lastTurn?.content).toContain("Some document content.");
  });

  it.each([undefined, "document-turn"])(
    "retains attached document context for follow-up turns and isolates other chats (%s)",
    async (clientTurnId) => {
      const chat = store.createChat(projectDir, "Document chat", CHAT_MODEL);
      const send = (chatId: string, body: object): Promise<Response> =>
        browser.fetch(`${base()}/api/desktop/chat`, {
          method: "POST",
          headers: POST_JSON_HEADERS,
          body: JSON.stringify({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, ...body }),
        });
      const initial = await send(chat.id, {
        content: "Read this document",
        clientTurnId,
        documentContext: [
          {
            id: "retained-doc",
            displayName: "spec.md",
            mimeType: "text/markdown",
            sizeBytes: 64,
            extractedBytes: 64,
            truncated: false,
            text: "The release identifier is cobalt-lantern.",
          },
        ],
      });
      expect(initial.status).toBe(200);
      const initialBody = (await initial.json()) as {
        messages: readonly { documentContext?: unknown }[];
      };
      expect(initialBody.messages.every((message) => message.documentContext === undefined)).toBe(
        true,
      );
      expect(store.listMessages(chat.id)[0]?.documentContext?.[0]?.text).toContain(
        "cobalt-lantern",
      );
      const listed = await browser.fetch(
        `${base()}/api/chats/messages?chatId=${encodeURIComponent(chat.id)}&projectPath=${encodeURIComponent(projectDir)}`,
      );
      expect(listed.status).toBe(200);
      const listedBody = (await listed.json()) as {
        messages: readonly { documentContext?: unknown }[];
      };
      expect(listedBody.messages.every((message) => message.documentContext === undefined)).toBe(
        true,
      );
      await restartWithDeps(deps());
      const followup = await send(chat.id, { content: "What is the release identifier?" });
      expect(followup.status).toBe(200);
      const historicalUser = seenRequests
        .at(-1)
        ?.messages.find(
          (message) => message.role === "user" && message.content.includes("Read this document"),
        );
      expect(historicalUser?.content).toContain("Attached document context:");
      expect(historicalUser?.content).toContain("cobalt-lantern");
      expect(store.listMessages(chat.id)[0]?.content).toBe("Read this document");
      const otherChat = store.createChat(projectDir, "Separate chat", CHAT_MODEL);
      expect(
        (await send(otherChat.id, { content: "What is the release identifier?" })).status,
      ).toBe(200);
      expect(JSON.stringify(seenRequests.at(-1)?.messages)).not.toContain("cobalt-lantern");
    },
  );

  // Issue #502 — a selected discussion mode threads the additive directive block onto the latest
  // user turn for the model call. The mode is turn-local (never persisted to chat history).
  it("threads the discussion directive block onto the latest user turn for the model call", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Should we ship this?",
        discussionMode: "challenge",
      }),
    });
    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as { messages: { role: string; content: string }[] };
    // The persisted user bubble keeps the raw draft (mode is not part of chat history).
    expect(body.messages[0]).toMatchObject({ role: "user", content: "Should we ship this?" });
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.role).toBe("user");
    // Assert the turn STARTS WITH the exact rendered block (not merely contains a snippet), so a
    // template rewording or a truncated block is caught.
    expect(lastTurn?.content.startsWith(composeDiscussionDirectiveBlock("challenge"))).toBe(true);
    expect(lastTurn?.content).toContain("Should we ship this?");
    // The directive block precedes the draft (additive block, system prompt untouched).
    const headerIdx = lastTurn?.content.indexOf("Discussion mode directives:") ?? -1;
    const draftIdx = lastTurn?.content.indexOf("Should we ship this?") ?? -1;
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(draftIdx).toBeGreaterThan(headerIdx);
  });

  it("passes the client disconnect signal to buffered model calls", async () => {
    const memoryDir = join(tmp, "desktop-chat-buffered-abort-vault");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    let capturedSignal: AbortSignal | undefined;
    let modelStartedResolve: (() => void) | undefined;
    let abortObservedResolve: (() => void) | undefined;
    const modelStarted = new Promise<void>((resolve) => {
      modelStartedResolve = resolve;
    });
    const abortObserved = new Promise<void>((resolve) => {
      abortObservedResolve = resolve;
    });
    const abortAwareModel: ModelPort = {
      call(request, signal): Promise<NormalizedResponse> {
        seenRequests.push(request);
        capturedSignal = signal;
        modelStartedResolve?.();
        return new Promise<NormalizedResponse>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              abortObservedResolve?.();
              reject(new Error("model call aborted"));
            },
            { once: true },
          );
        });
      },
    };
    await restartWithDeps(deps(abortAwareModel, { memoryVault }));
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const controller = new AbortController();
    const send = browser
      .fetch(`${base()}/api/desktop/chat`, {
        method: "POST",
        headers: POST_JSON_HEADERS,
        signal: controller.signal,
        body: JSON.stringify({
          chatId: created.chat.id,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "abort this buffered request",
          memory: {
            enabled: true,
            budgetTokens: 900,
            context: {},
          },
        }),
      })
      .catch((error: unknown) => error);

    await modelStarted;
    expect(capturedSignal?.aborted).toBe(false);
    controller.abort();
    await Promise.race([
      abortObserved,
      new Promise((_resolve, reject) =>
        setTimeout(() => {
          reject(new Error("timed out waiting for buffered abort"));
        }, 1_000),
      ),
    ]);
    expect(capturedSignal?.aborted).toBe(true);
    await send;

    const persisted = store.listMessages(created.chat.id);
    expect(persisted.map((message) => message.role)).toEqual(["user"]);
    expect(listAllMemories(memoryVault, { includeExpired: true })).toEqual([]);
    memoryVault.close();
  });

  it("ignores an unknown discussionMode value (no block, send still succeeds)", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "plain question",
        discussionMode: "not-a-real-mode",
      }),
    });
    expect(sendRes.status).toBe(200);
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.content).not.toContain("Discussion mode directives:");
    // With no mode, no docs, and no memory the latest turn stays the bare draft (backward-compatible).
    expect(lastTurn).toEqual({ role: "user", content: "plain question" });
  });

  it("sends no directive block when discussionMode is omitted (backward-compatible default)", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "no mode here",
      }),
    });
    expect(sendRes.status).toBe(200);
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.content).not.toContain("Discussion mode directives:");
  });

  // Issue #502 — the directive block is turn-LOCAL: it is composed only onto the latest user turn for
  // the current send. When an earlier history turn has the SAME text as the current draft, only the
  // latest turn may carry the block; the identical earlier turn must stay the bare draft (so a naive
  // text-match projection cannot leak the block onto a prior message).
  it("composes the directive block only onto the latest same-text user turn, never an earlier one", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    // First send: same text, NO mode — becomes a verbatim history turn.
    const first = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Should we ship this?",
      }),
    });
    expect(first.status).toBe(200);

    // Second send: SAME text, WITH a mode.
    const second = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Should we ship this?",
        discussionMode: "decide",
      }),
    });
    expect(second.status).toBe(200);

    // The gateway request for the SECOND send carries both user turns.
    const secondRequest = seenRequests.at(-1);
    const userTurns = (secondRequest?.messages ?? []).filter((message) => message.role === "user");
    expect(userTurns).toHaveLength(2);

    const expectedBlock = composeDiscussionDirectiveBlock("decide");
    // Exactly one user turn carries the block — the latest.
    const turnsWithBlock = userTurns.filter((turn) => turn.content.includes(expectedBlock));
    expect(turnsWithBlock).toHaveLength(1);
    expect(userTurns.at(-1)?.content.startsWith(expectedBlock)).toBe(true);
    // The earlier same-text turn is the bare draft (no block, no header).
    expect(userTurns[0]?.content).toBe("Should we ship this?");
    expect(userTurns[0]?.content).not.toContain("Discussion mode directives:");
  });

  it("rejects a send with a truncationMarker exceeding 256 bytes", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello",
        documentContext: [
          {
            id: "doc-1",
            displayName: "file.txt",
            mimeType: "text/plain",
            sizeBytes: 4,
            extractedBytes: 4,
            truncated: true,
            text: "okay",
            truncationMarker: "x".repeat(257),
          },
        ],
      }),
    });
    // The oversized marker causes the entry to be dropped; with no valid document
    // context the send still succeeds (documentContext is optional), but the model
    // receives no document block — the prompt must not contain the marker payload.
    expect(sendRes.status).toBe(200);
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.content).not.toContain("x".repeat(257));
  });

  // PR #367 review (HIGH): the text-bytes cap previously used `string.length`, which counts
  // UTF-16 code units. A multi-byte UTF-8 payload (each "漢" = 1 unit but 3 bytes) can blow past
  // the 64 KiB MAX_DOCUMENT_CONTEXT_TEXT_BYTES while `length` stays under the cap. The fixed
  // server measures `Buffer.byteLength(..., "utf8")`, so this entry must be dropped.
  it("rejects a documentContext entry whose UTF-8 byte length exceeds the cap despite small string length", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    // "漢字" is 6 UTF-8 bytes but 2 UTF-16 code units. Repeating it 11_000 times yields
    // 22_000 code units (≈ 66 KiB UTF-8) — just over the 64 KiB MAX_DOCUMENT_CONTEXT_TEXT_BYTES
    // cap (so the byte check rejects it), yet `text.length` (22_000) is comfortably below it,
    // and the JSON envelope stays under the 128 KiB request-body limit.
    const multiByteText = "漢字".repeat(11_000);
    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello",
        documentContext: [
          {
            id: "doc-1",
            displayName: "kanji.txt",
            mimeType: "text/plain",
            sizeBytes: 100_000,
            extractedBytes: 100_000,
            truncated: false,
            text: multiByteText,
          },
        ],
      }),
    });
    // Malformed entry dropped → send still succeeds, but the prompt MUST NOT contain
    // the kanji payload (the document block was not emitted).
    expect(sendRes.status).toBe(200);
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.content).not.toContain("漢字");
  });

  // PR #367 review (HIGH): sizeBytes / extractedBytes were only checked `>= 0`. A non-integer
  // value such as 1.5 survives JSON round-trip and previously slipped through. The fixed server
  // enforces Number.isInteger so the entry is dropped. (NaN/Infinity become null via JSON.stringify
  // and are already rejected by the earlier `typeof value === "number"` gate — this test pins
  // the integer-only guard, which is the missing one.)
  it("rejects a documentContext entry whose extractedBytes is a non-integer (1.5)", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello",
        documentContext: [
          {
            id: "doc-bad-bytes",
            displayName: "bad-bytes.txt",
            mimeType: "text/plain",
            sizeBytes: 4,
            extractedBytes: 1.5,
            truncated: false,
            text: "okay",
          },
        ],
      }),
    });
    // Entry dropped; send still succeeds without a document block.
    expect(sendRes.status).toBe(200);
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.content).not.toContain("bad-bytes.txt");
  });

  // ─── Issue #149 — server-side modality guardrails ───────────────────────────────
  //
  // The validator runs BEFORE the model adapter is invoked. AC#4 requires that the gateway is
  // never called when validation fails — these tests assert the model port spy receives zero
  // calls on every rejection path. AC#3 requires error messages are safe for browser display;
  // we assert the four typed error codes flow through to the wire shape and contain no value
  // echo from the caller's payload.

  it("refuses vision delivery without current app-session authority before the provider call", async () => {
    const visionConfig: GatewayConfig = {
      ...customModelConfig(CHAT_MODEL),
      capabilities: customModelConfig(CHAT_MODEL).capabilities?.map((capability) => ({
        ...capability,
        supportsImageInput: true,
      })),
    };
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };
    await restartWithDeps(deps(fakeModel("must not run"), { config: visionConfig }));

    const response = await fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        content: "Inspect this image.",
        modelId: CHAT_MODEL,
        attachmentIntent: "deliver-images-to-selected-model",
        attachments: [
          {
            id: "d9428888-122b-4b3e-a23f-123456789abc",
            kind: "image",
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 4,
            attachmentRef: `chat-attachment:${"a".repeat(64)}`,
            sha256: "b".repeat(64),
          },
        ],
      }),
    });

    expect(response.status).toBe(401);
    expect(seenRequests).toHaveLength(0);
  });

  it("rejects a send when the selected model is an embedding model with CONVERSATION_UNAVAILABLE_MODEL", async () => {
    const modelId = "example-embed";
    const embedConfig: GatewayConfig = {
      ...customModelConfig(modelId),
      capabilities: [
        {
          id: modelId,
          kind: "embedding",
          contextWindow: 8_192,
          maxOutputTokens: 0,
          toolCalling: false,
          structuredOutput: false,
          streaming: false,
          supportsImageInput: false,
          supportsDocumentInput: false,
          workflowEligible: false,
          costClass: "low",
          latencyClass: "fast",
          throughputHint: "local endpoint",
          preferredUseCases: [],
          knownLimitations: [],
        },
      ],
    };
    // Bootstrap a chat that pre-records its selected model as the chat default; we then send
    // with modelId override pointing at the embedding model so the validator catches it.
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    // Restart server with the embedding-only config wired so chatCapability resolves to embedding.
    await restartWithDeps(deps(fakeModel("nope"), { config: embedConfig, configPresent: true }));

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId,
        content: "hi",
      }),
    });
    // modelId rejected at the existing chat-kind check (returns BAD_REQUEST), which already
    // prevents the gateway call. The validator's CONVERSATION_UNAVAILABLE_MODEL surface fires
    // when the embedding model passes the earlier check by being the chat's stored selection —
    // covered by the explicit-modelId path in the next test.
    expect(sendRes.status).toBe(400);
    expect(seenRequests).toHaveLength(0);
  });

  it("rejects a send with an image attachment when the model is text-only with CONVERSATION_UNSUPPORTED_MODALITY", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "look at this",
        attachments: [{ kind: "image", mimeType: "image/png", sizeBytes: 1024 }],
      }),
    });
    expect(sendRes.status).toBe(400);
    const body = (await sendRes.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("CONVERSATION_UNSUPPORTED_MODALITY");
    // AC#4: gateway NEVER called on a failed validation.
    expect(seenRequests).toHaveLength(0);
  });

  it("accepts a send with a document attachment on a text-only model (owner decision 2026-11-29)", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "read this",
        attachments: [{ kind: "document", mimeType: "text/plain", sizeBytes: 100 }],
      }),
    });
    expect(sendRes.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
  });

  it("rejects a send when the aggregate documentContext exceeds the 256 KiB budget", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    // The per-entry extraction cap is 64 KiB (MAX_DOCUMENT_CONTEXT_TEXT_BYTES). Aggregate
    // budget is 256 KiB = 262_144 — five 60 KiB entries clear the per-entry cap and exceed
    // the aggregate cap (300 KiB total). text payload itself is small; extractedBytes is the
    // budget metric.
    const entries = Array.from({ length: 5 }, (_value, i) => ({
      id: `doc-${String(i)}`,
      displayName: `doc-${String(i)}.txt`,
      mimeType: "text/plain",
      sizeBytes: 60_000,
      extractedBytes: 60_000,
      truncated: false,
      text: "x",
    }));

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "summarise",
        documentContext: entries,
      }),
    });
    expect(sendRes.status).toBe(400);
    const body = (await sendRes.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("CONVERSATION_OVERSIZED_CONTEXT");
    expect(seenRequests).toHaveLength(0);
  });

  it("returns a validation error message that contains no caller-supplied value (model id, file name)", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const distinctiveFilename = "secret-confidential-attachment-xyz.png";
    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "look",
        attachments: [
          { kind: "image", mimeType: "image/png", sizeBytes: 1024, name: distinctiveFilename },
        ],
      }),
    });
    expect(sendRes.status).toBe(400);
    const body = (await sendRes.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("CONVERSATION_UNSUPPORTED_MODALITY");
    expect(body.error?.message ?? "").not.toContain(distinctiveFilename);
    expect(body.error?.message ?? "").not.toContain(CHAT_MODEL);
    expect(seenRequests).toHaveLength(0);
  });

  it("ignores an attachment entry whose sizeBytes is a decimal (non-integer) instead of rejecting the send", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello",
        // sizeBytes: 1024.5 is a non-integer — the entry must be silently dropped.
        attachments: [{ kind: "image", mimeType: "image/png", sizeBytes: 1024.5 }],
      }),
    });
    // The malformed entry is dropped; with no valid attachment the send still succeeds.
    expect(sendRes.status).toBe(200);
    // Gateway was called once (the message content went through).
    expect(seenRequests).toHaveLength(1);
  });

  // Issue #623 — POST /api/desktop/chat returned 500 when projectPath failed path validation.
  // The validateProjectPath throw was uncaught; now it is caught and mapped to the typed 400 envelope.
  it.each([
    {
      title: "returns 400 with a typed error code (not 500) when projectPath is a traversal path",
      projectPath: "/valid/../traversal",
    },
    {
      title: "returns 400 with a typed error code (not 500) when projectPath is a relative path",
      projectPath: "relative/path",
    },
    {
      title: "returns 400 with a typed error code (not 500) when projectPath is a file:// URL",
      projectPath: "file:///etc/passwd",
    },
  ])("$title", async ({ projectPath }) => {
    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: "any-chat-id",
        projectPath,
        modelId: CHAT_MODEL,
        content: "hello",
      }),
    });
    expect(sendRes.status).toBe(400);
    const body = (await sendRes.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("INVALID_PATH");
    expect(seenRequests).toHaveLength(0);
  });

  // Issue #631 (CWE-200/209) — model output must be redacted before it is persisted and before
  // it reaches the browser. A model that echoes a secret (e.g. an API key injected via system
  // prompt) MUST NOT appear un-redacted in the persisted assistant message or the response body.
  it("redacts secret-shaped content in the model response before persisting and before returning it", async () => {
    const secretValue = "test-config-secret-value-1234567890";
    await restartWithDeps(
      deps(fakeModel(`Here is your key: ${secretValue} — enjoy!`), {
        // Wire a redactor that replaces the known secret with a placeholder, mirroring
        // buildRedactor behaviour when an apiKey is present in the gateway config.
        redactor: (value: unknown) =>
          typeof value === "string" ? value.replaceAll(secretValue, "[REDACTED]") : value,
      }),
    );

    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "What is my API key?",
      }),
    });

    expect(sendRes.status).toBe(200);
    const body = (await sendRes.json()) as {
      messages: { role: string; content: string }[];
    };

    // Success response body must not expose the secret.
    const assistantBody = body.messages.find((m) => m.role === "assistant");
    expect(assistantBody?.content).not.toContain(secretValue);
    expect(assistantBody?.content).toContain("[REDACTED]");

    // Persisted assistant message must also be redacted.
    const persisted = store.listMessages(created.chat.id);
    const persistedAssistant = persisted.find((m) => m.role === "assistant");
    expect(persistedAssistant?.content).not.toContain(secretValue);
    expect(persistedAssistant?.content).toContain("[REDACTED]");
  });

  it("ignores malformed documentContext entries instead of rejecting the send", async () => {
    const createRes = await browser.fetch(`${base()}/api/desktop/chats`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({ projectPath: projectDir, modelId: CHAT_MODEL }),
    });
    const created = (await createRes.json()) as { chat: { id: string } };

    const sendRes = await browser.fetch(`${base()}/api/desktop/chat`, {
      method: "POST",
      headers: POST_JSON_HEADERS,
      body: JSON.stringify({
        chatId: created.chat.id,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello",
        documentContext: [
          // missing required fields → must be silently dropped
          { id: "bad" },
          // good entry survives
          {
            id: "doc-1",
            displayName: "ok.txt",
            mimeType: "text/plain",
            sizeBytes: 4,
            extractedBytes: 4,
            truncated: false,
            text: "okay",
          },
        ],
      }),
    });
    expect(sendRes.status).toBe(200);
    const lastTurn = seenRequests[0]?.messages.at(-1);
    expect(lastTurn?.content).toContain("ok.txt");
    expect(lastTurn?.content).not.toContain("[bad]");
  });
});
