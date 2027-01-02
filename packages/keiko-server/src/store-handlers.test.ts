import type { MessagesResponse } from "@oscharko-dev/keiko-contracts/bff-wire";
import { chatTurnEndAnswerFingerprint } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  resetServerLogger,
  resetServerLogFailureNotices,
} from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
// ADR-0013 D7 — Route handler tests for the 10 additive UI-store routes (13–22). The full set of
// happy and error paths goes through routeRequest dispatch and the SECURITY_HEADERS surface via the
// real createUiServer. Every test injects an in-memory UiStore so the FS is never touched.

import { EventEmitter } from "node:events";
import {
  finishRepositoryRemoval,
  type RepositoryRemovalOutcome,
} from "./coding-runtime/codingRuntimeOrchestrator.js";
import {
  removeRepositoryThroughRunWindows,
  type CodingRunWindowView,
} from "./coding-runtime/codingRunWindowView.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "./store/schema.js";
import {
  createRelationshipStorePort,
  type RelationshipHandlerDeps,
} from "./relationship-handlers.js";
import { UI_HOST } from "./server.js";
import { buildCspHeader } from "./csp.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  createInMemoryUiStore,
  createNodeUiStore,
  type UiStore,
  type ChatConnectedScope,
} from "./store/index.js";
import {
  clearAllGroundedContextIndexes,
  groundedContextIndexRegistry,
  microIndexForGroundedScope,
} from "./grounded-context-index.js";
import { clearAllGroundedTurns, groundedTurnRegistry } from "./grounded-turn-registry.js";
import type { GatewayConfig } from "@oscharko-dev/keiko-model-gateway";
import type { ConnectedContextPack } from "@oscharko-dev/keiko-contracts/connected-context";
import type {
  Chat,
  ChatGitChangeScope,
  GroundedAnswer,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CapsuleSetId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { ChatContextStatusWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { activityLogLossCounters } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  DEFAULT_CHAT_LIST_LIMIT as DEFAULT_CHAT_LIST_PAGE,
  handleDeleteChat,
  handleDeleteProject,
  handleUpdateChat,
  handleListChats,
  handleCompactChatContext,
} from "./store-handlers.js";
import { deriveRepositoryId } from "./task-workspace/naming.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "./task-workspace/active-store.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "./task-workspace/store.js";
import { MAX_CHAT_TITLE_LEN } from "./store/chats.js";
import {
  CHAT_TURN_WAIT_CANCELLED,
  createChatTurnSerializer,
  type ChatTurnSerializer,
} from "./chat-turn-serializer.js";
import type { RouteContext } from "./routes.js";
import { startUiTestServer } from "./ui-test-server/_support.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { githubIssueReaderRepositoryId } from "./coding-context/githubIssueReaderAuthorization.js";
import {
  createCapsule,
  createCapsuleSet,
  openKnowledgeStore,
  resolveKnowledgeStorePath,
  updateCapsuleState,
  type CreateCapsuleInput,
} from "@oscharko-dev/keiko-local-knowledge";
import { createWorkspaceScriptTrustService } from "./workspace-script-trust.js";
import { WorkspaceManifestService } from "./workspace-manifests.js";
import {
  createServerLogger,
  createFileServerLogSink,
  setServerLogger,
  type ServerLogEvent,
} from "./observability/index.js";

// One persisted assistant turn whose grounded answer carries an `indexLifecycle` block — the only
// shape that makes the messages route open the local-knowledge store at all. Returns the assistant
// message id so a caller can assert the turn was actually written.
function seedGroundedLifecycleTurn(
  uiStore: UiStore,
  chatId: string,
  capsuleId: KnowledgeCapsuleId,
): string {
  const blank = {
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  };
  const user = uiStore.createMessage({
    chatId,
    role: "user",
    content: "what changed?",
    timestamp: 1,
    ...blank,
  });
  const assistant = uiStore.createMessage({
    chatId,
    role: "assistant",
    content: "Answer [1].",
    timestamp: 2,
    ...blank,
  });
  const answer: GroundedAnswer = {
    groundingKind: "local-knowledge",
    userMessageId: user.id,
    assistantMessageId: assistant.id,
    content: "Answer [1].",
    citations: [],
    uncertainty: [],
    omittedCount: 0,
    elapsedMs: 1,
    noEvidence: false,
    contextPack: {
      kind: "local-knowledge",
      scopeKind: "capsule",
      scopeId: String(capsuleId),
      scopeLabel: "Quarantined Capsule",
      capsuleCount: 1,
      sourceCount: 0,
      citationCount: 0,
      referenceBudget: 16,
      referencesUsed: 0,
      indexLifecycle: {
        schemaVersion: "local-knowledge-index-lifecycle-v1",
        capturedAt: 1,
        capsules: [{ capsuleId, updatedAt: 1 }],
        stale: false,
      },
    },
  };
  uiStore.attachGroundedAnswer(assistant.id, answer);
  return assistant.id;
}

const POST_HEADERS = { "Content-Type": "application/json", "X-Keiko-CSRF": "1" } as const;
const PATCH_HEADERS = POST_HEADERS;
const DELETE_HEADERS = POST_HEADERS;
const CHAT_MODEL = "example-chat-model";

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function directRouteContext(
  path: string,
  body = "",
): {
  readonly ctx: RouteContext;
  readonly req: IncomingMessage;
  readonly res: RouteContext["res"];
} {
  const req = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  const res = new EventEmitter() as RouteContext["res"] & { writableEnded: boolean };
  res.writableEnded = false;
  return {
    ctx: {
      correlationId: undefined,
      req,
      res,
      params: {},
      url: new URL(`http://localhost${path}`),
    },
    req,
    res,
  };
}

function observeSerializedSignal(
  serializer: ChatTurnSerializer,
  observed: ReturnType<typeof deferred<AbortSignal>>,
): ChatTurnSerializer {
  return {
    ...serializer,
    runExclusive: <T>(
      chatId: string,
      signal: AbortSignal,
      operation: () => T | Promise<T>,
      generation?: AbortController,
    ): Promise<T | typeof CHAT_TURN_WAIT_CANCELLED> => {
      observed.resolve(signal);
      return serializer.runExclusive(chatId, signal, operation, generation);
    },
  };
}

let server: Server;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
let staticRoot: string;
let tmp: string;
let projDir: string;
let store: UiStore;

function deps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    codingAppSessionChannel: browser.channel,
    config: customModelConfig(CHAT_MODEL),
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    ...overrides,
  };
}

function url(path: string): string {
  return `http://${UI_HOST}:${String(port)}${path}`;
}

function customModelConfig(modelId = "example-private-chat"): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl: "https://provider.example/v1",
        apiKey: "example-test-token-1234567890",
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

function testCapsuleInput(overrides: Partial<CreateCapsuleInput> = {}): CreateCapsuleInput {
  const id = overrides.id ?? ("cap-stale-lifecycle" as KnowledgeCapsuleId);
  return {
    id,
    displayName: "Lifecycle Test Capsule",
    tags: [],
    retrievalEffort: "default",
    outputMode: "snippets",
    answerGroundingPolicy: "require-citations",
    embeddingModelIdentity: {
      provider: "openai",
      modelId: "text-embedding-3-small",
      vectorDimensions: 1536,
      vectorMetric: "cosine",
    },
    lifecycleState: "ready",
    storageReference: `capsules/${String(id)}`,
    ...overrides,
  };
}

async function closeServer(): Promise<void> {
  await new Promise<void>((res) => {
    server.close(() => {
      res();
    });
  });
}

async function restartWithDeps(overrides: Partial<UiHandlerDeps>): Promise<void> {
  await closeServer();
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: deps(overrides),
  });
  server = started.server;
  port = started.port;
}

function openGroundedIndex(chatId: string, workspaceRoot = projDir): void {
  microIndexForGroundedScope(
    {
      schemaVersion: "1",
      scopeId: `scope-${chatId}`,
      workspaceRoot,
      kind: "files",
      relativePaths: ["src"],
      conversationId: chatId,
      connectedAtMs: 1,
    },
    () => 1,
  );
}

function rememberGroundedTurn(chatId: string, workspaceRoot = projDir): void {
  groundedTurnRegistry.remember(
    {
      assistantMessageId: `assistant-${chatId}`,
      chatId,
      workspaceRoot,
      packs: [{ files: [] } as unknown as ConnectedContextPack],
    },
    () => 1,
  );
}

beforeEach(async () => {
  browser = createPairedBrowserFixture();
  clearAllGroundedContextIndexes();
  clearAllGroundedTurns();
  staticRoot = mkdtempSync(join(tmpdir(), "keiko-ui-static-"));
  tmp = mkdtempSync(join(tmpdir(), "keiko-store-handlers-"));
  projDir = join(tmp, "proj");
  mkdirSync(projDir);
  mkdirSync(join(projDir, "src", "lib"), { recursive: true });
  mkdirSync(join(projDir, "src", "app"), { recursive: true });
  writeFileSync(join(projDir, "src", "app", "page.tsx"), "export default null;\n");
  writeFileSync(join(projDir, "src", "x"), "x\n");
  writeFileSync(join(projDir, "src", "next"), "next\n");
  writeFileSync(join(projDir, ".env"), "SECRET=1\n");
  store = createInMemoryUiStore();
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: deps(),
  });
  server = started.server;
  port = started.port;
});

afterEach(async () => {
  await closeServer();
  clearAllGroundedContextIndexes();
  clearAllGroundedTurns();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
  rmSync(staticRoot, { recursive: true, force: true });
});

function contextRouteBody(): { chatId: string; projectPath: string; modelId: string } {
  store.createProject(projDir);
  const chat = store.createChat(projDir, "Context maintenance", CHAT_MODEL);
  return { chatId: chat.id, projectPath: projDir, modelId: CHAT_MODEL };
}

function seedContextRouteHistory(chatId: string): void {
  for (let index = 0; index < 140; index += 1) {
    store.createMessage({
      chatId,
      role: index % 2 === 0 ? "user" : "assistant",
      content: `Note ${String(index)}. ${"We review the documentation together. ".repeat(25)}`,
      timestamp: 1_700_000_000_000 + index,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
  }
}

describe("context maintenance HTTP routes", () => {
  it("compacts through the HTTP boundary and reports the persisted checkpoint without changing source messages", async () => {
    const body = contextRouteBody();
    seedContextRouteHistory(body.chatId);
    const original = store.listMessages(body.chatId, 500);
    const evidenceStore = createInMemoryEvidenceStore();
    const modelPortFactory = vi.fn(() => {
      throw new Error("Maintenance must not invoke a provider");
    });
    await restartWithDeps({ evidenceStore, modelPortFactory });
    const query = new URLSearchParams(body).toString();
    const beforeResponse = await browser.fetch(url(`/api/chats/context?${query}`));
    expect(beforeResponse.status).toBe(200);
    const before = (await beforeResponse.json()) as ChatContextStatusWire;
    expect(before.canCompact).toBe(true);
    const response = await browser.fetch(url("/api/chats/context/compact"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    const after = (await response.json()) as ChatContextStatusWire;
    expect(after.estimatedInputTokens).toBeLessThan(before.estimatedInputTokens);
    expect(after.compaction?.tokensSaved).toBeGreaterThan(0);
    expect(after.canCompact).toBe(false);
    expect(after.contextWindowTokens).toBe(64_000);
    expect(store.listMessages(body.chatId, 500)).toEqual(original);
    expect(await (await browser.fetch(url(`/api/chats/context?${query}`))).json()).toEqual(after);
    expect(modelPortFactory).not.toHaveBeenCalled();
  });

  it.each([
    [{ chatId: "unknown-chat" }, 404],
    [{ projectPath: "different-project" }, 404],
    [{ modelId: "unconfigured-model" }, 400],
    [{ modelId: "" }, 400],
  ] as const)("validates context inspection inputs: %j", async (patch, status) => {
    const body = { ...contextRouteBody(), ...patch };
    const response = await browser.fetch(
      url(`/api/chats/context?${new URLSearchParams(body).toString()}`),
    );
    expect(response.status).toBe(status);
    const result = (await response.json()) as { error: { code: string } };
    expect(typeof result.error.code).toBe("string");
  });

  it.each([
    [{ projectPath: "different-project" }, 404],
    [{ modelId: "unconfigured-model" }, 400],
    [{ chatId: "" }, 400],
    [{ chatId: "unknown-chat" }, 404],
    [{ modelId: "" }, 400],
  ] as const)("validates context compaction inputs before writing: %j", async (patch, status) => {
    const body = { ...contextRouteBody(), ...patch };
    const evidenceStore = createInMemoryEvidenceStore();
    await restartWithDeps({ evidenceStore });
    const response = await browser.fetch(url("/api/chats/context/compact"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(status);
    expect(evidenceStore.list()).toEqual([]);
  });

  it("requires the mutation CSRF header for context compaction", async () => {
    const body = contextRouteBody();
    const response = await browser.fetch(url("/api/chats/context/compact"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(403);
  });

  it("rejects a hostile Origin before context maintenance reaches the store", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    await restartWithDeps({ evidenceStore });
    const response = await browser.fetch(url("/api/chats/context/compact"), {
      method: "POST",
      headers: { ...POST_HEADERS, Origin: "https://untrusted.example" },
      body: JSON.stringify(contextRouteBody()),
    });
    expect(response.status).toBe(403);
    expect(evidenceStore.list()).toEqual([]);
  });

  it.each(["aborted", "close"] as const)(
    "cancels queued maintenance on %s and removes connection listeners",
    async (event) => {
      const body = contextRouteBody();
      const serializer = createChatTurnSerializer();
      const started = deferred<undefined>();
      const release = deferred<undefined>();
      const predecessor = serializer.runExclusive(
        body.chatId,
        new AbortController().signal,
        async () => {
          started.resolve(undefined);
          await release.promise;
        },
      );
      await started.promise;
      const observed = deferred<AbortSignal>();
      const fixture = directRouteContext("/api/chats/context/compact", JSON.stringify(body));
      const evidenceStore = createInMemoryEvidenceStore();
      const outcome = handleCompactChatContext(
        fixture.ctx,
        deps({
          evidenceStore,
          chatTurnSerializer: observeSerializedSignal(serializer, observed),
        }),
      );
      const signal = await observed.promise;
      (event === "aborted" ? fixture.req : fixture.res).emit(event);
      release.resolve(undefined);
      await predecessor;
      expect(signal.aborted).toBe(true);
      expect((await outcome).status).toBe(499);
      expect(evidenceStore.list()).toEqual([]);
      expect(fixture.req.listenerCount("aborted")).toBe(0);
      expect(fixture.res.listenerCount("close")).toBe(0);
    },
  );
});

// ─── Route 13: GET /api/projects ────────────────────────────────────────────
describe("GET /api/projects", () => {
  it("returns an empty list initially", async () => {
    const res = await browser.fetch(url("/api/projects"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: unknown[] };
    expect(body.projects).toEqual([]);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("derives availability from filesystem (AC4)", async () => {
    store.createProject(projDir);
    const otherDir = join(tmp, "other");
    mkdirSync(otherDir);
    store.createProject(otherDir);
    rmSync(otherDir, { recursive: true });
    const res = await browser.fetch(url("/api/projects"));
    const body = (await res.json()) as {
      projects: { path: string; available: boolean; workspaceAvailable: boolean }[];
    };
    expect(body.projects).toHaveLength(2);
    const map = Object.fromEntries(body.projects.map((p) => [p.path, p.available]));
    expect(map[projDir]).toBe(true);
    expect(map[otherDir]).toBe(false);
    expect(body.projects.find((project) => project.path === projDir)?.workspaceAvailable).toBe(
      true,
    );
  });

  it("keeps a project with missing manifest membership explicitly unavailable", async () => {
    store.createProject(projDir);
    const storeWithoutManifestView: UiStore = {
      ...store,
      listWorkspaceManifestRecords: () => [],
    };
    await restartWithDeps({ store: storeWithoutManifestView });

    const res = await browser.fetch(url("/api/projects"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projects: { path: string; available: boolean; workspaceAvailable: boolean }[];
    };
    expect(body.projects).toEqual([
      expect.objectContaining({
        path: projDir,
        available: true,
        workspaceAvailable: false,
      }),
    ]);
  });

  it("returns the launch project before stale persisted projects", async () => {
    const staleDir = join(tmp, "aaa-stale-project");
    mkdirSync(staleDir);
    store.createProject(staleDir);
    store.createProject(projDir);
    await restartWithDeps({ preferredProjectPath: projDir });

    const res = await browser.fetch(url("/api/projects"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projects: { path: string; available: boolean }[];
    };
    expect(body.projects.map((project) => project.path)).toEqual([projDir, staleDir]);
    expect(body.projects[0]?.available).toBe(true);
  });

  it("hides internal managed-worktree projects while keeping the selected source project", async () => {
    const managedRoot = join(projDir, ".keiko", "ui", "task-workspaces");
    const managedProject = join(managedRoot, "repo-id", "workspace-id");
    mkdirSync(managedProject, { recursive: true });
    store.createProject(projDir, "Selected source");
    store.createProject(managedRoot, "Managed root");
    store.createProject(managedProject, "Managed project");
    await restartWithDeps({ managedTaskWorkspaceRoot: managedRoot });

    const res = await browser.fetch(url("/api/projects"));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { projects: { path: string }[] };
    expect(body.projects.map((project) => project.path)).toEqual([projDir]);
    expect(store.listProjects().map((project) => project.path)).toEqual(
      expect.arrayContaining([managedProject, managedRoot, projDir]),
    );
    expect(store.listProjects()).toHaveLength(3);
  });
});

// ─── Route 14: POST /api/projects ────────────────────────────────────────────
describe("a Keiko installation's program files are never a project (ADR-0121 D9)", () => {
  function previousInstallationPayload(): string {
    const payload = join(tmp, "Keiko159", "Keiko", "system", "Keiko", "app");
    mkdirSync(payload, { recursive: true });
    return payload;
  }

  async function register(path: string): Promise<Response> {
    return browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path }),
    });
  }

  it("lists the stored row of another installation's payload unreadable and keeps ordinary projects readable", async () => {
    const payload = previousInstallationPayload();
    store.createProject(payload);
    store.createProject(projDir);
    const res = await browser.fetch(url("/api/projects"));
    const body = (await res.json()) as {
      projects: { path: string; readable: boolean; readDenial?: string }[];
    };
    const readable = Object.fromEntries(body.projects.map((p) => [p.path, p.readable]));
    expect(readable).toEqual({ [payload]: false, [projDir]: true });
    expect(body.projects.find((p) => p.path === payload)?.readDenial).toBe("installation-payload");
    expect(body.projects.find((p) => p.path === projDir)).not.toHaveProperty("readDenial");
  });

  // #4667 review: a person's repository whose parent became inaccessible is refused because its name
  // cannot be resolved, not because Keiko owns it. The listing names that cause, so the Workbench and
  // Git keep the row listed and removable instead of hiding it like Keiko's own folders.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names an inaccessible parent as an unresolvable name, not as Keiko's own folder",
    async () => {
      const parent = join(tmp, "locked-parent");
      const repository = join(parent, "repository");
      mkdirSync(repository, { recursive: true });
      store.createProject(repository);
      chmodSync(parent, 0o000);
      try {
        const res = await browser.fetch(url("/api/projects"));
        const body = (await res.json()) as {
          projects: { path: string; readable: boolean; available: boolean; readDenial?: string }[];
        };
        expect(body.projects).toMatchObject([
          { path: repository, readable: false, available: false, readDenial: "unresolvable-name" },
        ]);
      } finally {
        chmodSync(parent, 0o700);
      }
    },
  );

  it("refuses to register another installation's payload and still registers an ordinary folder", async () => {
    const payload = previousInstallationPayload();
    expect((await register(payload)).status).toBe(403);
    expect((await register(`${payload}${sep}`)).status).toBe(403);
    expect(store.listProjects()).toEqual([]);
    expect((await register(projDir)).status).toBe(201);
  });

  it("refuses a link to a payload by the name the operating system gives it", async () => {
    const payload = previousInstallationPayload();
    const alias = join(tmp, "innocent-link");
    symlinkSync(payload, alias, "dir");
    expect((await register(alias)).status).toBe(403);
    store.createProject(payload);
    const res = await browser.fetch(url("/api/projects"));
    const body = (await res.json()) as { projects: { path: string; readable: boolean }[] };
    expect(body.projects.every((project) => !project.readable)).toBe(true);
  });

  it("judges a Windows-shaped payload path unreadable without touching the file system", async () => {
    const windowsPayload = "C:\\Users\\x\\Keiko\\system\\Keiko\\app\\";
    const row = {
      path: windowsPayload,
      name: "app",
      createdAt: 1,
      lastOpenedAt: 1,
      favorite: false,
    };
    await restartWithDeps({ store: { ...store, listProjects: () => [row] } });
    const res = await browser.fetch(url("/api/projects"));
    const body = (await res.json()) as { projects: { path: string; readable: boolean }[] };
    expect(body.projects).toMatchObject([{ path: windowsPayload, readable: false }]);
  });
});

describe("POST /api/projects", () => {
  it.each(["revoked", "invalidated", "restricted"] as const)(
    "preserves %s script trust when an existing project is explicitly reopened",
    async (state) => {
      writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "selected-root" }));
      store.createProject(projDir);
      const trustLines: ServerLogEvent[] = [];
      const workspaceScriptTrust = createWorkspaceScriptTrustService({
        store,
        activityLog: {
          write: (event: ServerLogEvent): void => {
            trustLines.push(event);
          },
        },
      });
      if (state !== "restricted") workspaceScriptTrust.grant(projDir);
      if (state === "revoked") workspaceScriptTrust.revoke(projDir);
      if (state === "invalidated") {
        writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "changed-root" }));
      }
      const before = workspaceScriptTrust.status(projDir);
      expect(before.trust).toBe("restricted");
      trustLines.length = 0;
      await restartWithDeps({ workspaceScriptTrust });
      const alias = join(tmp, "project-alias");
      symlinkSync(projDir, alias, "dir");
      for (const path of [projDir, alias]) {
        const res = await browser.fetch(url("/api/projects"), {
          method: "POST",
          headers: POST_HEADERS,
          body: JSON.stringify({ path, selectionIntent: "explicit-folder-selection" }),
        });
        expect(res.status).toBe(201);
        expect(workspaceScriptTrust.status(projDir)).toEqual(before);
        expect(trustLines.filter((event) => event.op === "workspace-script-trust.granted")).toEqual(
          [],
        );
      }
    },
  );

  it.each([undefined, "file-navigation"])(
    "does not grant trust for registration intent %s",
    async (selectionIntent) => {
      const grant = vi.fn();
      await restartWithDeps({
        workspaceScriptTrust: { grant } as unknown as UiHandlerDeps["workspaceScriptTrust"],
      });
      const res = await browser.fetch(url("/api/projects"), {
        method: "POST",
        headers: POST_HEADERS,
        body: JSON.stringify({
          path: projDir,
          ...(selectionIntent === undefined ? {} : { selectionIntent }),
        }),
      });
      expect(res.status).toBe(201);
      expect(grant).not.toHaveBeenCalled();
    },
  );
  it("keeps a committed project but surfaces a failed trailing trust grant", async () => {
    const diagnostic = vi.fn();
    const sensitiveFailure = `${projDir}/package.json contained secret-token`;
    await restartWithDeps({
      workspaceScriptTrust: {
        grant: () => {
          throw new Error(sensitiveFailure);
        },
      } as unknown as UiHandlerDeps["workspaceScriptTrust"],
      diagnostics: { record: diagnostic },
    });

    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir, selectionIntent: "explicit-folder-selection" }),
    });

    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      warning: {
        code: "PROJECT_TRUST_GRANT_FAILED",
      },
    });
    expect(body).toHaveProperty("warning.correlationId", expect.any(String));
    expect(body).toHaveProperty("project.path", projDir);
    const correlationId = (body as { warning: { correlationId: string } }).warning.correlationId;
    expect(store.listProjects()).toContainEqual(expect.objectContaining({ path: projDir }));
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId,
        operation: "project.create.trust.grant",
        message: "server-operation-failed",
      }),
    );
    expect(JSON.stringify(body)).not.toContain("secret-token");
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("secret-token");
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(projDir);
  });

  it("keeps the opaque trust-grant failure response stable when diagnostics are unavailable", async () => {
    const fallbackProject = join(projDir, "fallback-project");
    mkdirSync(fallbackProject);
    await restartWithDeps({
      workspaceScriptTrust: {
        grant: () => {
          throw new Error("foreign manifest body");
        },
      } as unknown as UiHandlerDeps["workspaceScriptTrust"],
      diagnostics: {
        record: () => {
          throw new Error("diagnostic sink unavailable");
        },
      },
    });

    const droppedBefore = activityLogLossCounters()["diagnostic-sink-failed"];
    const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    let res: Response;
    let body: unknown;
    let notices: string[];
    try {
      // The notice throttle is process-wide: start from a clean slate, and drop the reset's own
      // flush of anything an earlier test suppressed, so only this request's notice is inspected.
      resetServerLogFailureNotices();
      stderrWrite.mockClear();
      res = await browser.fetch(url("/api/projects"), {
        method: "POST",
        headers: POST_HEADERS,
        body: JSON.stringify({
          path: fallbackProject,
          selectionIntent: "explicit-folder-selection",
        }),
      });
      body = await res.json();
      notices = stderrWrite.mock.calls.map(([chunk]) => String(chunk));
    } finally {
      stderrWrite.mockRestore();
    }

    expect(res.status).toBe(201);
    expect(body).toMatchObject({
      project: { path: fallbackProject },
      warning: {
        code: "PROJECT_TRUST_GRANT_FAILED",
      },
    });
    expect(body).toHaveProperty("warning.correlationId", expect.any(String));
    expect(store.listProjects()).toContainEqual(expect.objectContaining({ path: fallbackProject }));
    // The unavailable sink does not make the lost diagnostic silent: it is counted and announced
    // once on stderr, body-free, under the correlation id the response carries.
    const correlationId = (body as { warning: { correlationId: string } }).warning.correlationId;
    expect(activityLogLossCounters()["diagnostic-sink-failed"]).toBe(droppedBefore + 1);
    expect(notices).toHaveLength(1);
    expect(JSON.parse(notices[0] ?? "{}")).toMatchObject({
      op: "server-log.write-failed",
      failedOp: "server.diagnostic.failure",
      correlationId,
      loss: "event-dropped",
    });
    for (const secret of [
      "diagnostic sink unavailable",
      "foreign manifest body",
      fallbackProject,
    ]) {
      expect(notices[0]).not.toContain(secret);
    }
  });

  it("does not report a restricted project when the trust grant committed before failing", async () => {
    writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "selected-root" }));
    const persistedTrust = createWorkspaceScriptTrustService({ store });
    const diagnostic = vi.fn();
    await restartWithDeps({
      workspaceScriptTrust: {
        ...persistedTrust,
        grant: (projectId) => {
          persistedTrust.grant(projectId);
          throw new Error("bounded trust-history prune failed");
        },
      },
      diagnostics: { record: diagnostic },
    });

    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir, selectionIntent: "explicit-folder-selection" }),
    });

    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ project: { path: projDir } });
    expect(body).not.toHaveProperty("warning");
    expect(persistedTrust.status(projDir).trust).toBe("trusted");
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "project.create.trust.grant" }),
    );
  });

  it("records the explicit folder selection as the exact root trust grant", async () => {
    writeFileSync(join(projDir, "package.json"), JSON.stringify({ name: "selected-root" }));
    const trustLines: ServerLogEvent[] = [];
    const workspaceScriptTrust = createWorkspaceScriptTrustService({
      store,
      activityLog: { write: (event: ServerLogEvent): void => void trustLines.push(event) },
    });
    await restartWithDeps({ workspaceScriptTrust });

    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir, selectionIntent: "explicit-folder-selection" }),
    });

    expect(res.status).toBe(201);
    expect(workspaceScriptTrust.status(projDir)).toMatchObject({
      projectId: projDir,
      trust: "trusted",
      reason: "human-grant",
    });
    // The most common grant path (adding a project through the UI) carries the request's own
    // minted correlation id, never the fallback: its grant line joins the request that caused it.
    const granted = trustLines.filter((line) => line.op === "workspace-script-trust.granted");
    expect(granted).toHaveLength(1);
    expect(granted[0]?.correlationId).not.toBe(UNKNOWN_CORRELATION_ID);
    expect(granted[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
  });

  it("creates a project, returns 201 with availability", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir, name: "Hello" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      project: {
        path: string;
        name: string;
        available: boolean;
        workspaceAvailable: boolean;
      };
    };
    expect(body.project.path).toBe(projDir);
    expect(body.project.name).toBe("Hello");
    expect(body.project.available).toBe(true);
    expect(body.project.workspaceAvailable).toBe(true);
  });

  it("UPSERTs lastOpenedAt on duplicate path (AC3)", async () => {
    const first = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir }),
    });
    const firstBody = (await first.json()) as {
      project: { lastOpenedAt: number };
    };
    // Small delay so Date.now bumps.
    await new Promise((r) => setTimeout(r, 5));
    const second = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir }),
    });
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as {
      project: { lastOpenedAt: number };
    };
    expect(secondBody.project.lastOpenedAt).toBeGreaterThanOrEqual(firstBody.project.lastOpenedAt);
    const list = await browser.fetch(url("/api/projects"));
    const listBody = (await list.json()) as { projects: unknown[] };
    expect(listBody.projects).toHaveLength(1);
  });

  it("returns 400 invalid_path for a null-byte path", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: "/tmp/x\u0000y" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_PATH");
  });

  it("returns 400 path_not_found for a missing directory", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: join(tmp, "ghost") }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("PATH_NOT_FOUND");
  });

  it("refuses to register one of Keiko's own data folders", async () => {
    const state = join(tmp, "runtime-state");
    mkdirSync(state, { recursive: true });
    vi.stubEnv("KEIKO_STATE_DIR", state);
    try {
      const res = await browser.fetch(url("/api/projects"), {
        method: "POST",
        headers: POST_HEADERS,
        body: JSON.stringify({ path: state }),
      });

      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("DENIED");
      expect(store.listProjects()).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a project when the configured UI DB is inside that project", async () => {
    await restartWithDeps({ uiDbPath: join(projDir, "state", "keiko-ui.db") });

    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir }),
    });

    // Refused as a folder the person replaces ("Keiko may not use this folder"), never a bad request.
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("DENIED");
    expect(body.error.message).toMatch(/overlaps Keiko's own data/i);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("allows a project when the configured UI DB is under its .keiko runtime root", async () => {
    await restartWithDeps({ uiDbPath: join(projDir, ".keiko", "ui", "keiko-ui.db") });

    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir }),
    });

    expect(res.status).toBe(201);
    expect(store.listProjects()).toHaveLength(1);
  });

  it("rejects a project inside the configured UI DB directory", async () => {
    const dataDir = join(tmp, "app-data");
    const nestedProject = join(dataDir, "repo");
    mkdirSync(nestedProject, { recursive: true });
    await restartWithDeps({ uiDbPath: join(dataDir, "keiko-ui.db") });

    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: nestedProject }),
    });

    // Refused as a folder the person replaces ("Keiko may not use this folder"), never a bad request.
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("DENIED");
    expect(body.error.message).toMatch(/overlaps Keiko's own data/i);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("returns 400 invalid_request for missing path field", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ name: "x" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
  });

  it("returns 400 invalid_request for malformed JSON", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: "{not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
  });

  it("returns 403 DENIED for a deny-listed path (e.g. ~/.ssh)", async () => {
    // ~/.ssh is a deny-listed path segment; a symlink pointing there must also be blocked.
    const sshDir = join(tmp, ".ssh");
    mkdirSync(sshDir);
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: sshDir }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("DENIED");
    expect(store.listProjects()).toHaveLength(0);
  });

  it("still creates a normal project after rejecting a denied one (guard is non-destructive)", async () => {
    const sshDir = join(tmp, ".ssh");
    mkdirSync(sshDir, { recursive: true });
    await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: sshDir }),
    });
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ path: projDir }),
    });
    expect(res.status).toBe(201);
    expect(store.listProjects()).toHaveLength(1);
  });
});

// ─── Route 15: PATCH /api/projects ────────────────────────────────────────────
describe("PATCH /api/projects", () => {
  it("renames a project, bumps lastOpenedAt", async () => {
    store.createProject(projDir, "old");
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ name: "new", favorite: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      project: { name: string; favorite: boolean; available: boolean };
    };
    expect(body.project.name).toBe("new");
    expect(body.project.favorite).toBe(true);
    expect(body.project.available).toBe(true);
  });

  it("revalidates an existing project's current workspace membership with an empty patch", async () => {
    store.createProject(projDir, "existing");
    const oldRoot = join(tmp, "replaced-project-root");
    renameSync(projDir, oldRoot);
    mkdirSync(projDir);
    const before = await browser.fetch(url("/api/projects"));
    const beforeBody = (await before.json()) as {
      projects: { path: string; workspaceAvailable: boolean }[];
    };
    expect(beforeBody.projects).toContainEqual(
      expect.objectContaining({ path: projDir, workspaceAvailable: false }),
    );
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: "{}",
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        project: { path: string; available: boolean; workspaceAvailable: boolean };
      };
      expect(body.project).toMatchObject({
        path: projDir,
        available: true,
        workspaceAvailable: true,
      });
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "setup",
          op: "project.workspace.reconnect",
          status: 200,
          extra: { outcome: "available", completeness: "complete", loss: "none" },
        }),
      );
      expect(JSON.stringify(sink.events)).not.toContain(projDir);
    } finally {
      resetServerLogger();
    }
  });

  it.each([false, true])(
    "reconnects a stored alias through HTTP with registered body-free evidence (retargeted=%s)",
    async (retargeted) => {
      const alias = join(tmp, "reconnect-alias");
      symlinkSync(projDir, alias, process.platform === "win32" ? "junction" : "dir");
      store.createProject(alias, "Aliased project");
      const target = join(tmp, "reconnect-target");
      if (retargeted) {
        mkdirSync(target);
        rmSync(alias);
        symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
      }
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(alias)}`), {
          method: "PATCH",
          headers: PATCH_HEADERS,
          body: "{}",
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          project: { path: alias, name: "Aliased project", workspaceAvailable: true },
        });
        const event = sink.events.find((entry) => entry.op === "project.workspace.reconnect");
        if (event === undefined) throw new Error("expected an alias reconnect event");
        const line = formatActivityLogProofLine(event);
        expect(expectActivityLogProof("project.workspace.reconnect.outcome", line)).toMatchObject({
          status: 200,
          outcome: "available",
          completeness: "complete",
          loss: "none",
        });
        expect(line).not.toContain(alias);
        expect(line).not.toContain(target);
        expect(line).not.toContain("Aliased project");
      } finally {
        resetServerLogger();
      }
    },
  );

  // Registry-linked executable proof (#3532): the same reconnect event above, read back through the
  // real formatter/registry path so `project.workspace.reconnect.outcome` resolves against a
  // production-computed event (this task's rule 1: no hand-built event or registration object).
  it("persists project.workspace.reconnect as a registered Activity Log proof line", async () => {
    store.createProject(projDir, "existing");
    const oldRoot = join(tmp, "replaced-project-root-proof");
    renameSync(projDir, oldRoot);
    mkdirSync(projDir);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: "{}",
      });
      expect(res.status).toBe(200);

      const event = sink.events.find((entry) => entry.op === "project.workspace.reconnect");
      if (event === undefined) throw new Error("expected a reconnect event");
      const line = formatActivityLogProofLine(event);
      const persisted = expectActivityLogProof("project.workspace.reconnect.outcome", line);
      expect(persisted).toMatchObject({
        category: "setup",
        status: 200,
        outcome: "available",
        completeness: "complete",
        loss: "none",
      });
    } finally {
      resetServerLogger();
    }
  });

  it("does not register an unknown directory when reconnecting with an empty patch", async () => {
    const diagnostic = vi.fn();
    await restartWithDeps({ diagnostics: { record: diagnostic } });
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: "{}",
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
    expect(store.listProjects()).toHaveLength(0);
    expect(store.listWorkspaceManifestRecords()).toHaveLength(0);
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "project.workspace.reconnect",
        source: "store-handlers",
      }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(projDir);
  });

  it("returns 404 for unknown project", async () => {
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ favorite: true }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 invalid_request for missing path query", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ favorite: true }),
    });
    expect(res.status).toBe(400);
  });
});

// ─── Route 16: DELETE /api/projects ─────────────────────────────────────────────
describe("DELETE /api/projects", () => {
  it("deletes a project, cascades to chats and messages, returns 204", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    store.createMessage({
      chatId: chat.id,
      role: "user",
      content: "hi",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
    });
    expect(res.status).toBe(204);
    expect(store.listProjects()).toHaveLength(0);
    expect(store.listChats(projDir)).toHaveLength(0);
    expect(store.listMessages(chat.id)).toHaveLength(0);
  });

  it("clears grounded context indexes when a project is deleted", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    openGroundedIndex(chat.id);
    expect(groundedContextIndexRegistry.size()).toBe(1);
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
    });
    expect(res.status).toBe(204);
    expect(groundedContextIndexRegistry.size()).toBe(0);
  });

  it("clears external-root grounded state for chats cascaded by project deletion", async () => {
    const externalRoot = join(tmp, "external-connected-root");
    mkdirSync(externalRoot);
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    openGroundedIndex(chat.id, externalRoot);
    rememberGroundedTurn(chat.id, externalRoot);
    expect(groundedContextIndexRegistry.size()).toBe(1);
    expect(groundedTurnRegistry.lookup(`assistant-${chat.id}`, () => 2)).not.toBeUndefined();

    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
    });

    expect(res.status).toBe(204);
    expect(groundedContextIndexRegistry.size()).toBe(0);
    expect(groundedTurnRegistry.lookup(`assistant-${chat.id}`, () => 3)).toBeUndefined();
  });

  it("refuses to remove a project that still holds Coding tasks and keeps them", async () => {
    store.createProject(projDir);
    const task = store.codingHistory?.create({
      projectPath: projDir,
      title: "Keep my task",
      modelId: "coding",
      workspaceId: "ws_keep",
      taskId: "task_keep",
      branch: "keiko/task/keep",
      operatorDigest: "a".repeat(64),
    });
    if (task === undefined) throw new Error("Coding History store missing");
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "PROJECT_HAS_CODING_TASKS",
    );
    expect(store.codingHistory?.get(task.id)?.title).toBe("Keep my task");
    expect(store.listProjects()).toHaveLength(1);
  });

  it("removes a project with its Coding tasks only when the person confirmed it", async () => {
    store.createProject(projDir);
    const task = store.codingHistory?.create({
      projectPath: projDir,
      title: "Remove with the repository",
      modelId: "coding",
      workspaceId: "ws_gone",
      taskId: "task_gone",
      branch: "keiko/task/gone",
      operatorDigest: "a".repeat(64),
    });
    if (task === undefined) throw new Error("Coding History store missing");
    const session = pairedSession();
    const result = await handleDeleteProject(
      removeWithHistory(session).ctx,
      deps({ codingAppSessionChannel: session.channel }),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(store.listProjects()).toHaveLength(0);
    expect(store.codingHistory?.get(task.id)).toBeUndefined();
  });

  it("refuses destroying Coding History without the paired app session and deletes nothing", async () => {
    store.createProject(projDir);
    const taskId = codingTask("Readable only through the pairing");
    const session = pairedSession();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const unpaired = removeWithHistory();
      const result = await handleDeleteProject(
        { ...unpaired.ctx, correlationId: "removal-unpaired-1" },
        deps({ codingAppSessionChannel: session.channel }),
      );
      // The refusal an unpaired Coding History read gets: nothing about the tasks is revealed.
      expect(result).toMatchObject({
        status: 404,
        body: { error: { code: "CODING_HISTORY_UNAVAILABLE" } },
      });
      expect(store.codingHistory?.get(taskId)?.title).toBe("Readable only through the pairing");
      expect(store.listProjects()).toHaveLength(1);
      const event = sink.events.find((entry) => entry.op === "project.removal");
      expect(event).toMatchObject({ correlationId: "removal-unpaired-1" });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        status: 404,
        outcome: "refused-not-paired",
        codingHistoryRemoved: false,
      });
    } finally {
      resetServerLogger();
    }
  });

  // #4667: a folder of a workspace with several folders answered a bare 400 the UI could only show
  // as "try again"; it is a closed refusal the person can act on, and nothing is read or ended.
  it.each([
    ["before the request", false],
    ["between the store's check and the write lock", true],
  ])("refuses removing one folder of a workspace that gained another %s", async (_, raced) => {
    const otherDir = join(tmp, "other-root");
    mkdirSync(otherDir);
    store.createProject(projDir);
    store.createProject(otherDir);
    const manifests = new WorkspaceManifestService(store);
    const ownRoot = realpathSync(projDir);
    const own = manifests.list().find((manifest) => manifest.roots[0]?.canonicalRoot === ownRoot);
    const root = own?.roots[0];
    if (own === undefined || root === undefined) throw new Error("missing workspace fixture");
    const joinOther = (): void => {
      manifests.addRoot(
        {
          kind: "workspace-root-dispatch",
          schemaVersion: own.schemaVersion,
          workspaceId: own.workspaceId,
          manifestRef: own.manifestRef,
          manifestRevision: own.revision,
          manifestDigest: own.manifestDigest,
          rootRef: root.rootRef,
          rootIdentityDigest: root.identityDigest,
          operationClass: "mutating",
        },
        otherDir,
      );
    };
    if (!raced) joinOther();
    const chat = store.createChat(projDir, "kept", "m");
    if (raced) {
      // After the route's check and the store's own, and before the store takes the write lock.
      const deleteProject = store.deleteProject;
      vi.spyOn(store, "deleteProject").mockImplementation((path, beforeDelete, cleanup) => {
        deleteProject(
          path,
          () => {
            joinOther();
            return beforeDelete?.();
          },
          cleanup,
        );
      });
    }
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
        method: "DELETE",
        headers: DELETE_HEADERS,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: { code: "PROJECT_IN_MULTI_ROOT_WORKSPACE" },
      });
      const kept = store.listProjects().map((project) => project.path);
      expect(kept).toEqual(expect.arrayContaining([projDir, otherDir]));
      const workspace = manifests.list().find((each) => each.workspaceId === own.workspaceId);
      expect(workspace?.roots).toHaveLength(2);
      expect(store.listChats(projDir).map((each) => each.id)).toEqual([chat.id]);
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        status: 409,
        outcome: "refused-multi-root",
        chatCount: 0,
      });
    } finally {
      resetServerLogger();
    }
  });

  it("refuses the same removal when no app-session channel is composed", async () => {
    store.createProject(projDir);
    const taskId = codingTask("No channel, no authority");
    const result = await handleDeleteProject(removeWithHistory(pairedSession()).ctx, deps());
    expect(result).toMatchObject({ status: 404 });
    expect(store.codingHistory?.get(taskId)).toBeDefined();
    expect(store.listProjects()).toHaveLength(1);
  });

  function codingTask(title: string): string {
    const task = store.codingHistory?.create({
      projectPath: projDir,
      title,
      modelId: "coding",
      workspaceId: `ws_${String(title.length)}`,
      taskId: `task_${String(title.length)}`,
      branch: `keiko/task/${String(title.length)}`,
      operatorDigest: "a".repeat(64),
    });
    if (task === undefined) throw new Error("Coding History store missing");
    return task.id;
  }

  function removalLine(sink: ReturnType<typeof createBufferedServerLogSink>): string {
    const event = sink.events.find((entry) => entry.op === "project.removal");
    if (event === undefined) throw new Error("expected a project.removal line");
    return formatActivityLogProofLine(event);
  }

  interface PairedSession {
    readonly channel: NonNullable<UiHandlerDeps["codingAppSessionChannel"]>;
    readonly cookie: string;
  }

  function pairedSession(): PairedSession {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new Error("Pairing failed");
    return { channel, cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}` };
  }

  const removeWithHistory = (session?: PairedSession): ReturnType<typeof directRouteContext> => {
    const fixture = directRouteContext(
      `/api/projects?path=${encodeURIComponent(projDir)}&removeCodingHistory=true`,
    );
    fixture.req.headers = session === undefined ? {} : { cookie: session.cookie };
    return fixture;
  };

  it("refuses removing a repository with Coding tasks while a run holds the runtime slot", async () => {
    store.createProject(projDir);
    const taskId = codingTask("Keep while the run is unsettled");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const admit = vi.fn((_owns: (root: string) => boolean) =>
        Promise.resolve({ admitted: false as const }),
      );
      const orchestrator = {
        removeRepository: admit,
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"];
      const session = pairedSession();
      const fixture = removeWithHistory(session);
      const result = await handleDeleteProject(
        fixture.ctx,
        deps({ codingRuntimeOrchestrator: orchestrator, codingAppSessionChannel: session.channel }),
      );
      // The admission is judged for the removed repository only.
      expect(admit).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        fixture.ctx.correlationId,
      );
      const owns = admit.mock.calls[0]?.[0];
      expect(owns?.(projDir)).toBe(true);
      expect(owns?.(join(tmp, "another-repository"))).toBe(false);
      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
      });
      expect(store.codingHistory?.get(taskId)?.title).toBe("Keep while the run is unsettled");
      expect(store.listProjects()).toHaveLength(1);
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        status: 409,
        outcome: "refused-run-active",
        chatCount: 0,
        codingHistoryRemoved: false,
      });
    } finally {
      resetServerLogger();
    }
  });

  it("asks the runtime before removing a repository without Coding tasks, and keeps it when refused", async () => {
    // A crash between a run's snapshot and its task row leaves a recovery whose repository is not
    // known; it counts as this repository's, so even a repository without tasks waits for it.
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Kept while the run is unsettled", "m");
    const admit = vi.fn(() => Promise.resolve({ admitted: false as const, withdrawn: false }));
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps({
        codingRuntimeOrchestrator: {
          removeRepository: admit,
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      }),
    );
    expect(admit).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
    });
    expect(store.listProjects()).toHaveLength(1);
    expect(store.listChats(projDir).map((item) => item.id)).toEqual([chat.id]);
  });

  // The removal coordinator admits the write through the actors of the related Workbenches.
  function workbenchLane(
    name: string,
    events: string[],
    holds: string | undefined,
    runtimeKept = false,
  ): Pick<CodingRunWindowView, "withRepositoryRemoval"> {
    let held = false;
    return {
      withRepositoryRemoval: async <T>(
        owns: (projectPath: string) => boolean,
        next: () => RepositoryRemovalOutcome<T> | Promise<RepositoryRemovalOutcome<T>>,
      ): Promise<RepositoryRemovalOutcome<T>> => {
        if (held) throw new Error(`${name} lane entered twice`);
        held = true;
        events.push(`${name}:enter`);
        try {
          if (holds !== undefined && owns(holds)) {
            events.push(`${name}:refused`);
            return { admitted: false, withdrawn: false };
          }
          const outcome = await next();
          events.push(`${name}:leave`);
          return outcome.admitted && runtimeKept ? { ...outcome, runtimeKept } : outcome;
        } finally {
          held = false;
        }
      },
    };
  }

  function twoWorkbenchDeps(
    first: Pick<CodingRunWindowView, "withRepositoryRemoval">,
    second: Pick<CodingRunWindowView, "withRepositoryRemoval">,
    session?: PairedSession,
  ): UiHandlerDeps {
    return deps({
      removeCodingRepository: (owns, commit, correlationId) =>
        removeRepositoryThroughRunWindows([first, second], owns, commit, correlationId),
      ...(session === undefined ? {} : { codingAppSessionChannel: session.channel }),
    });
  }

  it("keeps a repository whose run another Workbench holds, judged while every lane is held", async () => {
    store.createProject(projDir);
    const taskId = codingTask("Held by the second Workbench");
    const events: string[] = [];
    const session = pairedSession();
    const result = await handleDeleteProject(
      removeWithHistory(session).ctx,
      twoWorkbenchDeps(
        workbenchLane("slot0", events, undefined),
        workbenchLane("slot1", events, projDir),
        session,
      ),
    );
    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
    });
    // The first Workbench's lane stays held while the second judges, and nothing was written.
    expect(events).toEqual(["slot0:enter", "slot1:enter", "slot1:refused", "slot0:leave"]);
    expect(store.listProjects()).toHaveLength(1);
    expect(store.codingHistory?.get(taskId)?.title).toBe("Held by the second Workbench");
  });

  it("removes a repository while another Workbench runs an unrelated repository", async () => {
    store.createProject(projDir);
    const events: string[] = [];
    const session = pairedSession();
    const result = await handleDeleteProject(
      removeWithHistory(session).ctx,
      twoWorkbenchDeps(
        workbenchLane("slot0", events, undefined),
        workbenchLane("slot1", events, join(tmp, "another-repository")),
        session,
      ),
    );
    expect(result).toEqual({ status: 204, body: null });
    expect(events).toEqual(["slot0:enter", "slot1:enter", "slot1:leave", "slot0:leave"]);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("reports a run another Workbench kept, and holds a lane two Workbenches share only once", async () => {
    store.createProject(projDir);
    const events: string[] = [];
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const kept = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        twoWorkbenchDeps(
          workbenchLane("slot0", events, undefined),
          workbenchLane("slot1", events, undefined, true),
        ),
      );
      expect(kept).toEqual({ status: 204, body: null });
      expect(store.listProjects()).toHaveLength(0);
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        runtimeKept: true,
        completeness: "partial",
      });
    } finally {
      resetServerLogger();
    }

    store.createProject(projDir);
    const shared = workbenchLane("shared", events, undefined);
    events.length = 0;
    const removed = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      twoWorkbenchDeps(shared, shared),
    );
    expect(removed).toEqual({ status: 204, body: null });
    expect(events).toEqual(["shared:enter", "shared:leave"]);
  });

  it("records a removal as partial when the repository's run kept the runtime slot", async () => {
    store.createProject(projDir);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const lane = vi.fn((_owns: unknown, write: () => unknown) =>
        Promise.resolve({ admitted: true as const, committed: write(), runtimeKept: true }),
      );
      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({
          codingRuntimeOrchestrator: {
            removeRepository: lane,
            pruneRetainedSessions: (): number => 0,
          } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
        }),
      );
      // The registration is gone either way; the line says what stayed.
      expect(result).toEqual({ status: 204, body: null });
      expect(store.listProjects()).toHaveLength(0);
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        status: 204,
        outcome: "removed",
        runtimeKept: true,
        completeness: "partial",
      });
    } finally {
      resetServerLogger();
    }
  });

  it("purges every removed chat's sealed attachments once, after the rows, and records the removal", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "With an image", "m");
    const taskChatId = codingTask("Removed with its repository");
    const purged: string[] = [];
    const staged: string[] = [];
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("not used");
      },
      stageDeleteForChats: (projectPath: string, chatIds: readonly string[]): (() => void) => {
        // Enumerated once, while the repository is still registered.
        expect(store.listProjects()).toHaveLength(1);
        staged.push(`${projectPath}|${chatIds.join(",")}`);
        return (): void => {
          // Deleted only once the rows are gone.
          expect(store.listProjects()).toHaveLength(0);
          purged.push(`${projectPath}|${chatIds.join(",")}`);
        };
      },
    };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const session = pairedSession();
      const result = await handleDeleteProject(
        removeWithHistory(session).ctx,
        deps({
          conversationAttachmentStore: attachmentStore,
          codingAppSessionChannel: session.channel,
        }),
      );
      expect(result).toMatchObject({ status: 204 });
      // The Coding task's chat goes with the repository too, images included (#4667).
      expect(staged).toEqual([`${projDir}|${chat.id},${taskChatId}`]);
      expect(purged).toEqual(staged);
      expect(store.listProjects()).toHaveLength(0);
      const line = removalLine(sink);
      expect(expectActivityLogProof("project.removal.outcome", line)).toMatchObject({
        status: 204,
        outcome: "removed",
        // The ordinary chat and the Coding task's chat (#4667).
        chatCount: 2,
        codingHistoryRemoved: true,
        completeness: "complete",
        loss: "none",
      });
      expect(line).not.toContain(projDir);
      expect(line).not.toContain("With an image");
    } finally {
      resetServerLogger();
    }
  });

  it("removes the repository past image records it cannot read and counts them in the line", async () => {
    store.createProject(projDir);
    store.createChat(projDir, "With unreadable images", "m");
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("not used");
      },
      stageDeleteForChats: (
        _projectPath: string,
        _chatIds: readonly string[],
        onUnreadable?: (count: number) => void,
      ): (() => void) => {
        // The vault held two records it could not read: they stay, and the removal goes on.
        onUnreadable?.(2);
        return (): void => undefined;
      },
    };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const session = pairedSession();
      const result = await handleDeleteProject(
        removeWithHistory(session).ctx,
        deps({
          conversationAttachmentStore: attachmentStore,
          codingAppSessionChannel: session.channel,
        }),
      );
      expect(result).toMatchObject({ status: 204 });
      expect(store.listProjects()).toHaveLength(0);
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "removed",
        attachmentsUnreadable: 2,
        completeness: "complete",
      });
    } finally {
      resetServerLogger();
    }
  });

  it("keeps the repository when the vault cannot be enumerated", async () => {
    store.createProject(projDir);
    store.createChat(projDir, "t", "m");
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("not used");
      },
      stageDeleteForChats: (): never => {
        throw new Error("sealed store unavailable");
      },
    };
    await expect(
      handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({ conversationAttachmentStore: attachmentStore }),
      ),
    ).rejects.toThrow("sealed store unavailable");
    expect(store.listProjects()).toHaveLength(1);
  });

  it("still removes the repository when the images cannot be deleted after the commit", async () => {
    store.createProject(projDir);
    store.createChat(projDir, "t", "m");
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("not used");
      },
      stageDeleteForChats: (): (() => void) => () => {
        throw new Error("sealed store unavailable");
      },
    };
    const records: unknown[] = [];
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps({
        conversationAttachmentStore: attachmentStore,
        diagnostics: { record: (record: unknown): number => records.push(record) },
      }),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(store.listProjects()).toHaveLength(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ operation: "DELETE /api/projects" });
  });

  it.each([
    ["the removed repository", true],
    ["another repository", false],
  ])("detaches the active managed binding only when it belongs to %s", async (_label, removed) => {
    store.createProject(projDir);
    const clearActive = vi.fn();
    const activeRepositoryRoot = vi.fn(() => (removed ? projDir : join(tmp, "elsewhere")));
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps({
        workspaceLifecycle: {
          activeRepositoryRoot,
          clearActive,
          listAll: vi.fn(() => []),
        } as unknown as UiHandlerDeps["workspaceLifecycle"],
      }),
    );
    expect(result).toMatchObject({ status: 204 });
    // The stored pointer is read while the repository is still registered, never after the removal.
    expect(activeRepositoryRoot).toHaveBeenCalledTimes(1);
    expect(clearActive).toHaveBeenCalledTimes(removed ? 1 : 0);
  });

  function selectRepositoryWorkspace(
    db: DatabaseSync,
    selector: number,
    repositoryRoot: string,
  ): ReturnType<typeof buildActiveWorkspacePointerStoreOverDatabase> {
    const workspaceId = `ws-removal-${String(selector)}`;
    const atIso = "2026-12-12T10:00:00.000Z";
    buildWorkspaceInstanceStoreOverDatabase(db).upsert({
      schemaVersion: "1",
      workspaceId,
      taskId: `task-${workspaceId}`,
      repositoryId: deriveRepositoryId(repositoryRoot),
      repositoryRoot,
      baseBranch: "main",
      taskBranch: "feature/test",
      managedWorktreePath: join(repositoryRoot, workspaceId),
      gitdirIdentity: "test-identity",
      lifecycleState: "active",
      health: "healthy",
      lock: null,
      createdAt: atIso,
      updatedAt: atIso,
      driftMarkers: [],
      recoveryHints: [],
      auditCorrelationId: workspaceId,
    });
    const selection = buildActiveWorkspacePointerStoreOverDatabase(db, selector);
    selection.set({ workspaceId, setBy: "operator", atIso });
    return selection;
  }

  it("detaches every durable selection for the removed repository and preserves other selections", async () => {
    const path = join(tmp, "repository-removal.sqlite");
    const durableStore = createNodeUiStore(path);
    try {
      durableStore.createProject(projDir);
      using db = new DatabaseSync(path);
      const unrelated = selectRepositoryWorkspace(db, 0, join(tmp, "elsewhere"));
      const removed = selectRepositoryWorkspace(db, 1, projDir);
      const laterUnrelated = selectRepositoryWorkspace(db, 2, join(tmp, "other-repository"));
      const alsoRemoved = selectRepositoryWorkspace(db, 3, projDir);
      const pathQuery = `/api/projects?path=${encodeURIComponent(projDir)}`;
      const request = (): RouteContext => directRouteContext(pathQuery).ctx;

      const refused = await handleDeleteProject(
        request(),
        deps({ store: durableStore, codingRepositoryInUse: () => true }),
      );
      expect(refused).toMatchObject({
        status: 409,
        body: { error: { code: "ACTIVE_RUN_CONFLICT" } },
      });
      expect(removed.get()?.workspaceId).toBe("ws-removal-1");
      expect(alsoRemoved.get()?.workspaceId).toBe("ws-removal-3");

      const result = await handleDeleteProject(request(), deps({ store: durableStore }));
      expect(result).toMatchObject({ status: 204 });
      expect(removed.get()).toBeUndefined();
      expect(alsoRemoved.get()).toBeUndefined();
      expect(unrelated.get()?.workspaceId).toBe("ws-removal-0");
      expect(laterUnrelated.get()?.workspaceId).toBe("ws-removal-2");
    } finally {
      durableStore.close();
    }
  });

  // The runtime's serial lane as the orchestrator runs it: the write first, whatever it throws
  // propagates, and nothing else happens in between.
  type RuntimeLane = (
    owns: (root: string) => boolean,
    write: () => unknown,
  ) => Promise<{ readonly admitted: boolean }>;

  function runtimeLane(
    beforeWrite: () => void = (): void => undefined,
  ): ReturnType<typeof vi.fn<RuntimeLane>> {
    return vi.fn<RuntimeLane>((_owns, write) =>
      Promise.resolve().then(() => {
        beforeWrite();
        // The orchestrator's contract: a write that returns nothing withdrew and committed nothing.
        const committed = write();
        return committed === undefined
          ? { admitted: false, withdrawn: true }
          : { admitted: true, committed, runtimeKept: false };
      }),
    );
  }

  it("removes a repository with Coding tasks through the runtime's serial lane", async () => {
    store.createProject(projDir);
    codingTask("Removed through the runtime's lane");
    const removeRepository = runtimeLane();
    const session = pairedSession();
    const fixture = removeWithHistory(session);
    const result = await handleDeleteProject(
      fixture.ctx,
      deps({
        codingRuntimeOrchestrator: {
          removeRepository,
          pruneRetainedSessions: vi.fn(() => 0),
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
        codingAppSessionChannel: session.channel,
      }),
    );
    expect(removeRepository).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Function),
      fixture.ctx.correlationId,
    );
    // The lane judges runs by this repository's roots only.
    const owns = removeRepository.mock.calls[0]?.[0] as (root: string) => boolean;
    expect(owns(projDir)).toBe(true);
    expect(owns(join(tmp, "another-repository"))).toBe(false);
    expect(result).toMatchObject({ status: 204 });
    expect(store.listProjects()).toHaveLength(0);
  });

  it("uses the process-wide runtime lane when removing a repository from an unscoped route", async () => {
    store.createProject(projDir);
    const bootstrapRemoval = runtimeLane();
    const ran = vi.fn<() => void>();
    const removeCodingRepository: NonNullable<UiHandlerDeps["removeCodingRepository"]> = async (
      _owns,
      write,
    ) => {
      ran();
      const committed = await write();
      return finishRepositoryRemoval(() => committed);
    };
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps({
        removeCodingRepository,
        codingRuntimeOrchestrator: {
          removeRepository: bootstrapRemoval,
          pruneRetainedSessions: vi.fn(() => 0),
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      }),
    );

    expect(result).toMatchObject({ status: 204 });
    expect(ran).toHaveBeenCalledOnce();
    expect(bootstrapRemoval).not.toHaveBeenCalled();
    expect(store.listProjects()).toHaveLength(0);
  });

  // A first run of the repository still being prepared records its task on the lane after the
  // request was read: the removal must not take that task without consent, nor let the run bring
  // the removed repository back by recording its task afterwards (#4667).
  it("withdraws a plain removal when a first run records its task on the lane meanwhile", async () => {
    store.createProject(projDir);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({
          codingRuntimeOrchestrator: {
            removeRepository: runtimeLane(() => {
              codingTask("A first run recorded meanwhile");
            }),
            pruneRetainedSessions: vi.fn(() => 0),
          } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
        }),
      );
      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "PROJECT_HAS_CODING_TASKS" } },
      });
      expect(store.listProjects()).toHaveLength(1);
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "refused-coding-tasks",
        // The id the task-workspace lines name: theirs is derived from the real repository root.
        repositoryId: deriveRepositoryId(realpathSync(projDir)),
      });
    } finally {
      resetServerLogger();
    }
  });

  it("detaches the active binding on the runtime's lane, before a queued run can read it", async () => {
    store.createProject(projDir);
    const clearActive = vi.fn();
    const lane = runtimeLane();
    const removeRepository = vi.fn<RuntimeLane>(async (...args) => {
      const outcome = await lane(...args);
      // Still on the lane: the next run would start only after this returns.
      expect(clearActive).toHaveBeenCalledOnce();
      return outcome;
    });
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps({
        workspaceLifecycle: {
          activeRepositoryRoot: vi.fn(() => projDir),
          clearActive,
          listAll: vi.fn(() => []),
        } as unknown as UiHandlerDeps["workspaceLifecycle"],
        codingRuntimeOrchestrator: {
          removeRepository,
          pruneRetainedSessions: vi.fn(() => 0),
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      }),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(removeRepository).toHaveBeenCalledOnce();
  });

  it("purges the images of a chat created while the removal waited for the runtime's lane", async () => {
    store.createProject(projDir);
    const early = store.createChat(projDir, "Before the removal", "m");
    const taskChatId = codingTask("Removed with every chat");
    const staged: string[][] = [];
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("not used");
      },
      stageDeleteForChats: (_path: string, chatIds: readonly string[]): (() => void) => {
        staged.push([...chatIds]);
        return (): void => undefined;
      },
    };
    let late: Chat | undefined;
    const session = pairedSession();
    const result = await handleDeleteProject(
      removeWithHistory(session).ctx,
      deps({
        conversationAttachmentStore: attachmentStore,
        codingAppSessionChannel: session.channel,
        codingRuntimeOrchestrator: {
          // Another request creates a chat while this removal waits on the lane.
          removeRepository: runtimeLane(() => {
            late = store.createChat(projDir, "While waiting", "m");
          }),
          pruneRetainedSessions: vi.fn(() => 0),
        } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      }),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(staged.map((ids) => [...ids].sort())).toEqual([
      [early.id, late?.id ?? "none", taskChatId].sort(),
    ]);
  });

  it("keeps the repository when its images cannot be staged, inside the runtime's lane", async () => {
    store.createProject(projDir);
    store.createChat(projDir, "t", "m");
    codingTask("Kept: the vault cannot be enumerated");
    const admit = runtimeLane();
    const session = pairedSession();
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("not used");
      },
      stageDeleteForChats: (): never => {
        throw new Error("sealed store unavailable");
      },
    };
    await expect(
      handleDeleteProject(
        removeWithHistory(session).ctx,
        deps({
          conversationAttachmentStore: attachmentStore,
          codingAppSessionChannel: session.channel,
          codingRuntimeOrchestrator: {
            removeRepository: admit,
          } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
        }),
      ),
    ).rejects.toThrow("sealed store unavailable");
    expect(admit).toHaveBeenCalledOnce();
    expect(store.listProjects()).toHaveLength(1);
  });

  it("interrupts the answers still being generated for the removed chats, once the removal is certain", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Streaming", "m");
    const serializer = createChatTurnSerializer();
    const interrupt = vi.spyOn(serializer, "interruptGenerations");
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps({ chatTurnSerializer: serializer }),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(interrupt).toHaveBeenCalledWith(chat.id);
  });

  it("leaves the answers still being generated running when the removal's write fails", async () => {
    store.createProject(projDir);
    store.createChat(projDir, "Streaming", "m");
    const serializer = createChatTurnSerializer();
    const interrupt = vi.spyOn(serializer, "interruptGenerations");
    // The store's contract: what runs before the write runs, the write then cannot take its lock.
    vi.spyOn(store, "deleteProject").mockImplementation((_path, beforeDelete) => {
      beforeDelete?.();
      throw new Error("database is locked");
    });
    await expect(
      handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({ chatTurnSerializer: serializer }),
      ),
    ).rejects.toThrow("database is locked");
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("matches the registration by directory identity, not by spelling: a symlinked path", async () => {
    const link = join(tmp, "link-to-proj");
    symlinkSync(projDir, link);
    store.createProject(link);
    const clearActive = vi.fn();
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps({
        workspaceLifecycle: {
          // The stored pointer names the repository's REAL path, as the workspace recorded it.
          activeRepositoryRoot: vi.fn(() => projDir),
          clearActive,
          listAll: vi.fn(() => []),
        } as unknown as UiHandlerDeps["workspaceLifecycle"],
      }),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(store.listProjects()).toHaveLength(0);
    expect(clearActive).toHaveBeenCalledOnce();
  });

  it("detaches the active binding of a repository registered through a symlinked path", async () => {
    const link = join(tmp, "link-to-proj");
    symlinkSync(projDir, link);
    store.createProject(link);
    const clearActive = vi.fn();
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(link)}`).ctx,
      deps({
        workspaceLifecycle: {
          activeRepositoryRoot: vi.fn(() => projDir),
          clearActive,
          listAll: vi.fn(() => []),
        } as unknown as UiHandlerDeps["workspaceLifecycle"],
      }),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(clearActive).toHaveBeenCalledOnce();
  });

  it("leaves the surviving registration of a moved folder alone when its old link is removed", async () => {
    // Registered, then moved with a link left at the old path, then registered again where it is now.
    store.createProject(projDir);
    const moved = join(tmp, "proj-moved");
    renameSync(projDir, moved);
    symlinkSync(moved, projDir);
    store.createProject(moved);
    const movedId = githubIssueReaderRepositoryId(moved);
    if (movedId === undefined) throw new Error("expected a repository id");
    store.updateGitHubIssueReaderAuthorization(movedId, true, 0);
    const clearActive = vi.fn();
    const cleanup = vi.fn();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({
          workspaceLifecycle: {
            activeRepositoryRoot: vi.fn(() => moved),
            clearActive,
            listAll: vi.fn(() => [
              { workspaceId: "ws_moved", repositoryRoot: moved, lifecycleState: "merged" },
            ]),
          } as unknown as UiHandlerDeps["workspaceLifecycle"],
          workspaceCleanup: { cleanup } as unknown as UiHandlerDeps["workspaceCleanup"],
        }),
      );
      expect(result).toMatchObject({ status: 204 });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "removed",
        githubAccessRevoked: false,
        workspacesRemoved: 0,
        workspacesKept: 0,
      });
    } finally {
      resetServerLogger();
    }
    // Only the old registration went; the one at the folder's new place keeps all it had.
    expect(store.listProjects().map((project) => project.path)).toEqual([moved]);
    expect(store.readGitHubIssueReaderAuthorization(movedId)?.authorized).toBe(true);
    expect(clearActive).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  // Without a recorded root only the spelling itself names the removed entry's grant: its current
  // target is the surviving registration's folder, whose grant stays (#4667).
  it("keeps the surviving registration's grant when the old link's entry recorded no root", async () => {
    store.createProject(projDir);
    const moved = join(tmp, "proj-moved");
    renameSync(projDir, moved);
    symlinkSync(moved, projDir);
    store.createProject(moved);
    const movedId = githubIssueReaderRepositoryId(moved);
    if (movedId === undefined) throw new Error("expected a repository id");
    store.updateGitHubIssueReaderAuthorization(movedId, true, 0);
    const recordOf = store.findWorkspaceManifestRecordByProject.bind(store);
    vi.spyOn(store, "findWorkspaceManifestRecordByProject").mockImplementation((path) =>
      path === projDir ? undefined : recordOf(path),
    );
    const result = await handleDeleteProject(
      directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
      deps(),
    );
    expect(result).toMatchObject({ status: 204 });
    expect(store.listProjects().map((project) => project.path)).toEqual([moved]);
    expect(store.readGitHubIssueReaderAuthorization(movedId)?.authorized).toBe(true);
  });

  // Each step the removal takes after it decided to remove names its own failure once, under the
  // request's correlation, and the removal stands as partial (#4667).
  function failingCleanupDeps(source: string): Partial<UiHandlerDeps> {
    const fail = (): never => {
      throw new Error(`${source} unavailable`);
    };
    return {
      workspaceLifecycle: {
        activeRepositoryRoot: vi.fn(source === "binding-read" ? fail : (): string => projDir),
        clearActive: vi.fn(source === "binding-detach" ? fail : (): undefined => undefined),
        listAll: vi.fn(source === "workspace-cleanup" ? fail : (): readonly never[] => []),
      } as unknown as UiHandlerDeps["workspaceLifecycle"],
      codingRuntimeOrchestrator: {
        removeRepository: runtimeLane(),
        pruneRetainedSessions: vi.fn(source === "session-prune" ? fail : (): number => 0),
      } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
      ...(source === "open-revert-prune" ? { pruneOpenReverts: fail } : {}),
    };
  }

  it.each([
    "workspace-cleanup",
    "binding-read",
    "binding-detach",
    "session-prune",
    "open-revert-prune",
  ])("removes the repository when its %s step fails, and says so", async (source) => {
    store.createProject(projDir);
    const records: { readonly source?: unknown; readonly correlationId?: unknown }[] = [];
    const correlationId = "6c2d8e10-3f4a-4b5c-8d9e-0a1b2c3d4e5f";
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        {
          ...directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
          correlationId,
        },
        deps({
          ...failingCleanupDeps(source),
          diagnostics: {
            record: (record: (typeof records)[number]): number => records.push(record),
          },
        }),
      );
      expect(result).toMatchObject({ status: 204 });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "removed",
        completeness: "partial",
      });
    } finally {
      resetServerLogger();
    }
    expect(store.listProjects()).toHaveLength(0);
    expect(records).toEqual([
      expect.objectContaining({ source: `store-handlers.${source}`, correlationId }),
    ]);
  });

  it("records the plain refusal of a repository with Coding tasks under the request's correlation", async () => {
    store.createProject(projDir);
    codingTask("Kept: no consent to remove it");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        {
          ...directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
          correlationId: "removal-refused-tasks-1",
        },
        deps(),
      );
      expect(result).toMatchObject({ status: 409 });
      const event = sink.events.find((entry) => entry.op === "project.removal");
      expect(event).toMatchObject({ correlationId: "removal-refused-tasks-1" });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "refused-coding-tasks",
        status: 409,
      });
    } finally {
      resetServerLogger();
    }
    expect(store.listProjects()).toHaveLength(1);
  });

  it("withdraws the GitHub issue-reader grant, so a later folder at the same path does not inherit it", async () => {
    store.createProject(projDir);
    const repositoryId = githubIssueReaderRepositoryId(projDir);
    if (repositoryId === undefined) throw new Error("expected a repository id");
    expect(store.updateGitHubIssueReaderAuthorization(repositoryId, true, 0)).toMatchObject({
      authorized: true,
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps(),
      );
      expect(result).toMatchObject({ status: 204 });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "removed",
        githubAccessRevoked: true,
      });
    } finally {
      resetServerLogger();
    }
    expect(store.readGitHubIssueReaderAuthorization(repositoryId)).toMatchObject({
      authorized: false,
      revision: 2,
    });
    // The next folder registered at this path starts without GitHub reading.
    store.createProject(projDir);
    expect(store.readGitHubIssueReaderAuthorization(repositoryId)?.authorized).toBe(false);
  });

  it.each(["broken", "repointed"] as const)(
    "withdraws the registered root's grant when the repository's link is %s, and no other",
    async (change) => {
      const link = join(tmp, "linked-repository");
      symlinkSync(projDir, link, process.platform === "win32" ? "junction" : "dir");
      store.createProject(link);
      const registeredId = githubIssueReaderRepositoryId(link);
      if (registeredId === undefined) throw new Error("expected a repository id");
      store.updateGitHubIssueReaderAuthorization(registeredId, true, 0);
      const elsewhere = join(tmp, "elsewhere-repository");
      mkdirSync(elsewhere);
      const elsewhereId = githubIssueReaderRepositoryId(elsewhere);
      if (elsewhereId === undefined) throw new Error("expected a repository id");
      store.updateGitHubIssueReaderAuthorization(elsewhereId, true, 0);
      rmSync(link);
      if (change === "broken") renameSync(projDir, join(tmp, "moved-repository"));
      else symlinkSync(elsewhere, link, process.platform === "win32" ? "junction" : "dir");

      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(link)}`).ctx,
        deps(),
      );

      expect(result).toMatchObject({ status: 204 });
      expect(store.readGitHubIssueReaderAuthorization(registeredId)?.authorized).toBe(false);
      expect(store.readGitHubIssueReaderAuthorization(elsewhereId)?.authorized).toBe(true);
    },
  );

  it("keeps a failed removal's grant: nothing is withdrawn when the repository stays registered", async () => {
    store.createProject(projDir);
    const repositoryId = githubIssueReaderRepositoryId(projDir);
    if (repositoryId === undefined) throw new Error("expected a repository id");
    store.updateGitHubIssueReaderAuthorization(repositoryId, true, 0);
    store.createChat(projDir, "t", "m");
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("not used");
      },
      stageDeleteForChats: (): never => {
        throw new Error("sealed store unavailable");
      },
    };
    await expect(
      handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({ conversationAttachmentStore: attachmentStore }),
      ),
    ).rejects.toThrow("sealed store unavailable");
    expect(store.readGitHubIssueReaderAuthorization(repositoryId)?.authorized).toBe(true);
  });

  it("removes the settled managed worktrees of the repository through the governed cleanup and keeps unfinished ones", async () => {
    store.createProject(projDir);
    const instance = (
      workspaceId: string,
      lifecycleState: string,
      executionLocation = "worktree",
    ): unknown => ({
      workspaceId,
      repositoryRoot: projDir,
      lifecycleState,
      executionLocation,
    });
    const cleanup = vi.fn((request: { readonly mode: string; readonly workspaceId: string }) =>
      Promise.resolve(
        request.mode === "request"
          ? { outcome: "requested", workspaceId: request.workspaceId }
          : { outcome: "completed", workspaceId: request.workspaceId },
      ),
    );
    const prune = vi.fn(() => {
      // The retained sessions go once the task rows are gone.
      expect(store.listProjects()).toHaveLength(0);
    });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({
          workspaceLifecycle: {
            activeRepositoryRoot: vi.fn(() => undefined),
            clearActive: vi.fn(),
            listAll: vi.fn(() => [
              instance("ws_merged", "merged"),
              instance("ws_active", "active"),
              instance("ws_local", "merged", "local"),
              { ...(instance("ws_other", "merged") as object), repositoryRoot: join(tmp, "other") },
            ]),
          } as unknown as UiHandlerDeps["workspaceLifecycle"],
          workspaceCleanup: { cleanup } as unknown as UiHandlerDeps["workspaceCleanup"],
          codingRuntimeOrchestrator: {
            removeRepository: runtimeLane(),
            pruneRetainedSessions: prune,
          } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
        }),
      );
      expect(result).toMatchObject({ status: 204 });
      expect(cleanup.mock.calls.map(([request]) => [request.workspaceId, request.mode])).toEqual([
        ["ws_merged", "request"],
        ["ws_merged", "complete"],
      ]);
      expect(prune).toHaveBeenCalledOnce();
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "removed",
        workspacesRemoved: 1,
        workspacesKept: 1,
        completeness: "complete",
      });
    } finally {
      resetServerLogger();
    }
  });

  it("reports a refused worktree cleanup as kept and the removal as partial, never as a failure", async () => {
    store.createProject(projDir);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({
          workspaceLifecycle: {
            activeRepositoryRoot: vi.fn(() => undefined),
            clearActive: vi.fn(),
            listAll: vi.fn(() => [
              {
                workspaceId: "ws_dirty",
                repositoryRoot: projDir,
                lifecycleState: "archived",
                executionLocation: "worktree",
              },
            ]),
          } as unknown as UiHandlerDeps["workspaceLifecycle"],
          workspaceCleanup: {
            cleanup: vi.fn(() => Promise.reject(new Error("git refused"))),
          } as unknown as UiHandlerDeps["workspaceCleanup"],
          diagnostics: { record: (): number => 1 },
        }),
      );
      expect(result).toMatchObject({ status: 204 });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "removed",
        workspacesRemoved: 0,
        workspacesKept: 1,
        workspacesRefused: 1,
        completeness: "partial",
      });
    } finally {
      resetServerLogger();
    }
  });

  it.each([
    ["refuses it", { outcome: "refused", refusalReason: "worktree-dirty" }],
    ["fails to complete it", { outcome: "failed" }],
  ])(
    "reports the removal as partial when the governed cleanup %s, keeping the worktree",
    async (_label, completion) => {
      store.createProject(projDir);
      const cleanup = vi.fn((request: { readonly mode: string }) =>
        Promise.resolve(request.mode === "request" ? { outcome: "requested" } : completion),
      );
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        const result = await handleDeleteProject(
          directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
          deps({
            workspaceLifecycle: {
              activeRepositoryRoot: vi.fn(() => undefined),
              clearActive: vi.fn(),
              listAll: vi.fn(() => [
                {
                  workspaceId: "ws_dirty",
                  repositoryRoot: projDir,
                  lifecycleState: "archived",
                  executionLocation: "worktree",
                },
              ]),
            } as unknown as UiHandlerDeps["workspaceLifecycle"],
            workspaceCleanup: { cleanup } as unknown as UiHandlerDeps["workspaceCleanup"],
          }),
        );
        expect(result).toMatchObject({ status: 204 });
        expect(cleanup).toHaveBeenCalledTimes(2);
        expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
          outcome: "removed",
          workspacesRemoved: 0,
          workspacesKept: 1,
          workspacesRefused: 1,
          completeness: "partial",
        });
      } finally {
        resetServerLogger();
      }
    },
  );

  it("reports the removal as partial when a process still holds a retained session", async () => {
    store.createProject(projDir);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const result = await handleDeleteProject(
        directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`).ctx,
        deps({
          codingRuntimeOrchestrator: {
            removeRepository: runtimeLane(),
            pruneRetainedSessions: vi.fn(() => 2),
          } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
        }),
      );
      expect(result).toMatchObject({ status: 204 });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        outcome: "removed",
        sessionsBlocked: 2,
        completeness: "partial",
      });
    } finally {
      resetServerLogger();
    }
  });

  it("records a failed removal with its closed error kind under the request's correlation", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const fixture = directRouteContext(`/api/projects?path=${encodeURIComponent(projDir)}`);
      const result = await handleDeleteProject(
        { ...fixture.ctx, correlationId: "removal-unknown-1" },
        deps(),
      );
      expect(result).toMatchObject({ status: 404 });
      const event = sink.events.find((entry) => entry.op === "project.removal");
      expect(event).toMatchObject({
        correlationId: "removal-unknown-1",
        errorKind: "validation-failed",
      });
      expect(expectActivityLogProof("project.removal.outcome", removalLine(sink))).toMatchObject({
        status: 404,
        outcome: "failed",
        chatCount: 0,
        completeness: "complete",
      });
    } finally {
      resetServerLogger();
    }
  });

  it("rejects a malformed removeCodingHistory flag instead of reading it as consent", async () => {
    store.createProject(projDir);
    const res = await browser.fetch(
      url(`/api/projects?path=${encodeURIComponent(projDir)}&removeCodingHistory=yes`),
      { method: "DELETE", headers: DELETE_HEADERS },
    );
    expect(res.status).toBe(400);
    expect(store.listProjects()).toHaveLength(1);
  });

  it("removes a project whose folder moved away", async () => {
    store.createProject(projDir);
    renameSync(projDir, join(tmp, "moved-away"));
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
    });
    expect(res.status).toBe(204);
    expect(store.listProjects()).toHaveLength(0);
  });

  it("returns 404 for unknown project", async () => {
    const res = await browser.fetch(url(`/api/projects?path=${encodeURIComponent(projDir)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
    });
    expect(res.status).toBe(404);
  });
});

// ─── Route 17: GET /api/chats ────────────────────────────────────────────────
describe("GET /api/chats", () => {
  it("reads one chat by identity beyond the default recency page without listing siblings", async () => {
    store.createProject(projDir);
    const oldest = store.createChat(projDir, "Oldest", "m1");
    for (let i = 0; i < DEFAULT_CHAT_LIST_PAGE; i++)
      store.createChat(projDir, `New ${String(i)}`, "m1");
    const listSpy = vi.spyOn(store, "listChats");
    const res = await browser.fetch(
      url(`/api/chats?projectPath=${encodeURIComponent(projDir)}&id=${oldest.id}`),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      chats: [
        { ...oldest, toolModeCeiling: "governed-assist", effectiveToolMode: "governed-assist" },
      ],
    });
    expect(listSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();
  });

  it("does not return an identified chat from a different project", async () => {
    store.createProject(projDir);
    const owned = store.createChat(projDir, "Owned", "m1");
    const res = await browser.fetch(
      url(`/api/chats?projectPath=${encodeURIComponent(projDir + "/other")}&id=${owned.id}`),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ chats: [] });
  });

  it("lists chats for a project", async () => {
    store.createProject(projDir);
    store.createChat(projDir, "Chat A", "m1");
    store.createChat(projDir, "Chat B", "m1");
    const res = await browser.fetch(url(`/api/chats?projectPath=${encodeURIComponent(projDir)}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chats: { title: string }[] };
    expect(body.chats.map((c) => c.title).sort()).toEqual(["Chat A", "Chat B"]);
  });

  // 0.3.0 release audit — the limited page must be the most recently updated conversations.
  // The previous expectation (["Chat 0", "Chat 1"]) encoded the defect: past the limit, Chat
  // History showed the OLDEST page and a conversation the user had just created was unreachable.
  it("applies the limit query to the most recent chats", async () => {
    store.createProject(projDir);
    for (let i = 0; i < 3; i++) {
      store.createChat(projDir, `Chat ${String(i)}`, "m1");
    }
    const res = await browser.fetch(
      url(`/api/chats?projectPath=${encodeURIComponent(projDir)}&limit=2`),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chats: { title: string }[] };
    expect(body.chats).toHaveLength(2);
    expect(body.chats.map((chat) => chat.title)).toEqual(["Chat 2", "Chat 1"]);
  });

  it("pages only visible chats even with managed worktrees above, between and below them", () => {
    const managedRoot = join(tmp, "managed-worktrees");
    const worktree = join(managedRoot, "task");
    mkdirSync(worktree, { recursive: true });
    store.createProject(projDir);
    store.createProject(worktree);
    store.createChat(worktree, "Oldest internal", "m1");
    const first = store.createChat(projDir, "First visible", "m1");
    store.createChat(worktree, "Internal", "m1");
    const last = store.createChat(projDir, "Last visible", "m1");
    store.createChat(worktree, "Newest internal", "m1");
    const read = (query: string): { chats: { id: string }[]; nextCursor?: string } => {
      const { ctx } = directRouteContext("/api/chats?history=1" + query, "");
      const result = handleListChats(ctx, { ...deps(), managedTaskWorkspaceRoot: managedRoot });
      expect(result.status).toBe(200);
      return result.body as { chats: { id: string }[]; nextCursor?: string };
    };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const newest = read("&limit=1");
      expect(newest.chats.map((chat) => chat.id)).toEqual([last.id]);
      const older = read("&limit=1&cursor=" + String(newest.nextCursor));
      expect(older.chats.map((chat) => chat.id)).toEqual([first.id]);
      expect(older.nextCursor).toBeUndefined();
      const both = read("&limit=2");
      expect(both.chats.map((chat) => chat.id)).toEqual([last.id, first.id]);
      expect(both.nextCursor).toBeUndefined();
      const pages = sink.events.filter((event) => event.op === "chat.history.read");
      expect(pages.map((event) => event.extra?.withheldChatCount)).toEqual([1, 2, 3]);
    } finally {
      resetServerLogger();
    }
  });

  // The history of the project opened last hid every chat of another folder from the person.
  it("reads the history of every folder the person has and records what it returned", () => {
    const other = join(tmp, "other-folder");
    const managedRoot = join(tmp, "managed-worktrees");
    const worktree = join(managedRoot, "task");
    const empty = join(tmp, "folder-without-chats");
    mkdirSync(other);
    mkdirSync(empty);
    mkdirSync(worktree, { recursive: true });
    for (const path of [projDir, other, worktree, empty]) store.createProject(path);
    const earlier = store.createChat(projDir, "Earlier", "m1");
    const elsewhere = store.createChat(other, "Private title", "m1");
    store.updateChat(elsewhere.id, { status: "closed" });
    store.createChat(worktree, "Internal", "m1");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const { ctx } = directRouteContext("/api/chats?history=1", "");
      const result = handleListChats(
        { ...ctx, correlationId: "history-read-1" },
        { ...deps(), managedTaskWorkspaceRoot: managedRoot },
      );
      expect(result).toMatchObject({
        status: 200,
        body: {
          chats: [
            {
              id: elsewhere.id,
              projectPath: other,
              status: "closed",
              toolModeCeiling: "governed-assist",
              effectiveToolMode: "governed-assist",
            },
            { id: earlier.id, projectPath: projDir },
          ],
        },
      });
      const lines = sink.events
        .filter((event) => event.op === "chat.history.read")
        .map((event) => formatActivityLogProofLine(event));
      expect(lines).toHaveLength(1);
      expect(expectActivityLogProof("chat.history.read.page", lines[0] ?? "")).toMatchObject({
        correlationId: "history-read-1",
        chatCount: 2,
        folderCount: 2,
        withheldChatCount: 1,
        morePages: false,
      });
      expect(lines[0]).not.toContain("Private title");
      expect(lines[0]).not.toContain(other);
    } finally {
      resetServerLogger();
    }
  });

  interface HistoryPage {
    readonly chats: readonly { readonly title: string }[];
    readonly nextCursor?: string;
  }

  it("pages the history of every folder and says that more follows", async () => {
    const other = join(tmp, "other-folder");
    mkdirSync(other);
    for (const path of [projDir, other]) store.createProject(path);
    store.createChat(projDir, "First", "m1");
    store.createChat(other, "Second", "m1");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const read = async (query: string): Promise<HistoryPage> =>
        (await (
          await browser.fetch(url(`/api/chats?history=1&limit=1${query}`))
        ).json()) as HistoryPage;
      const newest = await read("");
      expect(newest.chats.map((chat) => chat.title)).toEqual(["Second"]);
      expect(newest.nextCursor).toBeDefined();
      const rest = await read(`&cursor=${newest.nextCursor ?? ""}`);
      expect(rest.chats.map((chat) => chat.title)).toEqual(["First"]);
      expect(rest.nextCursor).toBeUndefined();
      const pages = sink.events.filter((event) => event.op === "chat.history.read");
      expect(pages.map((event) => event.extra?.morePages)).toEqual([true, false]);
    } finally {
      resetServerLogger();
    }
  });

  it.each(["", "?limit=5", "?id=chat", "?history=1&projectPath="])(
    "still needs a folder for a list that is not the whole history: %s",
    async (query) => {
      expect((await browser.fetch(url(`/api/chats${query}`))).status).toBe(400);
    },
  );

  it("seeks history past a deleted boundary even when an unread chat becomes recent", async () => {
    store.createProject(projDir);
    const first = store.createChat(projDir, "First", "m1");
    const second = store.createChat(projDir, "Second", "m1");
    const boundary = store.createChat(projDir, "Boundary", "m1");
    const newest = store.createChat(projDir, "Newest", "m1");
    const path = `/api/chats?projectPath=${encodeURIComponent(projDir)}&history=1&limit=2`;
    const recent = await browser.fetch(url(path));
    const page = (await recent.json()) as { chats: { id: string }[]; nextCursor: string };
    expect(page.chats.map((chat) => chat.id)).toEqual([newest.id, boundary.id]);
    store.deleteChat(boundary.id);
    store.updateChat(first.id, { title: "Now recent" });
    store.createChat(projDir, "Inserted between pages", "m1");
    const older = await browser.fetch(url(`${path}&cursor=${page.nextCursor}`));
    expect(older.status).toBe(200);
    const final: unknown = await older.json();
    expect(final).toMatchObject({
      chats: [{ id: second.id }, { id: first.id, title: "Now recent" }],
    });
    expect(page.nextCursor).toMatch(/^[1-9]\d*$/);
    expect(final).not.toHaveProperty("nextCursor");
  });

  it("seeks history using the project index without sorting the catalog", async () => {
    store.createProject(projDir);
    store.createChat(projDir, "Earlier", "m1");
    store.createChat(projDir, "Later", "m1");
    const path = `/api/chats?projectPath=${encodeURIComponent(projDir)}&history=1&limit=1`;
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      for (const suffix of ["", "&cursor=2"]) {
        prepare.mockClear();
        const res = await browser.fetch(url(path + suffix));
        expect(res.status).toBe(200);
        const index = prepare.mock.calls.findIndex(([sql]) =>
          sql.includes("FROM chats WHERE project_path"),
        );
        const sql = prepare.mock.calls[index]?.[0];
        const db = prepare.mock.contexts[index];
        if (sql === undefined || !(db instanceof DatabaseSync))
          throw new Error("Missing history query");
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((row) => row.detail);
        expect(plan).toContainEqual(expect.stringContaining("USING INDEX idx_chats_project_path"));
        if (suffix !== "") expect(plan).toContainEqual(expect.stringContaining("rowid<?"));
        expect(plan).not.toContainEqual(expect.stringContaining("TEMP B-TREE"));
      }
    } finally {
      prepare.mockRestore();
    }
  });

  it.each([
    "before=boundary",
    "before=boundary&beforeUpdatedAt=",
    "beforeUpdatedAt=1",
    "history=1&history=1",
    "history=1&cursor=1&cursor=2",
    "history=1&before=boundary",
    "history=1&id=chat",
    "history=1&cursor=",
    "history=1&cursor=0",
    "history=1&cursor=-1",
    "history=1&cursor=1.5",
    "history=1&cursor=9007199254740992",
    "history=1&limit=",
    "history=2",
    "cursor=1",
  ])("rejects invalid chat pagination %s", async (query) => {
    store.createProject(projDir);
    const res = await browser.fetch(
      url(`/api/chats?projectPath=${encodeURIComponent(projDir)}&${query}`),
    );
    expect(res.status).toBe(400);
  });

  it("pages past the default history window to older active and deleted chats", async () => {
    store.createProject(projDir);
    const active = store.createChat(projDir, "Earlier active", "m1");
    const deleted = store.createChat(projDir, "Earlier deleted", "m1");
    store.updateChat(deleted.id, { status: "closed" });
    for (let i = 0; i < DEFAULT_CHAT_LIST_PAGE; i++)
      store.createChat(projDir, `Recent ${String(i)}`, "m1");
    const path = `/api/chats?projectPath=${encodeURIComponent(projDir)}&history=1`;
    interface Page {
      chats: { id: string; status?: string }[];
      nextCursor?: string;
    }
    const list = async (suffix: string): Promise<Page> => {
      const result = await browser.fetch(url(path + suffix));
      expect(result.status).toBe(200);
      return (await result.json()) as Page;
    };
    const recent = await list("");
    if (recent.nextCursor === undefined) throw new Error("Missing history cursor");
    expect(recent.chats).toHaveLength(DEFAULT_CHAT_LIST_PAGE);
    const earlier = await list(`&cursor=${recent.nextCursor}`);
    expect(earlier.chats.map((entry) => entry.id)).toEqual([deleted.id, active.id]);
    expect(earlier.chats[0]?.status).toBe("closed");
    expect(earlier.nextCursor).toBeUndefined();
    expect(await list("&cursor=1")).toEqual({ chats: [] });
  });

  it("keeps a newly created chat in the default page once the limit is exceeded", async () => {
    store.createProject(projDir);
    for (let i = 0; i < DEFAULT_CHAT_LIST_PAGE; i++) {
      store.createChat(projDir, `Old ${String(i)}`, "m1");
    }
    const fresh = store.createChat(projDir, "Just created", "m1");
    const res = await browser.fetch(url(`/api/chats?projectPath=${encodeURIComponent(projDir)}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chats: { id: string; title: string }[] };
    expect(body.chats).toHaveLength(DEFAULT_CHAT_LIST_PAGE);
    expect(body.chats[0]?.id).toBe(fresh.id);
  });

  it("returns 400 for an out-of-bounds limit", async () => {
    store.createProject(projDir);
    const res = await browser.fetch(
      url(`/api/chats?projectPath=${encodeURIComponent(projDir)}&limit=999`),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
    expect(body.error.message).toMatch(/limit/i);
  });

  it("returns 400 when projectPath is missing", async () => {
    const res = await browser.fetch(url("/api/chats"));
    expect(res.status).toBe(400);
  });
});

// ─── Route 18: POST /api/chats ───────────────────────────────────────────────
describe("POST /api/chats", () => {
  it("refuses a registered project that now holds Keiko's data", async () => {
    store.createProject(projDir);
    vi.stubEnv("KEIKO_MEMORY_DIR", projDir);
    try {
      const res = await browser.fetch(url("/api/chats"), {
        method: "POST",
        headers: POST_HEADERS,
        body: JSON.stringify({ projectPath: projDir, title: "Hi", selectedModel: CHAT_MODEL }),
      });
      expect(res.status).toBe(403);
      expect(store.listChats(projDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("creates a chat, returns 201", async () => {
    store.createProject(projDir);
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        title: "Hi",
        selectedModel: CHAT_MODEL,
        branchLabel: "main",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      chat: { id: string; title: string; branchLabel: string };
    };
    expect(body.chat.id).toBeTruthy();
    expect(body.chat.title).toBe("Hi");
    expect(body.chat.branchLabel).toBe("main");
  });

  it("returns 404 when project is unknown", async () => {
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ projectPath: projDir, title: "t", selectedModel: CHAT_MODEL }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 when the project path is registered but unavailable", async () => {
    store.createProject(projDir);
    rmSync(projDir, { recursive: true, force: true });
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ projectPath: projDir, title: "t", selectedModel: CHAT_MODEL }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
    expect(body.error.message).toBe("Project path is unavailable.");
  });

  it("returns 400 invalid_request for missing title", async () => {
    store.createProject(projDir);
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({ projectPath: projDir, selectedModel: CHAT_MODEL }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 invalid_request for a selectedModel absent from the registry", async () => {
    store.createProject(projDir);
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        title: "t",
        selectedModel: "example-missing-model",
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
  });

  it("returns 400 invalid_request for a non-chat registry model", async () => {
    store.createProject(projDir);
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        title: "t",
        selectedModel: "example-vision-model",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 invalid_request for provider-shaped selectedModel values", async () => {
    store.createProject(projDir);
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        title: "t",
        selectedModel: "https://provider.example/models/gpt",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("accepts a configured custom chat model", async () => {
    const modelId = "example-private-chat";
    await restartWithDeps({ config: customModelConfig(modelId), configPresent: true });
    store.createProject(projDir);
    const res = await browser.fetch(url("/api/chats"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        title: "t",
        selectedModel: modelId,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { chat: { selectedModel: string } };
    expect(body.chat.selectedModel).toBe(modelId);
  });
});

// ─── Route 19: PATCH /api/chats ──────────────────────────────────────────────
describe("PATCH /api/chats", () => {
  it.each(["invalid", null, 42])("rejects malformed scope preconditions %s", async (identity) => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const result = await handleUpdateChat(
      directRouteContext(
        `/api/chats?id=${chat.id}`,
        JSON.stringify({ connectedScopes: null, expectedGroundingScopeIdentity: identity }),
      ).ctx,
      deps(),
    );
    expect(result.status).toBe(400);
    expect(store.findChatById(chat.id)?.updatedAt).toBe(chat.updatedAt);
  });

  it("rejects a stale clearing patch without removing the current source", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const current = store.updateChat(chat.id, {
      connectedScopes: [
        {
          kind: "workspace-root",
          relativePaths: [],
          root: projDir,
          connectedAtMs: 1,
        },
      ],
    });
    const result = await handleUpdateChat(
      directRouteContext(
        `/api/chats?id=${chat.id}`,
        JSON.stringify({
          connectedScopes: null,
          expectedGroundingScopeIdentity: chat.groundingScopeIdentity,
        }),
      ).ctx,
      deps(),
    );
    expect(result.status).toBe(409);
    expect(store.findChatById(chat.id)?.connectedScopes).toEqual(current.connectedScopes);
  });

  it("checks competing scope baselines after acquiring the serialized turn", async () => {
    store.createProject(projDir);
    for (const path of ["a", "b", "c"]) mkdirSync(join(projDir, path));
    const created = store.createChat(projDir, "t", "m");
    const scope = (path: string): import("./store/index.js").ChatConnectedScope => ({
      kind: "directory",
      root: projDir,
      relativePaths: [path],
      connectedAtMs: 1,
    });
    const baseline = store.updateChat(created.id, { connectedScopes: [scope("a")] });
    const serializer = createChatTurnSerializer();
    const release = deferred<undefined>();
    const predecessor = serializer.runExclusive(
      created.id,
      new AbortController().signal,
      async () => release.promise,
    );
    const runExclusive = vi.spyOn(serializer, "runExclusive");
    const handlerDeps = deps({ chatTurnSerializer: serializer });
    const patch = (paths: string[]): Promise<import("./routes.js").RouteResult> =>
      handleUpdateChat(
        directRouteContext(
          `/api/chats?id=${created.id}`,
          JSON.stringify({
            connectedScopes: paths.map(scope),
            expectedGroundingScopeIdentity: baseline.groundingScopeIdentity,
          }),
        ).ctx,
        handlerDeps,
      );
    const first = patch(["b"]);
    const stale = patch(["a", "c"]);
    await vi.waitFor((): void => {
      expect(runExclusive).toHaveBeenCalledTimes(2);
    });
    release.resolve(undefined);
    await predecessor;
    const [accepted, rejected] = await Promise.all([first, stale]);
    expect(accepted.status).toBe(200);
    expect(accepted.body).not.toHaveProperty("chat.expectedGroundingScopeIdentity");
    expect(store.findChatById(created.id)).not.toHaveProperty("expectedGroundingScopeIdentity");
    expect(rejected).toMatchObject({
      status: 409,
      body: { error: { code: "GROUNDING_SCOPE_CHANGED" } },
    });
    expect(
      store.findChatById(created.id)?.connectedScopes?.map((item) => item.relativePaths),
    ).toEqual([["b"]]);
  });

  it("persists clearing git-change scopes from the disconnect patch", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    store.updateChat(chat.id, {
      gitChangeScopes: [
        {
          kind: "git-change",
          relationshipId: "rel-disconnect",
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

    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ gitChangeScopes: null }),
    });

    expect(res.status).toBe(200);
    expect(store.findChatById(chat.id)?.gitChangeScopes).toBeUndefined();
  });

  it("rejects malformed git-change scopes without changing the stored binding", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ gitChangeScopes: [{ kind: "git-change" }] }),
    });

    expect(res.status).toBe(400);
    expect(store.findChatById(chat.id)?.gitChangeScopes).toBeUndefined();
  });

  // #3400-AC3 — a PATCH must be bound to a server-issued relationship, never a client-authored
  // one: the browser must not be able to redirect a chat's connected comparison to an arbitrary
  // relationship, snapshot, or (via a different chat's real relationship id) another chat's
  // git-change scope by constructing the request body itself.
  describe("gitChangeScopes relationship binding (#3400-AC3)", () => {
    function gitChangeScopeFixture(
      overrides: Partial<ChatGitChangeScope> = {},
    ): ChatGitChangeScope {
      return {
        kind: "git-change",
        relationshipId: "rel-bound",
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
        ...overrides,
      };
    }

    function buildRelationshipDeps(workspaceId = "ws-1"): {
      readonly relationship: RelationshipHandlerDeps;
      readonly db: DatabaseSync;
    } {
      const db = new DatabaseSync(":memory:");
      db.exec("PRAGMA foreign_keys = ON");
      runMigrations(db);
      let t = 1000;
      let n = 0;
      const relationshipStore = createRelationshipStorePort({
        db,
        redactString: (s: string): string => s,
        now: () => ++t,
        newId: () => `rel-${String(++n).padStart(8, "0")}`,
      });
      return {
        relationship: {
          scopeResolver: (): { readonly workspaceId: string } => ({ workspaceId }),
          store: relationshipStore,
        },
        db,
      };
    }

    function createActiveGitChangeRelationship(
      relationship: RelationshipHandlerDeps,
      workspaceId: string,
      chatId: string,
      snapshotDigest: string,
    ): string {
      const created = relationship.store.createRelationship(
        {
          workspaceId,
          scope: { kind: "workspace", workspaceId },
          type: "reads-context",
          source: { kind: "chat", id: chatId },
          target: { kind: "git-change", id: `gc_${snapshotDigest}` },
          lifecycleState: "active",
        },
        (result) => ({
          workspaceId,
          kind: "relationship.created",
          relationshipId: result.relationship.id,
          actor: { surface: "chat", redactedActorId: "test-fixture" },
          summary: "test-fixture relationship",
          payload: {},
        }),
      );
      return created.relationship.id;
    }

    it("rejects a gitChangeScopes entry with no matching relationship at all", async () => {
      const { relationship } = buildRelationshipDeps();
      await restartWithDeps({ relationship });
      store.createProject(projDir);
      const chat = store.createChat(projDir, "t", "m");

      const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({ gitChangeScopes: [gitChangeScopeFixture()] }),
      });

      expect(res.status).toBe(400);
      expect(store.findChatById(chat.id)?.gitChangeScopes).toBeUndefined();
    });

    it("rejects a gitChangeScopes entry whose relationship belongs to a different chat", async () => {
      const { relationship } = buildRelationshipDeps();
      await restartWithDeps({ relationship });
      store.createProject(projDir);
      const chat = store.createChat(projDir, "t", "m");
      const otherChat = store.createChat(projDir, "t2", "m2");
      const digest = "e".repeat(64);
      const relationshipId = createActiveGitChangeRelationship(
        relationship,
        "ws-1",
        otherChat.id,
        digest,
      );

      const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({
          gitChangeScopes: [gitChangeScopeFixture({ relationshipId, snapshotDigest: digest })],
        }),
      });

      expect(res.status).toBe(400);
      expect(store.findChatById(chat.id)?.gitChangeScopes).toBeUndefined();
    });

    it("rejects a gitChangeScopes entry whose relationship was archived (stale reuse)", async () => {
      const { relationship } = buildRelationshipDeps();
      await restartWithDeps({ relationship });
      store.createProject(projDir);
      const chat = store.createChat(projDir, "t", "m");
      const digest = "e".repeat(64);
      const relationshipId = createActiveGitChangeRelationship(
        relationship,
        "ws-1",
        chat.id,
        digest,
      );
      const etag = relationship.store.getEtag("ws-1", relationshipId);
      if (etag === undefined) throw new Error("expected an etag for the fixture relationship");
      relationship.store.updateLifecycle(
        { workspaceId: "ws-1", id: relationshipId, currentEtag: etag, to: "archived" },
        (result) => ({
          workspaceId: "ws-1",
          kind: "relationship.updated",
          relationshipId: result.relationship.id,
          actor: { surface: "chat", redactedActorId: "test-fixture" },
          summary: "test-fixture archive",
          payload: {},
        }),
      );

      const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({
          gitChangeScopes: [gitChangeScopeFixture({ relationshipId, snapshotDigest: digest })],
        }),
      });

      expect(res.status).toBe(400);
      expect(store.findChatById(chat.id)?.gitChangeScopes).toBeUndefined();
    });

    // With two comparisons whose relationships had ended, neither could be removed: each removal
    // validated the other. What stays after a removal is only what is still active.
    it("removes one of several comparisons and keeps only the active rest", async () => {
      const { relationship } = buildRelationshipDeps();
      await restartWithDeps({ relationship });
      store.createProject(projDir);
      const chat = store.createChat(projDir, "t", "m");
      const digest = "e".repeat(64);
      const live = gitChangeScopeFixture({
        relationshipId: createActiveGitChangeRelationship(relationship, "ws-1", chat.id, digest),
        snapshotDigest: digest,
      });
      const ended = gitChangeScopeFixture({ relationshipId: "rel-ended-a" });
      const other = gitChangeScopeFixture({ relationshipId: "rel-ended-b" });
      store.updateChat(chat.id, { gitChangeScopes: [ended, other, live] });
      const patch = (gitChangeScopes: readonly ChatGitChangeScope[]): Promise<Response> =>
        browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
          method: "PATCH",
          headers: PATCH_HEADERS,
          body: JSON.stringify({ gitChangeScopes }),
        });

      const unknown = gitChangeScopeFixture({ relationshipId: "rel-never-held" });
      expect((await patch([unknown])).status).toBe(400);

      expect((await patch([other, live])).status).toBe(200);
      expect(store.findChatById(chat.id)?.gitChangeScopes).toEqual([live]);
    });

    it("accepts a gitChangeScopes entry bound to this chat's own active relationship", async () => {
      const { relationship } = buildRelationshipDeps();
      await restartWithDeps({ relationship });
      store.createProject(projDir);
      const chat = store.createChat(projDir, "t", "m");
      const digest = "e".repeat(64);
      const relationshipId = createActiveGitChangeRelationship(
        relationship,
        "ws-1",
        chat.id,
        digest,
      );
      // Mirrors production: `persistConnectedScope` (gitChangeRoutes.ts) writes the canonical
      // scope to the chat's own `gitChangeScopes` in the same connect that creates the
      // relationship — a relationship never exists without a matching canonical entry already
      // persisted on the chat.
      store.updateChat(chat.id, {
        gitChangeScopes: [gitChangeScopeFixture({ relationshipId, snapshotDigest: digest })],
      });

      const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({
          gitChangeScopes: [gitChangeScopeFixture({ relationshipId, snapshotDigest: digest })],
        }),
      });

      expect(res.status).toBe(200);
      expect(store.findChatById(chat.id)?.gitChangeScopes).toMatchObject([{ relationshipId }]);
    });

    // Reviewer 3941860533 [P2] — a PATCH that keeps the two fields the relationship binds
    // (`relationshipId`, `snapshotDigest`) but changes every other identity field must be
    // rejected in effect: the persisted entry must still be the server's own canonical record,
    // never the browser's tampered values. Repro basis: reviewer extended the acceptance test
    // with a second PATCH changing `pullRequestNumber` to 999 and `headSha` to another valid
    // hash and observed the real (pre-fix) endpoint return 200 with the tampered values stored.
    it("ignores tampered identity fields and persists the chat's own canonical scope", async () => {
      const { relationship } = buildRelationshipDeps();
      await restartWithDeps({ relationship });
      store.createProject(projDir);
      const chat = store.createChat(projDir, "t", "m");
      const digest = "e".repeat(64);
      const relationshipId = createActiveGitChangeRelationship(
        relationship,
        "ws-1",
        chat.id,
        digest,
      );
      const canonical = gitChangeScopeFixture({ relationshipId, snapshotDigest: digest });
      store.updateChat(chat.id, { gitChangeScopes: [canonical] });

      const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({
          gitChangeScopes: [
            gitChangeScopeFixture({
              relationshipId,
              snapshotDigest: digest,
              pullRequestNumber: 999,
              headSha: "f".repeat(40),
              remoteDigest: "9".repeat(64),
            }),
          ],
        }),
      });

      expect(res.status).toBe(200);
      const persisted = store.findChatById(chat.id)?.gitChangeScopes;
      expect(persisted).toMatchObject([{ relationshipId, headSha: "b".repeat(40) }]);
      expect(persisted?.[0]).not.toHaveProperty("pullRequestNumber", 999);
      expect(persisted?.[0]?.remoteDigest).toBe("d".repeat(64));
    });
  });

  it("cancels a queued status update when the request aborts", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const serializer = createChatTurnSerializer();
    const predecessorStarted = deferred<undefined>();
    const releasePredecessor = deferred<undefined>();
    const predecessor = serializer.runExclusive(chat.id, new AbortController().signal, async () => {
      predecessorStarted.resolve(undefined);
      await releasePredecessor.promise;
    });
    await predecessorStarted.promise;
    const observedSignal = deferred<AbortSignal>();
    const fixture = directRouteContext(
      `/api/chats?id=${encodeURIComponent(chat.id)}`,
      JSON.stringify({ status: "closed" }),
    );
    const outcome = handleUpdateChat(
      fixture.ctx,
      deps({ chatTurnSerializer: observeSerializedSignal(serializer, observedSignal) }),
    );
    const signal = await observedSignal.promise;

    fixture.req.emit("aborted");
    const requestWasCancelled = signal.aborted;
    releasePredecessor.resolve(undefined);
    await predecessor;
    const result = await outcome;

    expect(requestWasCancelled).toBe(true);
    expect(result.status).toBe(499);
    expect(store.findChatById(chat.id)?.status).toBeUndefined();
    expect(fixture.req.listenerCount("aborted")).toBe(0);
    expect(fixture.res.listenerCount("close")).toBe(0);
  });

  it("updates fields", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ title: "renamed", status: "closed" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chat: { title: string; status: string } };
    expect(body.chat.title).toBe("renamed");
    expect(body.chat.status).toBe("closed");
  });

  // 0.3.0 release audit — POST refused an empty title but PATCH did not, and no path bounded the
  // length: `title = COALESCE(?, title)` treats "" as a value, so a rename could blank a
  // conversation out of Chat History or persist a body-cap-sized title.
  it("rejects an empty title on rename and keeps the stored title", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "keep me", "m1");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ title: "" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.message).toMatch(/title/i);
    expect(store.findChatById(c.id)?.title).toBe("keep me");
  });

  it("rejects an over-long title on rename and keeps the stored title", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "keep me", "m1");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ title: "x".repeat(MAX_CHAT_TITLE_LEN + 1) }),
    });
    expect(res.status).toBe(400);
    expect(store.findChatById(c.id)?.title).toBe("keep me");
  });

  it("clears grounded context indexes when a chat is closed", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    openGroundedIndex(c.id);
    expect(groundedContextIndexRegistry.size()).toBe(1);
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ status: "closed" }),
    });
    expect(res.status).toBe(200);
    expect(groundedContextIndexRegistry.size()).toBe(0);
  });

  it("updates selectedModel when it is a chat registry id", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "example-chat-model");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ selectedModel: CHAT_MODEL }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chat: { selectedModel: string } };
    expect(body.chat.selectedModel).toBe(CHAT_MODEL);
  });

  it("returns 400 invalid_request when selectedModel is not a chat registry id", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "example-chat-model");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ selectedModel: "example-embedding-model" }),
    });
    expect(res.status).toBe(400);
  });

  it("updates selectedModel to a configured custom chat model", async () => {
    const modelId = "example-private-chat";
    await restartWithDeps({ config: customModelConfig(modelId), configPresent: true });
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "example-chat-model");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ selectedModel: modelId }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { chat: { selectedModel: string } };
    expect(body.chat.selectedModel).toBe(modelId);
  });

  it("returns 404 for unknown id", async () => {
    const res = await browser.fetch(url("/api/chats?id=nope"), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ title: "x" }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 invalid_request for invalid status", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ status: "banana" }),
    });
    expect(res.status).toBe(400);
  });

  // Issue #184 — PATCH route binds a workspace-relative scope from the Files window onto a
  // chat. The path validator is shared with the connected-context surface from issue #178.
  it("sets connectedScope on a chat (happy path)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: {
          kind: "files",
          relativePaths: ["src/lib", "src/app/page.tsx"],
          connectedAtMs: 42,
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: {
        connectedScope:
          { kind: string; relativePaths: string[]; connectedAtMs: number } | undefined;
      };
    };
    expect(body.chat.connectedScope).toEqual({
      kind: "files",
      relativePaths: ["src/lib", "src/app/page.tsx"],
      connectedAtMs: 42,
    });
  });

  it("sets a repository-root connectedScope on a chat", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 42 },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: {
        connectedScope: { kind: string; relativePaths: string[]; connectedAtMs: number };
      };
    };
    expect(body.chat.connectedScope).toEqual({
      kind: "workspace-root",
      relativePaths: [],
      connectedAtMs: 42,
    });
  });

  it("rejects a rootless workspace-root scope when the project lives under a denied ancestor", async () => {
    const deniedProject = join(tmp, ".aws", "sub");
    mkdirSync(deniedProject, { recursive: true });
    store.createProject(deniedProject);
    const c = store.createChat(deniedProject, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 42 },
      }),
    });
    expect(res.status).toBe(400);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(".aws");
    expect(bodyText).toContain("safe read surface");
  });

  it("rejects a rootless workspace-root scope when the raw project path contains a denied segment", async () => {
    const deniedParent = join(tmp, ".aws");
    const symlinkProject = join(deniedParent, "project-link");
    mkdirSync(deniedParent, { recursive: true });
    symlinkSync(projDir, symlinkProject, "dir");
    store.createProject(symlinkProject);
    const c = store.createChat(symlinkProject, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 42 },
      }),
    });
    expect(res.status).toBe(400);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(".aws");
    expect(bodyText).not.toContain("project-link");
    expect(bodyText).toContain("safe read surface");
  });

  it("sets a folder connectedScope on a chat", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "directory", relativePaths: ["src/lib"], connectedAtMs: 42 },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: {
        connectedScope: { kind: string; relativePaths: string[]; connectedAtMs: number };
      };
    };
    expect(body.chat.connectedScope).toEqual({
      kind: "directory",
      relativePaths: ["src/lib"],
      connectedAtMs: 42,
    });
  });

  it("clears connectedScope when patched with null", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: ["src/x"], connectedAtMs: 1 },
      }),
    });
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScope: null }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: { connectedScope: unknown };
    };
    expect(body.chat.connectedScope).toBeUndefined();
  });

  it("clears grounded context indexes when connectedScope is patched to null", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    openGroundedIndex(c.id);
    expect(groundedContextIndexRegistry.size()).toBe(1);
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScope: null }),
    });
    expect(res.status).toBe(200);
    expect(groundedContextIndexRegistry.size()).toBe(0);
  });

  it("clears grounded context indexes when connectedScope is replaced", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    openGroundedIndex(c.id);
    expect(groundedContextIndexRegistry.size()).toBe(1);
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: ["src/next"], connectedAtMs: 2 },
      }),
    });
    expect(res.status).toBe(200);
    expect(groundedContextIndexRegistry.size()).toBe(0);
  });

  it.each([
    {
      title: "rejects connectedScope with a traversal path",
      connectedScope: { kind: "files", relativePaths: ["../escape"], connectedAtMs: 1 },
    },
    {
      title: "rejects connectedScope with an absolute path",
      connectedScope: { kind: "files", relativePaths: ["/etc/passwd"], connectedAtMs: 1 },
    },
    {
      title: "rejects a non-integer connectedScope.connectedAtMs",
      connectedScope: { kind: "files", relativePaths: ["src/x"], connectedAtMs: 1.5 },
    },
  ])("$title", async ({ connectedScope }) => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScope }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects connectedScope for a missing path with a safe error", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: ["src/missing.ts"], connectedAtMs: 1 },
      }),
    });
    expect(res.status).toBe(400);
    const bodyText = await res.text();
    expect(bodyText).not.toContain("src/missing.ts");
    expect(bodyText).toContain("Connected scope path is not accessible");
  });

  it("rejects connectedScope for a deny-listed path without exposing the path", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: [".env"], connectedAtMs: 1 },
      }),
    });
    expect(res.status).toBe(400);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(".env");
    expect(bodyText).toContain("safe read surface");
  });

  it("rejects connectedScope when a symlink resolves to a deny-listed path", async () => {
    symlinkSync(join(projDir, ".env"), join(projDir, "src", "env-link"));
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: ["src/env-link"], connectedAtMs: 1 },
      }),
    });
    expect(res.status).toBe(400);
    const bodyText = await res.text();
    expect(bodyText).not.toContain("env-link");
    expect(bodyText).not.toContain(".env");
    expect(bodyText).toContain("safe read surface");
  });

  it("rejects connectedScope for secret-shaped path metadata", async () => {
    const secretShapedName = `sk-${"a".repeat(20)}`;
    writeFileSync(join(projDir, secretShapedName), "not a real token\n");
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: [secretShapedName], connectedAtMs: 1 },
      }),
    });
    expect(res.status).toBe(400);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(secretShapedName);
    expect(bodyText).toContain("credential-shaped metadata");
  });

  it("rejects an empty connectedScope.relativePaths array", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: [], connectedAtMs: 1 },
      }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects connectedScope.relativePaths exceeding the 50-entry cap", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const tooMany = Array.from({ length: 51 }, (_, i) => `src/f${String(i)}.ts`);
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScope: { kind: "files", relativePaths: tooMany, connectedAtMs: 1 },
      }),
    });
    expect(res.status).toBe(400);
  });

  // Epic #532 — multi-source connectedScopes list: each source is validated through the same
  // realpath + deny-list + redaction access gate as the single field.
  it("sets a valid 2-source connectedScopes list (each in its own external root)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const alpha = join(tmp, "alpha");
    const beta = join(tmp, "beta");
    mkdirSync(join(alpha, "docs"), { recursive: true });
    mkdirSync(beta, { recursive: true });
    writeFileSync(join(beta, "offer.md"), "offer body\n");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScopes: [
          { kind: "directory", relativePaths: ["docs"], connectedAtMs: 10, root: alpha },
          { kind: "files", relativePaths: ["offer.md"], connectedAtMs: 11, root: beta },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: {
        connectedScopes: { kind: string; relativePaths: string[]; root?: string }[];
        connectedScope: { kind: string } | undefined;
      };
    };
    expect(body.chat.connectedScopes).toHaveLength(2);
    expect(body.chat.connectedScopes[0]?.root).toBe(realpathSync(alpha));
    expect(body.chat.connectedScopes[1]?.root).toBe(realpathSync(beta));
    // Back-compat single field reflects the first source.
    expect(body.chat.connectedScope?.kind).toBe("directory");
  });

  // With two connected folders gone, neither could be disconnected: each removal re-checked the
  // other, and a Files window bound to one could not be closed.
  it("disconnects one folder while another connected folder is gone", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const roots = [join(tmp, "gone-a"), join(tmp, "gone-b")];
    for (const root of roots) mkdirSync(root);
    const patch = (connectedScopes: readonly ChatConnectedScope[]): Promise<Response> =>
      browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({ connectedScopes }),
      });
    const bound = await patch(
      roots.map((root, index) => ({
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: index + 1,
        root,
      })),
    );
    const held = ((await bound.json()) as { chat: { connectedScopes: ChatConnectedScope[] } }).chat
      .connectedScopes;
    for (const root of roots) rmSync(root, { recursive: true });
    const [first, second] = held as [ChatConnectedScope, ChatConnectedScope];

    // Anything but a pure removal still checks every folder.
    expect((await patch([{ ...second, connectedAtMs: 9 }])).status).toBe(400);
    expect((await patch([second, first])).status).toBe(400);

    const res = await patch([second]);
    expect(res.status).toBe(200);
    expect(store.findChatById(c.id)?.connectedScopes).toEqual([second]);
  });

  it("canonicalizes a symlinked connectedScopes root before persistence", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const realRoot = join(tmp, "real-docs-root");
    const linkedRoot = join(tmp, "linked-docs-root");
    mkdirSync(join(realRoot, "docs"), { recursive: true });
    symlinkSync(realRoot, linkedRoot, "dir");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScopes: [
          { kind: "directory", relativePaths: ["docs"], connectedAtMs: 12, root: linkedRoot },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: {
        connectedScopes: { root?: string }[];
        connectedScope: { root?: string } | undefined;
      };
    };
    expect(body.chat.connectedScopes[0]?.root).toBe(realpathSync(realRoot));
    expect(body.chat.connectedScope?.root).toBe(realpathSync(realRoot));
  });

  it("deduplicates canonical folder aliases across repeated persisted PATCHes", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const firstRoot = join(tmp, "alias-proof-root");
    const linkedRoot = join(tmp, "alias-proof-link");
    const otherRoot = join(tmp, "alias-proof-other");
    mkdirSync(join(firstRoot, "docs"), { recursive: true });
    mkdirSync(otherRoot);
    symlinkSync(firstRoot, linkedRoot, "dir");
    const canonical = realpathSync(firstRoot);
    let retained: ChatConnectedScope[] = [
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 1, root: canonical },
      { kind: "workspace-root", relativePaths: [], connectedAtMs: 2, root: otherRoot },
      { kind: "directory", relativePaths: ["docs"], connectedAtMs: 3, root: canonical },
    ];
    for (const [connectedAtMs, root] of [
      [4, linkedRoot],
      [5, firstRoot],
    ] as const) {
      const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({
          connectedScopes: [
            ...retained,
            {
              kind: "workspace-root",
              relativePaths: [],
              connectedAtMs,
              root,
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { chat: { connectedScopes: ChatConnectedScope[] } };
      retained = body.chat.connectedScopes;
      expect(retained).toHaveLength(3);
      expect(retained[0]).toEqual({
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs,
        root: canonical,
      });
      expect(store.listChats(projDir).find((entry) => entry.id === c.id)?.connectedScopes).toEqual(
        retained,
      );
    }
    expect(retained[1]?.root).toBe(realpathSync(otherRoot));
    expect(retained[2]?.relativePaths).toEqual(["docs"]);
  });

  it.each(["rooted-first", "rootless-first"] as const)(
    "preserves rootless legacy scope identity when a matching rooted scope is %s",
    async (order) => {
      const project = store.createProject(realpathSync(projDir));
      const created = store.createChat(project.path, "legacy identities", "m");
      const rooted: ChatConnectedScope = {
        kind: "files",
        relativePaths: ["src/x"],
        connectedAtMs: 1,
        root: project.path,
      };
      const legacy: ChatConnectedScope = {
        kind: "files",
        relativePaths: ["src/x"],
        connectedAtMs: 2,
      };
      const scopes = order === "rooted-first" ? [rooted, legacy] : [legacy, rooted];
      const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(created.id)}`), {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({ connectedScopes: scopes }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { chat: { connectedScopes: ChatConnectedScope[] } };
      expect(body.chat.connectedScopes).toEqual(scopes);
      expect(store.findChatById(created.id)?.connectedScopes).toEqual(scopes);
    },
  );

  it("rejects a connectedScopes list whose entry has a deny-listed root (.ssh)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const ok = join(tmp, "ok-src");
    const denied = join(tmp, ".ssh");
    mkdirSync(ok, { recursive: true });
    mkdirSync(denied, { recursive: true });
    writeFileSync(join(ok, "a.md"), "a\n");
    writeFileSync(join(denied, "id_rsa"), "key\n");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScopes: [
          { kind: "files", relativePaths: ["a.md"], connectedAtMs: 1, root: ok },
          { kind: "files", relativePaths: ["id_rsa"], connectedAtMs: 2, root: denied },
        ],
      }),
    });
    expect(res.status).toBe(400);
    const fetched = store.findChatById(c.id);
    // The denied source must not have partially persisted.
    expect(fetched?.connectedScopes ?? []).toHaveLength(0);
  });

  it("rejects a connectedScopes list exceeding MAX_CONNECTED_SOURCES (17 entries)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const tooMany = Array.from({ length: 17 }, (_unused, i) => ({
      kind: "files" as const,
      relativePaths: [`src/f${String(i)}`],
      connectedAtMs: 1,
    }));
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScopes: tooMany }),
    });
    expect(res.status).toBe(400);
  });

  it("clears all sources when connectedScopes is patched with null", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const alpha = join(tmp, "alpha-clear");
    mkdirSync(join(alpha, "docs"), { recursive: true });
    await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScopes: [
          { kind: "directory", relativePaths: ["docs"], connectedAtMs: 1, root: alpha },
        ],
      }),
    });
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScopes: null }),
    });
    expect(res.status).toBe(200);
    const fetched = store.findChatById(c.id);
    expect(fetched?.connectedScopes ?? []).toHaveLength(0);
    expect(fetched?.connectedScope).toBeUndefined();
  });

  // Epic #189 — multi-source localKnowledgeScopes (connectors). Shape validation first; a source the
  // update newly adds must also exist (#4371, see the dedicated suite); no filesystem roots involved.
  it("sets a valid 2-connector localKnowledgeScopes list (list + back-compat single)", async () => {
    const runtimeDir = join(tmp, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: runtimeDir }),
    });
    const alpha = createCapsule(
      knowledgeStore,
      testCapsuleInput({ id: "cap-alpha" as KnowledgeCapsuleId }),
    );
    createCapsuleSet(knowledgeStore, {
      id: "set-beta" as CapsuleSetId,
      displayName: "Beta",
      tags: [],
      capsuleIds: [alpha.id],
    });
    knowledgeStore.close();
    await restartWithDeps({ uiDbPath: join(runtimeDir, "keiko-ui.db") });
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        localKnowledgeScopes: [
          { kind: "capsule", capsuleId: "cap-alpha", connectedAtMs: 10 },
          { kind: "capsule-set", capsuleSetId: "set-beta", connectedAtMs: 11 },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: {
        localKnowledgeScopes: { kind: string }[];
        localKnowledgeScope: { kind: string } | undefined;
      };
    };
    expect(body.chat.localKnowledgeScopes).toHaveLength(2);
    expect(body.chat.localKnowledgeScopes[0]?.kind).toBe("capsule");
    expect(body.chat.localKnowledgeScopes[1]?.kind).toBe("capsule-set");
    expect(body.chat.localKnowledgeScope?.kind).toBe("capsule");
  });

  it("rejects a localKnowledgeScopes list exceeding MAX_LOCAL_KNOWLEDGE_SOURCES (17)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const tooMany = Array.from({ length: 17 }, (_unused, i) => ({
      kind: "capsule" as const,
      capsuleId: `cap-${String(i)}`,
      connectedAtMs: 1,
    }));
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ localKnowledgeScopes: tooMany }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a localKnowledgeScopes entry with an empty capsule id", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        localKnowledgeScopes: [{ kind: "capsule", capsuleId: "", connectedAtMs: 1 }],
      }),
    });
    expect(res.status).toBe(400);
    expect(store.findChatById(c.id)?.localKnowledgeScopes ?? []).toHaveLength(0);
  });

  it("clears all connectors when localKnowledgeScopes is patched with null", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    store.updateChat(c.id, {
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: "cap-x" as KnowledgeCapsuleId, connectedAtMs: 1 },
      ],
    });
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ localKnowledgeScopes: null }),
    });
    expect(res.status).toBe(200);
    const fetched = store.findChatById(c.id);
    expect(fetched?.localKnowledgeScopes ?? []).toHaveLength(0);
    expect(fetched?.localKnowledgeScope).toBeUndefined();
  });

  it("rejects a connectedScopes list with an empty-string root entry", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        connectedScopes: [{ kind: "files", relativePaths: ["a.md"], connectedAtMs: 1, root: "  " }],
      }),
    });
    expect(res.status).toBe(400);
  });

  // ─── Operator-configurable grounding limits ───────────────────────────────────
  it("rejects a connectedScopes list exceeding a custom-lowered maxConnectedSources (2)", async () => {
    // Inject a gateway config with grounding.maxConnectedSources = 2 so the runtime cap is 2.
    const lowCapConfig = {
      ...customModelConfig(CHAT_MODEL),
      grounding: { maxConnectedSources: 2 },
    };
    await restartWithDeps({ config: lowCapConfig });

    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const threeScopes = Array.from({ length: 3 }, (_unused, i) => ({
      kind: "files" as const,
      relativePaths: [`src/f${String(i)}`],
      connectedAtMs: 1,
    }));
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScopes: threeScopes }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    // Error message must reflect the configured number (2), not the constant 16.
    expect(body.error.message).toContain("2");
  });

  it("persists and round-trips a connectedScopes list allowed by a raised maxConnectedSources", async () => {
    const raisedCapConfig = {
      ...customModelConfig(CHAT_MODEL),
      grounding: { maxConnectedSources: 17 },
    };
    await restartWithDeps({ config: raisedCapConfig });

    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const scopes = Array.from({ length: 17 }, (_unused, i) => {
      const file = `src/f${String(i)}.ts`;
      writeFileSync(join(projDir, file), `export const f${String(i)} = ${String(i)};\n`);
      return { kind: "files" as const, relativePaths: [file], connectedAtMs: i + 1 };
    });
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScopes: scopes }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      chat: {
        connectedScopes: { kind: string; relativePaths: string[]; connectedAtMs: number }[];
      };
    };
    expect(body.chat.connectedScopes).toHaveLength(17);
    expect(store.findChatById(c.id)?.connectedScopes).toHaveLength(17);
  });

  it("missing-config uses default maxConnectedSources of 16 (rejects 17)", async () => {
    // Default config has maxConnectedSources = 16; 17 entries must be rejected.
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const seventeen = Array.from({ length: 17 }, (_unused, i) => ({
      kind: "files" as const,
      relativePaths: [`src/f${String(i)}`],
      connectedAtMs: 1,
    }));
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScopes: seventeen }),
    });
    expect(res.status).toBe(400);
  });

  it("over-ceiling grounding value is clamped (maxConnectedSources 9999 → 64)", async () => {
    // GROUNDING_LIMIT_CEILINGS.maxConnectedSources is 64; 9999 must be clamped to it.
    const overCeilConfig = {
      ...customModelConfig(CHAT_MODEL),
      grounding: { maxConnectedSources: 9999 },
    };
    await restartWithDeps({ config: overCeilConfig });

    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    // 65 entries > ceiling 64 → must be rejected (clamped to 64, not 9999).
    const tooMany = Array.from({ length: 65 }, (_unused, i) => ({
      kind: "files" as const,
      relativePaths: [`src/f${String(i)}`],
      connectedAtMs: 1,
    }));
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ connectedScopes: tooMany }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    // Error message must show the clamped ceiling (64), not the unclamped value.
    expect(body.error.message).toContain("64");
  });
});

async function scopeUpdatePair(): Promise<{ initial: Chat; updated: Chat }> {
  store.createProject(projDir);
  const initial = store.createChat(projDir, "Private title", "m");
  const patch = {
    expectedGroundingScopeIdentity: initial.groundingScopeIdentity,
    connectedScopes: [{ kind: "directory", relativePaths: ["src"], connectedAtMs: 1 }],
  };
  const ctx = (correlationId: string): RouteContext => ({
    ...directRouteContext(`/api/chats?id=${initial.id}`, JSON.stringify(patch)).ctx,
    correlationId,
  });
  expect((await handleUpdateChat(ctx("scope-applied-fixture"), deps())).status).toBe(200);
  expect((await handleUpdateChat(ctx("scope-conflict-fixture"), deps())).status).toBe(409);
  const updated = store.findChatById(initial.id);
  if (updated === undefined) throw new Error("Expected updated chat");
  return { initial, updated };
}

function expectScopeUpdateEvidence(
  events: readonly Readonly<Record<string, unknown>>[],
  initial: Chat,
  updated: Chat,
): void {
  expect(events).toHaveLength(2);
  const initialDigest = initial.groundingScopeIdentity?.slice("gsi-v1:".length);
  const updatedDigest = updated.groundingScopeIdentity?.slice("gsi-v1:".length);
  expect(events[0]).toMatchObject({
    correlationId: "scope-applied-fixture",
    outcome: "applied",
    expectedScopeDigest: initialDigest,
    actualScopeDigest: initialDigest,
    resultScopeDigest: updatedDigest,
    connectedSourceCount: 1,
    localKnowledgeSourceCount: 0,
    gitChangeSourceCount: 0,
  });
  expect(events[1]).toMatchObject({
    correlationId: "scope-conflict-fixture",
    outcome: "conflict",
    expectedScopeDigest: initialDigest,
    actualScopeDigest: updatedDigest,
    resultScopeDigest: updatedDigest,
    connectedSourceCount: 1,
  });
  const serialized = JSON.stringify(events);
  for (const privateValue of [initial.id, projDir, "Private title", "src"]) {
    expect(serialized).not.toContain(privateValue);
  }
}

describe("chat scope precondition review regressions", () => {
  it("reads the existing chat once while validating an accepted connected scope", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Private title", "m");
    const find = vi.spyOn(store, "findChatById");
    const result = await handleUpdateChat(
      directRouteContext(
        `/api/chats?id=${chat.id}`,
        JSON.stringify({
          expectedGroundingScopeIdentity: chat.groundingScopeIdentity,
          connectedScopes: [{ kind: "directory", relativePaths: ["src"], connectedAtMs: 1 }],
        }),
      ).ctx,
      deps(),
    );
    expect(result.status).toBe(200);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it("uses the shared parser rejection for malformed PATCH scope identities", async () => {
    const result = await handleUpdateChat(
      directRouteContext(
        "/api/chats?id=missing",
        JSON.stringify({
          expectedGroundingScopeIdentity: "invalid",
        }),
      ).ctx,
      deps(),
    );
    expect(result).toMatchObject({
      status: 400,
      body: {
        error: {
          code: "BAD_REQUEST",
          message: "expectedGroundingScopeIdentity must be a valid server-issued identity.",
        },
      },
    });
  });

  it.each([{ title: "Renamed" }, { status: "closed" }, {}])(
    "serializes and applies an explicit matching precondition to patch %j",
    async (patch) => {
      store.createProject(projDir);
      const chat = store.createChat(projDir, "Original", "m");
      const serializer = createChatTurnSerializer();
      const exclusive = vi.spyOn(serializer, "runExclusive");
      const result = await handleUpdateChat(
        directRouteContext(
          `/api/chats?id=${chat.id}`,
          JSON.stringify({
            ...patch,
            expectedGroundingScopeIdentity: chat.groundingScopeIdentity,
          }),
        ).ctx,
        deps({ chatTurnSerializer: serializer }),
      );
      expect(result.status).toBe(200);
      expect(exclusive).toHaveBeenCalledTimes(1);
      expect(store.findChatById(chat.id)).toMatchObject(patch);
      expect(store.findChatById(chat.id)).not.toHaveProperty("expectedGroundingScopeIdentity");
    },
  );

  it.each([{ title: "Renamed" }, { status: "closed" }, {}])(
    "rejects a stale explicit precondition for patch %j with request correlation",
    async (patch) => {
      store.createProject(projDir);
      const chat = store.createChat(projDir, "Original", "m");
      const current = store.updateChat(chat.id, {
        connectedScopes: [
          {
            kind: "directory",
            relativePaths: ["src"],
            connectedAtMs: 1,
          },
        ],
      });
      const ctx = directRouteContext(
        `/api/chats?id=${chat.id}`,
        JSON.stringify({
          ...patch,
          expectedGroundingScopeIdentity: chat.groundingScopeIdentity,
        }),
      ).ctx;
      const result = await handleUpdateChat(
        { ...ctx, correlationId: "scope-conflict-fixture" },
        deps(),
      );
      expect(result).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "GROUNDING_SCOPE_CHANGED",
            correlationId: "scope-conflict-fixture",
          },
        },
      });
      expect(store.findChatById(chat.id)).toEqual(current);
    },
  );

  it("returns 404 when a precondition names a missing chat", async () => {
    const result = await handleUpdateChat(
      directRouteContext(
        "/api/chats?id=missing",
        JSON.stringify({
          expectedGroundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
        }),
      ).ctx,
      deps(),
    );
    expect(result).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
  });

  it("records accepted and conflicting source identities without user content", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const { initial, updated } = await scopeUpdatePair();
      const events = sink.events
        .filter((event) => event.op === "chat.scope.update")
        .map((event) => ({ correlationId: event.correlationId, ...event.extra }));
      expectScopeUpdateEvidence(events, initial, updated);
    } finally {
      resetServerLogger();
    }
  });

  it("records an unconditional scope patch with the sanctioned correlation fallback", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Private title", "m");
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const result = await handleUpdateChat(
        directRouteContext(`/api/chats?id=${chat.id}`, JSON.stringify({ connectedScopes: null }))
          .ctx,
        deps(),
      );
      expect(result.status).toBe(200);
      const events = sink.events.filter((event) => event.op === "chat.scope.update");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        correlationId: UNKNOWN_CORRELATION_ID,
        extra: {
          outcome: "applied",
          connectedSourceCount: 0,
        },
      });
      expect(events[0]?.extra).not.toHaveProperty("expectedScopeDigest");
    } finally {
      resetServerLogger();
    }
  });

  it("persists registered scope update outcomes with full identity and correlation", async () => {
    const sink = createFileServerLogSink(tmp, { level: "debug" });
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const { initial, updated } = await scopeUpdatePair();
      sink.close?.();
      const lines = readPersistedActivityLog(tmp)
        .split("\n")
        .filter(Boolean)
        .filter((line) => (JSON.parse(line) as Record<string, unknown>).op === "chat.scope.update")
        .map((line) => expectActivityLogProof("chat.scope.update.outcome", line));
      expectScopeUpdateEvidence(lines, initial, updated);
    } finally {
      sink.close?.();
      resetServerLogger();
    }
  });
});

// A scope update that names a Knowledge Pod (or Pod Set) which does not exist, or is being deleted,
// is refused before any state changes, with a closed reason and a readable message (#4371). A bound
// source that stays in the patch is never re-judged, so a vanished pod cannot lock the rest of the
// scope: only a source the update newly adds is checked.
describe("PATCH /api/chats refuses an unavailable Knowledge Pod (#4371)", () => {
  function chatWithKnowledgeStore(
    setup: (knowledgeStore: ReturnType<typeof openKnowledgeStore>) => void = () => undefined,
  ): { readonly chatId: string; readonly handlerDeps: UiHandlerDeps } {
    const runtimeDir = join(tmp, "runtime");
    mkdirSync(runtimeDir, { recursive: true });
    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: runtimeDir }),
    });
    setup(knowledgeStore);
    knowledgeStore.close();
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Private title", "m");
    return {
      chatId: chat.id,
      handlerDeps: deps({ uiDbPath: join(runtimeDir, "keiko-ui.db") }),
    };
  }

  function patch(
    chatId: string,
    body: Record<string, unknown>,
    handlerDeps: UiHandlerDeps,
  ): ReturnType<typeof handleUpdateChat> {
    return handleUpdateChat(
      directRouteContext(`/api/chats?id=${chatId}`, JSON.stringify(body)).ctx,
      handlerDeps,
    );
  }

  it.each([
    {
      name: "a Knowledge Pod that no longer exists",
      scope: { kind: "capsule", capsuleId: "cap-gone", connectedAtMs: 1 },
      reason: "knowledge-pod-missing",
      message: "The selected Knowledge Pod no longer exists.",
    },
    {
      name: "a Knowledge Pod Set that no longer exists",
      scope: { kind: "capsule-set", capsuleSetId: "set-gone", connectedAtMs: 1 },
      reason: "knowledge-pod-set-missing",
      message: "The selected Knowledge Pod Set no longer exists.",
    },
  ])("refuses $name and leaves the scope as it was", async ({ scope, reason, message }) => {
    const { chatId, handlerDeps } = chatWithKnowledgeStore();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const result = await patch(chatId, { localKnowledgeScopes: [scope] }, handlerDeps);

      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "KNOWLEDGE_POD_UNAVAILABLE", message } },
      });
      expect(store.findChatById(chatId)?.localKnowledgeScopes ?? []).toHaveLength(0);
      const events = sink.events.filter((event) => event.op === "chat.scope.update");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        extra: { outcome: "denied", refusalReason: reason, localKnowledgeSourceCount: 0 },
      });
      expect(JSON.stringify(events)).not.toContain("cap-gone");
    } finally {
      resetServerLogger();
    }
  });

  it("refuses a Knowledge Pod that is being deleted", async () => {
    const { chatId, handlerDeps } = chatWithKnowledgeStore((knowledgeStore) => {
      const capsule = createCapsule(
        knowledgeStore,
        testCapsuleInput({ id: "cap-deleting" as KnowledgeCapsuleId }),
      );
      updateCapsuleState(knowledgeStore, capsule.id, "deleting");
    });

    const result = await patch(
      chatId,
      { localKnowledgeScope: { kind: "capsule", capsuleId: "cap-deleting", connectedAtMs: 1 } },
      handlerDeps,
    );

    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "KNOWLEDGE_POD_UNAVAILABLE" } },
    });
    expect(store.findChatById(chatId)?.localKnowledgeScope).toBeUndefined();
  });

  it("accepts an existing Knowledge Pod and an existing Knowledge Pod Set", async () => {
    const { chatId, handlerDeps } = chatWithKnowledgeStore((knowledgeStore) => {
      const capsule = createCapsule(
        knowledgeStore,
        testCapsuleInput({ id: "cap-here" as KnowledgeCapsuleId }),
      );
      createCapsuleSet(knowledgeStore, {
        id: "set-here" as CapsuleSetId,
        displayName: "Set",
        tags: [],
        capsuleIds: [capsule.id],
      });
    });

    const result = await patch(
      chatId,
      {
        localKnowledgeScopes: [
          { kind: "capsule", capsuleId: "cap-here", connectedAtMs: 1 },
          { kind: "capsule-set", capsuleSetId: "set-here", connectedAtMs: 2 },
        ],
      },
      handlerDeps,
    );

    expect(result.status).toBe(200);
    expect(store.findChatById(chatId)?.localKnowledgeScopes).toHaveLength(2);
  });

  it("does not re-judge a bound source that stays in the patch, and still adds a live one", async () => {
    const { chatId, handlerDeps } = chatWithKnowledgeStore((knowledgeStore) => {
      createCapsule(knowledgeStore, testCapsuleInput({ id: "cap-live" as KnowledgeCapsuleId }));
    });
    // Bound before its pod vanished: the store layer takes any shape-valid scope.
    store.updateChat(chatId, {
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: "cap-vanished" as KnowledgeCapsuleId, connectedAtMs: 1 },
      ],
    });

    const result = await patch(
      chatId,
      {
        localKnowledgeScopes: [
          { kind: "capsule", capsuleId: "cap-vanished", connectedAtMs: 1 },
          { kind: "capsule", capsuleId: "cap-live", connectedAtMs: 2 },
        ],
      },
      handlerDeps,
    );

    expect(result.status).toBe(200);
    expect(store.findChatById(chatId)?.localKnowledgeScopes).toHaveLength(2);
  });

  it("lets the person clear the scope even when its pod vanished", async () => {
    const { chatId, handlerDeps } = chatWithKnowledgeStore();
    store.updateChat(chatId, {
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: "cap-vanished" as KnowledgeCapsuleId, connectedAtMs: 1 },
      ],
    });

    const result = await patch(chatId, { localKnowledgeScopes: null }, handlerDeps);

    expect(result.status).toBe(200);
    expect(store.findChatById(chatId)?.localKnowledgeScopes ?? []).toHaveLength(0);
  });

  it("refuses a newly added source when the Knowledge Pod store cannot be read", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Private title", "m");

    const result = await patch(
      chat.id,
      { localKnowledgeScope: { kind: "capsule", capsuleId: "cap-any", connectedAtMs: 1 } },
      deps({ uiDbPath: undefined }),
    );

    expect(result).toMatchObject({
      status: 503,
      body: { error: { code: "KNOWLEDGE_STORE_UNAVAILABLE" } },
    });
    expect(store.findChatById(chat.id)?.localKnowledgeScope).toBeUndefined();
  });
});

describe("GET chats by ID review regressions", () => {
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "projects the actual %s ceiling without changing the retained mode selection",
    (ceiling) => {
      store.createProject(projDir);
      const chat = store.createChat(projDir, "Selected mode", "m");
      const selected = store.updateChat(chat.id, { toolMode: "autonomous-delivery" });
      const result = handleListChats(
        directRouteContext(`/api/chats?projectPath=${encodeURIComponent(projDir)}&id=${chat.id}`)
          .ctx,
        deps({ autonomousDeliveryDeploymentCeiling: ceiling }),
      );
      expect(result).toEqual({
        status: 200,
        body: { chats: [{ ...selected, toolModeCeiling: ceiling, effectiveToolMode: ceiling }] },
      });
      expect(store.listChats(projDir).find((item) => item.id === chat.id)).toEqual(selected);
    },
  );

  it.each(["id=", "id=known&limit=invalid", "id=known&limit=0", "id=known&limit=201"])(
    "validates all supplied query fields for %s",
    (query) => {
      const result = handleListChats(
        directRouteContext(`/api/chats?projectPath=${encodeURIComponent(projDir)}&${query}`).ctx,
        deps(),
      );
      expect(result).toMatchObject({ status: 400, body: { error: { code: "INVALID_REQUEST" } } });
    },
  );

  it("does not expose a Coding History chat through the ordinary ID lookup", () => {
    const history = store.codingHistory;
    if (history === undefined) throw new Error("Expected the production coding history store");
    const coding = history.create({
      projectPath: projDir,
      title: "Private coding task",
      modelId: "m",
      workspaceId: "ws_fixture",
      taskId: "task_fixture",
      branch: "test/fixture",
      operatorDigest: "a".repeat(64),
    });
    const ordinary = store.createChat(projDir, "Ordinary", "m");
    const lookup = (id: string): unknown =>
      handleListChats(
        directRouteContext(`/api/chats?projectPath=${encodeURIComponent(projDir)}&id=${id}`).ctx,
        deps(),
      );
    expect(history.get(coding.id)).toBeDefined();
    expect(lookup(coding.id)).toEqual({ status: 200, body: { chats: [] } });
    expect(lookup(ordinary.id)).toEqual({
      status: 200,
      body: {
        chats: [
          { ...ordinary, toolModeCeiling: "governed-assist", effectiveToolMode: "governed-assist" },
        ],
      },
    });
  });
});

// ─── Route 20: DELETE /api/chats ─────────────────────────────────────────────
describe("DELETE /api/chats", () => {
  it("fails closed when irreversible confirmation is missing or targets another chat", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const missing = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
      body: "{}",
    });
    const mismatched = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(chat.id)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        confirmation: { chatId: "different-chat", irreversible: true },
      }),
    });

    expect(missing.status).toBe(400);
    expect(mismatched.status).toBe(400);
    expect(store.findChatById(chat.id)).toBeDefined();
  });

  it("cancels a queued deletion when the unfinished response closes", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const serializer = createChatTurnSerializer();
    const predecessorStarted = deferred<undefined>();
    const releasePredecessor = deferred<undefined>();
    const predecessor = serializer.runExclusive(chat.id, new AbortController().signal, async () => {
      predecessorStarted.resolve(undefined);
      await releasePredecessor.promise;
    });
    await predecessorStarted.promise;
    const observedSignal = deferred<AbortSignal>();
    const fixture = directRouteContext(
      `/api/chats?id=${encodeURIComponent(chat.id)}`,
      JSON.stringify({
        projectPath: projDir,
        confirmation: { chatId: chat.id, irreversible: true },
      }),
    );
    const outcome = handleDeleteChat(
      fixture.ctx,
      deps({ chatTurnSerializer: observeSerializedSignal(serializer, observedSignal) }),
    );
    const signal = await observedSignal.promise;

    fixture.res.emit("close");
    const requestWasCancelled = signal.aborted;
    releasePredecessor.resolve(undefined);
    await predecessor;
    const result = await outcome;

    expect(requestWasCancelled).toBe(true);
    expect(result.status).toBe(499);
    expect(store.findChatById(chat.id)).toBeDefined();
    expect(fixture.req.listenerCount("aborted")).toBe(0);
    expect(fixture.res.listenerCount("close")).toBe(0);
  });

  it("deletes a chat, cascades to messages", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    store.createMessage({
      chatId: c.id,
      role: "user",
      content: "hi",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        confirmation: { chatId: c.id, irreversible: true },
      }),
    });
    expect(res.status).toBe(204);
    expect(store.listChats(projDir)).toHaveLength(0);
    expect(store.listMessages(c.id)).toHaveLength(0);
  });

  it("keeps the chat intact when encrypted attachment purge fails", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const fixture = directRouteContext(
      `/api/chats?id=${encodeURIComponent(chat.id)}`,
      JSON.stringify({
        projectPath: projDir,
        confirmation: { chatId: chat.id, irreversible: true },
      }),
    );
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat: (): never => {
        throw new Error("sealed store unavailable");
      },
      stageDeleteForChats: (): never => {
        throw new Error("not used");
      },
    };

    await expect(
      handleDeleteChat(fixture.ctx, deps({ conversationAttachmentStore: attachmentStore })),
    ).rejects.toThrow("sealed store unavailable");
    expect(store.findChatById(chat.id)).toBeDefined();
  });

  it("deletes a chat whose vault holds a record it cannot read, and counts that record", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const fixture = directRouteContext(
      `/api/chats?id=${encodeURIComponent(chat.id)}`,
      JSON.stringify({
        projectPath: projDir,
        confirmation: { chatId: chat.id, irreversible: true },
      }),
    );
    const deleteForChat = vi.fn(() => ({ unreadable: 2 }));
    const attachmentStore = {
      put: (): never => {
        throw new Error("not used");
      },
      resolve: (): never => {
        throw new Error("not used");
      },
      markDelivered: (): void => undefined,
      purgeExpired: (): { nextExpiryAt?: number } => ({}),
      deleteBound: (): void => undefined,
      deleteForChat,
      stageDeleteForChats: (): never => {
        throw new Error("not used");
      },
    };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const correlationId = "5f0d6c1e-7a52-4c1b-9b0e-0d6f2b1c4e11";
      const result = await handleDeleteChat(
        { ...fixture.ctx, correlationId },
        deps({ conversationAttachmentStore: attachmentStore }),
      );
      expect(result).toMatchObject({ status: 204 });
      const event = sink.events.find((entry) => entry.op === "chat.deletion");
      if (event === undefined) throw new Error("expected a chat.deletion line");
      expect(
        expectActivityLogProof("chat.deletion.outcome", formatActivityLogProofLine(event)),
      ).toMatchObject({ attachmentsUnreadable: 2, completeness: "complete" });
      expect(event.correlationId).toBe(correlationId);
    } finally {
      resetServerLogger();
    }
    expect(deleteForChat).toHaveBeenCalledWith(projDir, chat.id);
    expect(store.findChatById(chat.id)).toBeUndefined();
  });

  it("clears grounded context indexes when a chat is deleted", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    openGroundedIndex(c.id);
    expect(groundedContextIndexRegistry.size()).toBe(1);
    const res = await browser.fetch(url(`/api/chats?id=${encodeURIComponent(c.id)}`), {
      method: "DELETE",
      headers: DELETE_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        confirmation: { chatId: c.id, irreversible: true },
      }),
    });
    expect(res.status).toBe(204);
    expect(groundedContextIndexRegistry.size()).toBe(0);
  });

  it("returns 404 for unknown id", async () => {
    const res = await browser.fetch(url("/api/chats?id=nope"), {
      method: "DELETE",
      headers: DELETE_HEADERS,
      body: JSON.stringify({
        projectPath: projDir,
        confirmation: { chatId: "nope", irreversible: true },
      }),
    });
    expect(res.status).toBe(404);
  });
});

// ─── Route 21: GET /api/chats/messages ───────────────────────────────────────
describe("GET /api/chats/messages", () => {
  it("restores an exact assistant outside the history page only through the paired project and Chat scope", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "With a handoff", "m");
    const anotherChat = store.createChat(projDir, "Other Chat", "m");
    const message = (
      chatId: string,
      role: "assistant" | "user",
      content: string,
      timestamp: number,
    ): ReturnType<UiStore["createMessage"]> =>
      store.createMessage({
        chatId,
        role,
        content,
        timestamp,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
    const earlierUser = message(chat.id, "user", "Earlier turn", 0);
    const user = message(chat.id, "user", "Unrelated user content stays in Chat", 1);
    const source = message(chat.id, "assistant", "A".repeat(65_537), 2);
    const newer = message(chat.id, "assistant", "Newer reply", 3);
    const foreign = message(anotherChat.id, "assistant", "Different Chat", 4);
    const exact = (messageId: string, projectPath = projDir): string => {
      const query = new URLSearchParams({ chatId: chat.id, projectPath, messageId, limit: "1" });
      return url(`/api/chats/messages?${query.toString()}`);
    };
    const full = new URL(exact(source.id));
    full.searchParams.delete("messageId");
    const listed = await browser.fetch(full);
    expect(await listed.json()).toMatchObject({ messages: [{ id: newer.id }] });
    const requested = new URL(exact(source.id));
    requested.searchParams.set("turnUserMessageId", user.id);
    const recovered = await browser.fetch(requested);
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("Cache-Control")).toBe("no-store");
    const response: unknown = await recovered.json();
    expect(response).toMatchObject({
      messages: [{ id: source.id, content: source.content }],
      handoffTurn: {},
    });
    const cut = { reason: "length", answer: "3:0000000a" } as const;
    store.updateChatToolTranscript(user.id, { kind: "answer-cut", cut }, "cut");
    expect(await (await browser.fetch(requested)).json()).toMatchObject({
      handoffTurn: { cutAnswers: [cut] },
    });
    expect(JSON.stringify(response)).not.toContain(user.content);
    requested.searchParams.set("turnUserMessageId", earlierUser.id);
    expect((await browser.fetch(requested)).status).toBe(404);

    expect((await browser.fetch(exact(foreign.id))).status).toBe(404);
    expect((await browser.fetch(exact(user.id))).status).toBe(404);
    expect((await browser.fetch(exact(source.id, join(projDir, "different")))).status).toBe(404);
    expect((await fetch(exact(source.id))).status).toBe(401);
  });

  // #4885: the question holds the record that its answer was cut.
  it("brings the question along when a page would start on a cut answer", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Paged", "m");
    const [, question, answer] = ["Earlier", "Count.", "one, two"].map((content, index) =>
      store.createMessage({
        chatId: chat.id,
        role: index === 2 ? "assistant" : "user",
        content,
        timestamp: index + 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      }),
    );
    const query = new URLSearchParams({ chatId: chat.id, projectPath: projDir, limit: "1" });
    const page = async (): Promise<unknown> =>
      (await browser.fetch(url(`/api/chats/messages?${query.toString()}`))).json();
    expect(await page()).toMatchObject({ messages: [{ id: answer?.id }] });
    const cut = { reason: "length", answer: chatTurnEndAnswerFingerprint("one, two") } as const;
    store.updateChatToolTranscript(question?.id ?? "", { kind: "answer-cut", cut }, "cut");
    expect(await page()).toMatchObject({
      messages: [{ id: question?.id }, { id: answer?.id }],
      earlierCursor: question?.id,
    });
  });

  type Row = readonly ["user" | "assistant" | "system", string];

  // A chat with `rows`, its `question`th row recording `cut` as cut, read with a page of `limit`.
  async function cutPage(
    rows: readonly Row[],
    question: number,
    cut: string,
    limit: number,
    other?: readonly [number, string],
  ): Promise<{ ids: readonly string[]; body: MessagesResponse }> {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "Paged", "m");
    const ids = rows.map(([role, content], index) => {
      const row = { chatId: chat.id, role, content, timestamp: index + 1 };
      return store.createMessage({
        ...row,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      }).id;
    });
    const records: readonly (readonly [number, string])[] = [[question, cut]];
    for (const [asked, answer] of other === undefined ? records : [...records, other]) {
      const record = { reason: "length", answer: chatTurnEndAnswerFingerprint(answer) } as const;
      store.updateChatToolTranscript(ids[asked] ?? "", { kind: "answer-cut", cut: record }, "cut");
    }
    const query = new URLSearchParams({
      chatId: chat.id,
      projectPath: projDir,
      limit: String(limit),
    });
    const response = await browser.fetch(url(`/api/chats/messages?${query.toString()}`));
    return { ids, body: (await response.json()) as MessagesResponse };
  }

  it.each<[string, readonly Row[], number, number]>([
    [
      "a run summary stands between them",
      [
        ["user", "Before"],
        ["user", "Count."],
        ["system", "Run done."],
        ["assistant", "one, two"],
      ],
      1,
      1,
    ],
    [
      "another turn overlaps",
      [
        ["user", "Before"],
        ["user", "Count."],
        ["user", "Also."],
        ["assistant", "one, two"],
      ],
      1,
      1,
    ],
  ])("reaches back to the question of a cut answer when %s", async (_case, rows, asked, limit) => {
    const { ids, body } = await cutPage(rows, asked, "one, two", limit);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(asked));
    expect(body.earlierCursor).toBe(ids[asked]);
  });

  it("brings the question of an answer that the page only takes in on the way back", async () => {
    const rows: readonly Row[] = [
      ["user", "Before"],
      ["user", "Count."],
      ["user", "Name them."],
      ["assistant", "one, two"],
      ["assistant", "a, b"],
    ];
    const { ids, body } = await cutPage(rows, 2, "a, b", 1, [1, "one, two"]);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(1));
    expect(body.earlierCursor).toBe(ids[1]);
  });

  it("reaches back past many rows to the question of a cut answer", async () => {
    const rows: readonly Row[] = [
      ["user", "Before"],
      ["user", "Count."],
      ...Array.from({ length: 150 }, (): Row => ["system", "Run done."]),
      ["assistant", "one, two"],
    ];
    const { ids, body } = await cutPage(rows, 1, "one, two", 1);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(1));
  });

  it.each<[string, readonly Row[]]>([
    [
      "an old record names no shown answer",
      [
        ["user", "Count."],
        ["assistant", "gone"],
        ["user", "Again."],
        ["assistant", "one, two"],
      ],
    ],
    [
      "the answer's own question already holds its record",
      [
        ["user", "Count."],
        ["assistant", "one, two"],
        ["user", "Again."],
        ["assistant", "one, two"],
      ],
    ],
  ])("does not reach further back when %s", async (_case, rows) => {
    const own: readonly [number, string] | undefined =
      rows[1]?.[1] === "one, two" ? [2, "one, two"] : undefined;
    const { ids, body } = await cutPage(rows, 0, own === undefined ? "never" : "one, two", 2, own);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(2));
    expect(body.earlierCursor).toBe(ids[2]);
  });

  const cutAsk: Row = ["user", "Count."];
  const same: Row = ["assistant", "one, two"];

  it("reaches back to the nearest question that records a shown answer", async () => {
    const rows: readonly Row[] = [["user", "Before"], cutAsk, same, cutAsk, same];
    const { ids, body } = await cutPage(rows, 1, "one, two", 1, [3, "one, two"]);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(3));
  });

  it("does not let a later question name an earlier answer of the page", async () => {
    const rows: readonly Row[] = [["user", "Before"], cutAsk, same, cutAsk];
    const { ids, body } = await cutPage(rows, 1, "one, two", 2, [3, "one, two"]);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(1));
  });

  it("counts a regenerated answer's current text once", async () => {
    const list = store.listMessagePage.bind(store);
    vi.spyOn(store, "listMessagePage").mockImplementation((chatId, limit, before) => {
      const page = list(chatId, limit, before);
      const messages = page?.messages.map((message) => ({
        ...message,
        ...(message.role === "assistant"
          ? { responseVersions: [{ content: message.content } as never] }
          : {}),
      }));
      return page === undefined || messages === undefined ? page : { ...page, messages };
    });
    const rows: readonly Row[] = [["user", "Before"], cutAsk, cutAsk, same];
    const { ids, body } = await cutPage(rows, 1, "one, two", 1, [2, "one, two"]);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(2));
  });

  // Once no shown answer is left to name, nothing further back is read.
  it("stops the way back when a record has named the last answer that has one", async () => {
    const list = vi.spyOn(store, "listMessagePage");
    const rows: readonly Row[] = [
      ["user", "Before"],
      ...Array.from({ length: 150 }, (): Row => ["system", "Run done."]),
      cutAsk,
      same,
      same,
    ];
    const { ids, body } = await cutPage(rows, 151, "one, two", 2);
    expect(body.messages.map((message) => message.id)).toEqual(ids.slice(151));
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("offers no earlier page when the question it brings is the chat's first row", async () => {
    const rows: readonly Row[] = [
      ["user", "Count."],
      ["assistant", "one, two"],
    ];
    const { ids, body } = await cutPage(rows, 0, "one, two", 1);
    expect(body.messages.map((message) => message.id)).toEqual(ids);
    expect(body).not.toHaveProperty("earlierCursor");
  });

  it("brings the question along when an earlier version of the answer was cut", async () => {
    const list = store.listMessagePage.bind(store);
    vi.spyOn(store, "listMessagePage").mockImplementation((chatId, limit, before) => {
      const page = list(chatId, limit, before);
      if (page === undefined || before !== undefined) return page;
      const messages = page.messages.map((message) => ({
        ...message,
        responseVersions: [{ content: "one, two" } as never],
      }));
      return { ...page, messages };
    });
    const rows: readonly Row[] = [
      ["user", "Count."],
      ["assistant", "one to ten"],
    ];
    const { ids, body } = await cutPage(rows, 0, "one, two", 1);
    expect(body.messages.map((message) => message.id)).toEqual(ids);
  });

  it("lists messages for a chat", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    store.createMessage({
      chatId: c.id,
      role: "user",
      content: "hello",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const res = await browser.fetch(
      url(
        `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}`,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: { content: string }[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.content).toBe("hello");
  });

  it("marks persisted local-knowledge answers stale when their capsule changed", async () => {
    const runtimeDir = join(tmp, "runtime");
    mkdirSync(runtimeDir);
    await restartWithDeps({ uiDbPath: join(runtimeDir, "keiko-ui.db") });

    const knowledgeStore = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: runtimeDir }),
    });
    const capsule = createCapsule(knowledgeStore, testCapsuleInput());
    Object.defineProperty(knowledgeStore._internal, "now", {
      value: (): number => capsule.updatedAt + 10,
      configurable: true,
    });
    updateCapsuleState(knowledgeStore, capsule.id, "indexing");
    knowledgeStore.close();

    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const user = store.createMessage({
      chatId: c.id,
      role: "user",
      content: "what changed?",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const assistant = store.createMessage({
      chatId: c.id,
      role: "assistant",
      content: "Answer [1].",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const answer: GroundedAnswer = {
      groundingKind: "local-knowledge",
      userMessageId: user.id,
      assistantMessageId: assistant.id,
      content: "Answer [1].",
      citations: [],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 1,
      noEvidence: false,
      contextPack: {
        kind: "local-knowledge",
        scopeKind: "capsule",
        scopeId: String(capsule.id),
        scopeLabel: capsule.displayName,
        capsuleCount: 1,
        sourceCount: 0,
        citationCount: 0,
        referenceBudget: 16,
        referencesUsed: 0,
        indexLifecycle: {
          schemaVersion: "local-knowledge-index-lifecycle-v1",
          capturedAt: capsule.updatedAt,
          capsules: [{ capsuleId: capsule.id, updatedAt: capsule.updatedAt }],
          stale: false,
        },
      },
    };
    store.attachGroundedAnswer(assistant.id, answer);

    const res = await browser.fetch(
      url(
        `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}`,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: {
        groundedAnswer?: Extract<GroundedAnswer, { readonly groundingKind: "local-knowledge" }>;
      }[];
    };

    expect(body.messages[1]?.groundedAnswer?.contextPack.indexLifecycle).toMatchObject({
      stale: true,
      staleCapsuleIds: [capsule.id],
    });
    expect(answer.contextPack.indexLifecycle?.stale).toBe(false);
  });

  // The UI polls this route every second or two while a buffered turn runs. Neither the vault key
  // nor the encrypted store may be touched again while the store file is unchanged, and a capsule
  // update must still show on the very next poll.
  it("resolves the store key and opens the store once across repeated unchanged polls", async () => {
    const runtimeDir = join(tmp, "poll-runtime");
    mkdirSync(runtimeDir);
    let keyResolutions = 0;
    const keyProvider = {
      providerId: "poll-test-provider",
      resolveKey: (): Uint8Array => {
        keyResolutions += 1;
        return new Uint8Array(32).fill(7);
      },
    };
    await restartWithDeps({
      uiDbPath: join(runtimeDir, "keiko-ui.db"),
      localKnowledgeKeyProvider: keyProvider,
    });
    const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: runtimeDir });
    const knowledgeStore = openKnowledgeStore({
      dbPath,
      protection: { mode: "encrypted-key-provider", keyProvider },
    });
    const capsule = createCapsule(knowledgeStore, testCapsuleInput());
    knowledgeStore.close();
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    seedGroundedLifecycleTurn(store, c.id, capsule.id);
    const poll = async (): Promise<number> =>
      (
        await browser.fetch(
          url(
            `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}`,
          ),
        )
      ).status;

    keyResolutions = 0;
    for (let i = 0; i < 6; i += 1) expect(await poll()).toBe(200);
    expect(keyResolutions).toBeLessThanOrEqual(1);

    keyResolutions = 0;
    const writer = openKnowledgeStore({
      dbPath,
      protection: { mode: "encrypted-key-provider", keyProvider },
    });
    updateCapsuleState(writer, capsule.id, "indexing");
    writer.close();
    const afterUpdate = keyResolutions;
    for (let i = 0; i < 4; i += 1) expect(await poll()).toBe(200);
    expect(keyResolutions - afterUpdate).toBeLessThanOrEqual(1);
  });

  // The projection opens the SAME knowledge database as the capsule handlers, so it can be the
  // call that first meets a corrupt file. `openKnowledgeStore` then renames it aside and returns a
  // fresh empty one — a correct fail-forward, and a DATA-LOSING one. Asserted through the line the
  // STORE writes, so removing `logSink` from this call site fails the test.
  it("records the knowledge-store quarantine the message projection triggers", async () => {
    const runtimeDir = join(tmp, "quarantine-runtime");
    mkdirSync(runtimeDir);
    await restartWithDeps({ uiDbPath: join(runtimeDir, "keiko-ui.db") });
    const capsuleId = "cap-quarantine" as KnowledgeCapsuleId;
    const knowledgeDbPath = resolveKnowledgeStorePath({ runtimeStateDir: runtimeDir });
    mkdirSync(dirname(knowledgeDbPath), { recursive: true });
    writeFileSync(knowledgeDbPath, "not a sqlite database - a truncated copy");

    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const assistantId = seedGroundedLifecycleTurn(store, c.id, capsuleId);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));

    try {
      const res = await browser.fetch(
        url(
          `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}`,
        ),
      );

      expect(res.status).toBe(200);
      expect(assistantId).not.toBe("");
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          level: "error",
          category: "diagnostic",
          op: "knowledge.store.quarantined",
        }),
      );
    } finally {
      resetServerLogger();
    }
  });

  it("filters legacy empty-response placeholders from persisted chat history", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    store.createMessage({
      chatId: c.id,
      role: "user",
      content: "hello",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    store.createMessage({
      chatId: c.id,
      role: "assistant",
      content: "The model returned an empty response.",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const res = await browser.fetch(
      url(
        `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}`,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: { content: string }[] };
    expect(body.messages.map((message) => message.content)).toEqual(["hello"]);
  });

  it("applies the limit query to the newest messages in chronological order", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    for (let i = 0; i < 3; i++) {
      store.createMessage({
        chatId: c.id,
        role: "user",
        content: `message-${String(i)}`,
        timestamp: i + 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
    }
    const res = await browser.fetch(
      url(
        `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}&limit=2`,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: { content: string }[] };
    expect(body.messages).toHaveLength(2);
    expect(body.messages.map((message) => message.content)).toEqual(["message-1", "message-2"]);
  });

  it("returns the newest default window including the latest completed canonical pair", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    store.createMessages(
      Array.from({ length: 200 }, (_unused, index) => ({
        chatId: chat.id,
        role: "system" as const,
        content: `history-${String(index)}`,
        timestamp: index + 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      })),
    );
    const identityContent = "canonical-final-voice-turn-v1";
    const admission = store.admitChatTurn(
      "final-voice-turn",
      {
        chatId: chat.id,
        role: "user",
        content: "latest final voice transcript",
        timestamp: 201,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      { identityContent },
    );
    expect(admission.kind).toBe("admitted");
    if (admission.kind !== "admitted") throw new Error("expected canonical admission");
    const assistant = store.createTurnAssistant(admission.userMessage.id, {
      chatId: chat.id,
      role: "assistant",
      content: "latest canonical assistant response",
      timestamp: 202,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(
      store.completeChatTurn(chat.id, "final-voice-turn", identityContent, assistant.id).kind,
    ).toBe("completed");
    expect(store.listMessages(chat.id)).toHaveLength(202);

    const res = await browser.fetch(
      url(
        `/api/chats/messages?chatId=${encodeURIComponent(chat.id)}&projectPath=${encodeURIComponent(projDir)}`,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: { id: string; role: string; content: string }[];
    };
    expect(body.messages).toHaveLength(200);
    expect(body.messages[0]?.content).toBe("history-2");
    expect(body.messages.some((message) => message.content === "history-0")).toBe(false);
    expect(body.messages.some((message) => message.content === "history-1")).toBe(false);
    expect(body.messages.at(-2)).toMatchObject({
      id: admission.userMessage.id,
      role: "user",
      content: "latest final voice transcript",
    });
    expect(body.messages.at(-1)).toMatchObject({
      id: assistant.id,
      role: "assistant",
      content: "latest canonical assistant response",
    });
  });

  it("returns 400 for an invalid message limit", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(
      url(
        `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}&limit=0`,
      ),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
    expect(body.error.message).toMatch(/limit/i);
  });

  it("returns 404 instead of leaking messages when chat belongs to another project", async () => {
    store.createProject(projDir);
    const otherDir = join(tmp, "other");
    mkdirSync(otherDir);
    store.createProject(otherDir);
    const c = store.createChat(otherDir, "t", "m");
    store.createMessage({
      chatId: c.id,
      role: "user",
      content: "other project",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const res = await browser.fetch(
      url(
        `/api/chats/messages?chatId=${encodeURIComponent(c.id)}&projectPath=${encodeURIComponent(projDir)}`,
      ),
    );
    expect(res.status).toBe(404);
  });

  it("returns 400 when chatId is missing", async () => {
    const res = await browser.fetch(url("/api/chats/messages"));
    expect(res.status).toBe(400);
  });
});

// ─── Route 22: POST /api/chats/messages ──────────────────────────────────────
describe("POST /api/chats/messages", () => {
  it("creates a message, returns 201, redacts shortResult", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "user",
        content: "hello",
        timestamp: 12345,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      message: { id: string; chatId: string; role: string };
    };
    expect(body.message.id).toBeTruthy();
    expect(body.message.chatId).toBe(c.id);
    expect(body.message.role).toBe("user");
  });

  it("returns 404 when chatId is unknown", async () => {
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: "nope",
        projectPath: projDir,
        role: "user",
        content: "x",
        timestamp: 1,
      }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 404 when chatId belongs to another project", async () => {
    store.createProject(projDir);
    const otherDir = join(tmp, "other-post");
    mkdirSync(otherDir);
    store.createProject(otherDir);
    const c = store.createChat(otherDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "user",
        content: "x",
        timestamp: 1,
      }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 invalid_request for empty content", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "user",
        content: "",
        timestamp: 1,
      }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 invalid_request for unknown role", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "root",
        content: "x",
        timestamp: 1,
      }),
    });
    expect(res.status).toBe(400);
  });

  it("accepts taskType on POST and persists it (#66)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "system",
        content: "Verify started",
        timestamp: 1,
        runId: "r-x",
        taskType: "verify",
        workflowStatus: "running",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { message: { taskType?: string } };
    expect(body.message.taskType).toBe("verify");
  });

  it("rejects run summary fields on non-system messages (#66)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "user",
        content: "Verify requested.",
        timestamp: 1,
        runId: "r-x",
        taskType: "verify",
        workflowStatus: "running",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects run summary fields without a runId (#66)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "system",
        content: "Verify started",
        timestamp: 1,
        taskType: "verify",
        workflowStatus: "running",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects an invalid taskType pattern (#66)", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        role: "system",
        content: "x",
        timestamp: 1,
        taskType: "BAD TYPE",
      }),
    });
    expect(res.status).toBe(400);
  });
});

// ─── Retired route: POST /api/chats/messages/run-summary-pair (KEIKO-0566, #3314) ──────────
// The route, its handler (`handleCreateRunSummaryPair`/`buildRunSummaryPair`), and the client
// wrapper were unreachable in production — no UI component called it — and it accepted
// caller-supplied timestamps with no relative-ordering check. Deleted rather than wired to a
// speculative new caller; see the accepted decision on issue #3314.
describe("POST /api/chats/messages/run-summary-pair (retired)", () => {
  it("is no longer exposed", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(url("/api/chats/messages/run-summary-pair"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        user: { content: "Verify requested.", timestamp: 1 },
        summary: {
          content: "Verify started",
          timestamp: 2,
          runId: "run-pair",
          taskType: "verify",
          workflowStatus: "running",
        },
      }),
    });
    expect(res.status).toBe(404);
    expect(store.listMessages(c.id)).toHaveLength(0);
  });
});

// ─── Retired route: POST /api/chats/runs ────────────────────────────────────
describe("POST /api/chats/runs", () => {
  it("is no longer exposed from the chat composer path", async () => {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", CHAT_MODEL);
    const res = await browser.fetch(url("/api/chats/runs"), {
      method: "POST",
      headers: POST_HEADERS,
      body: JSON.stringify({
        chatId: c.id,
        projectPath: projDir,
        run: {
          taskType: "verify",
          input: { workspaceRoot: projDir },
          modelId: CHAT_MODEL,
        },
        user: { content: "Verify requested.", timestamp: 1 },
        summary: { content: "Verify started", timestamp: 2 },
      }),
    });
    expect(res.status).toBe(404);
    expect(store.listMessages(c.id)).toHaveLength(0);
  });
});

// ─── Route 25: PATCH /api/chats/messages (issue #66) ────────────────────────
describe("PATCH /api/chats/messages", () => {
  function patchMessagesUrl(id: string, chatId: string): string {
    return url(
      `/api/chats/messages?id=${encodeURIComponent(id)}&chatId=${encodeURIComponent(chatId)}&projectPath=${encodeURIComponent(projDir)}`,
    );
  }

  function seedRunningMessage(): { id: string; chatId: string } {
    store.createProject(projDir);
    const c = store.createChat(projDir, "t", "m");
    const created = store.createMessage({
      chatId: c.id,
      role: "system",
      content: "Verify started",
      timestamp: 1,
      runId: "r-1",
      workflowId: undefined,
      workflowStatus: "running",
      shortResult: undefined,
      taskType: "verify",
    });
    return { id: created.id, chatId: c.id };
  }

  it("patches workflowStatus and shortResult and returns 200 with the updated row", async () => {
    const { id, chatId } = seedRunningMessage();
    const res = await browser.fetch(patchMessagesUrl(id, chatId), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({
        workflowStatus: "completed",
        shortResult: "Verification passed: 3 classifications.",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      message: { workflowStatus: string; shortResult: string; content: string };
    };
    expect(body.message.workflowStatus).toBe("completed");
    expect(body.message.shortResult).toBe("Verification passed: 3 classifications.");
    expect(body.message.content).toBe("Verify started");
  });

  it("accepts cancelled as a workflowStatus on PATCH", async () => {
    const { id, chatId } = seedRunningMessage();
    const res = await browser.fetch(patchMessagesUrl(id, chatId), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ workflowStatus: "cancelled" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { message: { workflowStatus: string } };
    expect(body.message.workflowStatus).toBe("cancelled");
  });

  it("returns 404 for an unknown message id", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const res = await browser.fetch(patchMessagesUrl("no-such-id", chat.id), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ workflowStatus: "failed" }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 404 when patching a non-run-summary message", async () => {
    store.createProject(projDir);
    const chat = store.createChat(projDir, "t", "m");
    const message = store.createMessage({
      chatId: chat.id,
      role: "user",
      content: "ordinary chat note",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const res = await browser.fetch(patchMessagesUrl(message.id, chat.id), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ workflowStatus: "completed" }),
    });
    expect(res.status).toBe(404);
  });

  it("returns 404 when patching a message through the wrong project path", async () => {
    const { id, chatId } = seedRunningMessage();
    const otherDir = join(tmp, "other-patch");
    mkdirSync(otherDir);
    store.createProject(otherDir);
    const res = await browser.fetch(
      url(
        `/api/chats/messages?id=${encodeURIComponent(id)}&chatId=${encodeURIComponent(chatId)}&projectPath=${encodeURIComponent(otherDir)}`,
      ),
      {
        method: "PATCH",
        headers: PATCH_HEADERS,
        body: JSON.stringify({ workflowStatus: "completed" }),
      },
    );
    expect(res.status).toBe(404);
  });

  it("returns 400 invalid_request for an empty patch body", async () => {
    const { id, chatId } = seedRunningMessage();
    const res = await browser.fetch(patchMessagesUrl(id, chatId), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 invalid_request for an invalid workflowStatus", async () => {
    const { id, chatId } = seedRunningMessage();
    const res = await browser.fetch(patchMessagesUrl(id, chatId), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ workflowStatus: "banana" }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 invalid_request when id query param is missing", async () => {
    const res = await browser.fetch(url(`/api/chats/messages`), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: JSON.stringify({ workflowStatus: "failed" }),
    });
    expect(res.status).toBe(400);
  });

  it("returns 413 payload_too_large for an oversized body", async () => {
    const { id, chatId } = seedRunningMessage();
    const padded = JSON.stringify({ shortResult: "x".repeat(300_000) });
    const res = await browser.fetch(patchMessagesUrl(id, chatId), {
      method: "PATCH",
      headers: PATCH_HEADERS,
      body: padded,
    });
    expect(res.status).toBe(413);
  });

  it("rejects PATCH without the CSRF guard header", async () => {
    const { id, chatId } = seedRunningMessage();
    const res = await browser.fetch(patchMessagesUrl(id, chatId), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowStatus: "failed" }),
    });
    expect(res.status).toBe(403);
  });
});

// ─── Cross-cutting ──────────────────────────────────────────────────────────
describe("cross-cutting", () => {
  it("applies SECURITY_HEADERS to all store routes", async () => {
    const res = await browser.fetch(url("/api/projects"));
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects state-changing requests without JSON content-type", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: { "X-Keiko-CSRF": "1" },
      body: "x",
    });
    expect(res.status).toBe(415);
  });

  it("rejects state-changing requests without the CSRF guard header", async () => {
    const res = await browser.fetch(url("/api/projects"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: projDir }),
    });
    expect(res.status).toBe(403);
  });

  it("returns 413 payload_too_large when the request body exceeds the cap", async () => {
    // MAX_STORE_BODY_BYTES is 256_000 (store-handlers.ts). Send 300 KB of padded JSON.
    const padded = JSON.stringify({ path: projDir, name: "x".repeat(300_000) });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const res = await browser.fetch(url("/api/projects"), {
        method: "POST",
        headers: { ...POST_HEADERS, "X-Keiko-Correlation-Id": "store-oversized-body-01" },
        body: padded,
      });
      expect(res.status).toBe(413);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      // The rejection line joins the request that answered 413, not the unknown correlation.
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          op: "http.request.body.rejected",
          correlationId: "store-oversized-body-01",
        }),
      );
    } finally {
      resetServerLogger();
    }
  });
});
