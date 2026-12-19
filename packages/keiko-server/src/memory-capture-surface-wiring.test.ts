// Issue #2550 reachability pin. The sibling `voice-passive-capture journey`
// (memory-capture-projection.journey.test.ts) proves everything DOWNSTREAM of the capture-surface
// parameter by handing `actionsForStoredTurn` the literal "voice" itself — a test-only seam. That
// leaves the decisive question unanswered: does anything in the product ever pass it? Before this
// pin both production call sites hardcoded "desktop" and no wire field could carry the origin, so
// every voice-originated capture was filed as desktop and the Journal could not tell them apart —
// while the journey test stayed green. These assertions drive the real post-commit chat side effects
// and therefore fail on that shape.
//
// Realtime Voice never routes its transcript through the control socket (voice-realtime.ts): a
// settled spoken final is answered by this same canonical chat pipeline, so the origin cannot be
// inferred server-side and must be declared on the request.
import { SALIENCE_ITEM_DEFAULTS } from "./test-support/salience-turn.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KnowledgeCapsuleId, NormalizedResponse } from "@oscharko-dev/keiko-contracts";
import type {
  ConversationId,
  MemoryReviewerId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import type {
  ChatGitChangeScope,
  ChatLocalKnowledgeScope,
  ConversationMemoryResultWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  createMemoryAuditDeleteCommitHandler,
  createMemoryAuditHandler,
} from "./memory-audit-handler.js";
import {
  buildCanonicalTurnMemoryResult,
  collectMemoryActions,
  parseMemoryRequest,
  runPostCommitCanonicalTurnMemorySideEffects,
  runPostCommitConversationMemorySideEffects,
  type SendDesktopChatRequest,
} from "./chat-handlers.js";
import { handleMemoryCaptureFromConversation } from "./memory-conv-handlers.js";
import { handleListMemories } from "./memory-handlers.js";
import {
  resolveConversationMemoryContext,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import type { RouteContext } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";
import { disposeMemoryLearningRuntime, memoryLearningRuntime } from "./memory-learning.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";

interface RecentCaptureWire {
  readonly outcome: "captured" | "proposed" | "auto-accepted" | "rejected";
  readonly provenance: { readonly initiatorSurface: string };
}

const temporaryDirectories: string[] = [];

// A plain Chat message: no workflow run is attached to it.
const NO_RUN = {
  runId: undefined,
  workflowId: undefined,
  workflowStatus: undefined,
  shortResult: undefined,
  taskType: undefined,
} as const;
const activeVaults: MemoryVaultStore[] = [];

afterEach(() => {
  for (const vault of activeVaults.splice(0)) vault.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fakeModel(content: string): ModelPort {
  return {
    call(request): Promise<NormalizedResponse> {
      return Promise.resolve({
        modelId: request.modelId,
        content,
        finishReason: "stop",
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "capture-surface-wiring",
          promptTokens: 4,
          completionTokens: 2,
          latencyMs: 1,
          costClass: "low",
        },
      });
    },
  };
}

function modelFact(body: string): string {
  return JSON.stringify([
    {
      ...SALIENCE_ITEM_DEFAULTS,
      about: "self",
      body,
      evidence: body,
      type: "fact",
      tags: ["surface"],
    },
  ]);
}

function context(): ConversationMemoryRuntimeContext {
  return {
    userId: "local-operator" as UserId,
    workspaceId: "workspace-a" as WorkspaceId,
    projectId: "project-a" as ProjectId,
    conversationId: "conversation-a" as ConversationId,
  };
}

function makeVault(
  evidenceStore: ReturnType<typeof createInMemoryEvidenceStore>,
): MemoryVaultStore {
  const memoryDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-capture-surface-"));
  temporaryDirectories.push(memoryDir);
  const redactString = (value: string): string => value;
  const postCommitAudit = createMemoryAuditHandler({ evidenceStore, redactString });
  const vault = createMemoryVault({
    memoryDir,
    redactString,
    onMemoryEvent: (event) => {
      if (event.kind !== "memory:deleted" && event.kind !== "memory:tombstoned") {
        postCommitAudit(event);
      }
    },
    onDeleteEventsBeforeCommit: createMemoryAuditDeleteCommitHandler({
      evidenceStore,
      redactString,
    }),
  });
  activeVaults.push(vault);
  return vault;
}

function depsFor(
  vault: MemoryVaultStore,
  evidenceStore: ReturnType<typeof createInMemoryEvidenceStore>,
  modelOutput: string,
): UiHandlerDeps {
  const ctx = context();
  return {
    config: undefined,
    configPresent: false,
    evidenceStore,
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => fakeModel(modelOutput),
    store: withMemoryAllowed(createInMemoryUiStore()),
    memoryVault: vault,
    memoryAuthorization: {
      reviewerId: "local-operator" as MemoryReviewerId,
      authorizedScopes: () => [
        { kind: "project", projectId: ctx.projectId },
        { kind: "user", userId: ctx.userId },
      ],
    },
    codingRuntimeDeploymentCeiling: "autonomous-delivery",
  };
}

// Real node:http objects rather than coerced stand-ins: handleListMemories reads only `url`, but a
// genuine IncomingMessage/ServerResponse pair satisfies RouteContext without an assertion, so a
// future signature change fails the typecheck here instead of being masked by a cast.
function makeRouteContext(path: string): RouteContext {
  const req = new IncomingMessage(new Socket());
  return {
    correlationId: undefined,
    req,
    res: new ServerResponse(req),
    params: {},
    url: new URL(`http://127.0.0.1${path}`),
  };
}

function recentCaptures(deps: UiHandlerDeps): readonly RecentCaptureWire[] {
  const result = handleListMemories(makeRouteContext("/api/memory?since=0&order=desc"), deps);
  expect(result.status).toBe(200);
  return (result.body as { readonly captures: readonly RecentCaptureWire[] }).captures;
}

const EMPTY_MEMORY_RESULT: ConversationMemoryResultWire = {
  context: { enabled: true, text: "", memories: [], budget: { tokens: 0, used: 0 } },
  actions: [],
};

// Fully constructed rather than asserted, so an added required field on the send request surfaces
// here as a typecheck failure instead of silently reaching the handler as undefined.
function sendRequest(content: string, surface?: "desktop" | "voice"): SendDesktopChatRequest {
  return {
    chatId: "conversation-a",
    projectPath: "project-a",
    content,
    modelId: "gpt-test",
    documentContext: [],
    attachments: [],
    memory: {
      enabled: true,
      ...(surface === undefined ? {} : { surface }),
      context: { userId: context().userId },
    },
    discussionMode: undefined,
  };
}

// #4213: a committed turn is learned by a later pass from the Chat's stored messages.
interface StoredTurn {
  readonly chatId: string;
  readonly projectPath: string;
  readonly userMessageId: string;
  readonly context: ConversationMemoryRuntimeContext;
}

function storeTurn(
  deps: UiHandlerDeps,
  content: string,
  documentContext: SendDesktopChatRequest["documentContext"] = [],
): StoredTurn {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), "keiko-capture-surface-project-"));
  temporaryDirectories.push(projectPath);
  deps.store.createProject(projectPath);
  const chat = deps.store.createChat(projectPath, "Surface", "gpt-test");
  const now = Date.now();
  const user = deps.store.createMessage({
    ...NO_RUN,
    chatId: chat.id,
    role: "user",
    content,
    documentContext,
    timestamp: now,
  });
  deps.store.createMessage({
    ...NO_RUN,
    chatId: chat.id,
    role: "assistant",
    content: "Noted.",
    timestamp: now + 1,
  });
  return {
    chatId: chat.id,
    projectPath,
    userMessageId: user.id,
    context: {
      ...context(),
      workspaceId: projectPath as WorkspaceId,
      projectId: projectPath as ProjectId,
      conversationId: chat.id as ConversationId,
    },
  };
}

async function surfaceOfSingleCapture(deps: UiHandlerDeps): Promise<string> {
  await memoryLearningRuntime(deps).runPass("inactivity", undefined);
  let captures: readonly RecentCaptureWire[] = [];
  await vi.waitFor(() => {
    captures = recentCaptures(deps);
    expect(captures).toHaveLength(1);
  });
  return captures[0]?.provenance.initiatorSurface ?? "";
}

describe("conversation memory capture-surface wire", () => {
  it("carries a declared surface and omits the key entirely when absent", () => {
    expect(
      parseMemoryRequest({ enabled: true, surface: "voice", context: { userId: "local" } }),
    ).toEqual({ enabled: true, surface: "voice", context: { userId: "local" } });
    // Byte-identical legacy shape: an un-migrated caller gains no new key.
    expect(
      parseMemoryRequest({ enabled: true, budgetTokens: 800, context: { userId: "local" } }),
    ).toEqual({ enabled: true, budgetTokens: 800, context: { userId: "local" } });
  });

  it("fails closed on an unrecognised surface rather than degrading to desktop", () => {
    expect(
      parseMemoryRequest({ enabled: true, surface: "telepathy", context: { userId: "local" } }),
    ).toMatchObject({ status: 400 });
    expect(
      parseMemoryRequest({ enabled: true, surface: "", context: { userId: "local" } }),
    ).toMatchObject({ status: 400 });
  });
});

const GIT_SCOPE: ChatGitChangeScope = {
  kind: "git-change",
  relationshipId: "rel-1",
  remoteDigest: "1".repeat(64),
  comparisonLabel: "Fixture comparison",
  baseRef: "dev",
  headRef: "topic",
  baseSha: "1".repeat(40),
  headSha: "2".repeat(40),
  mergeBaseSha: "1".repeat(40),
  snapshotDigest: "3".repeat(64),
  fileCount: 1,
  totalFiles: 1,
  omittedFiles: 0,
  truncatedFiles: 0,
  descriptionStatus: "current",
  connectedAtMs: 1,
};
const FOLDER = { kind: "directory", relativePaths: ["src"], connectedAtMs: 1 } as const;
const POD: ChatLocalKnowledgeScope = {
  kind: "capsule",
  capsuleId: "fixture-pod" as KnowledgeCapsuleId,
  connectedAtMs: 1,
};
const SOURCE_BINDINGS = [
  ["plain", {}],
  ["knowledge-pod", { localKnowledgeScopes: [POD] }],
  ["connected-folder", { connectedScopes: [FOLDER] }],
  ["hybrid", { localKnowledgeScopes: [POD], connectedScopes: [FOLDER] }],
  ["git-description", { gitChangeScopes: [GIT_SCOPE] }],
] as const;

describe("post-commit capture-surface attribution", () => {
  it("avoids reading a stored turn for provenance when memory is off", async () => {
    const evidence = createInMemoryEvidenceStore();
    const deps = depsFor(makeVault(evidence), evidence, modelFact("I prefer diagrams."));
    const request = sendRequest("I prefer diagrams.");
    const turn = storeTurn(deps, request.content);
    const readMessage = vi.spyOn(deps.store, "findMessageById");
    const actions = await collectMemoryActions(
      deps,
      { ...request, memory: { enabled: false, context: {} } },
      turn.context,
      "disabled-source",
      turn.userMessageId,
    );
    expect(actions).toEqual([]);
    expect(readMessage).not.toHaveBeenCalled();
  });

  it.each(SOURCE_BINDINGS)(
    "preserves the server-bound %s origin at the conversation capture endpoint",
    async (surface, scopes) => {
      const evidence = createInMemoryEvidenceStore();
      const vault = makeVault(evidence);
      const content = "Remember that I prefer diagrams.";
      const deps = depsFor(vault, evidence, modelFact("I prefer diagrams."));
      deps.store.updateMemoryAutonomyPolicy("supervised-coding", 0);
      const { chatId, projectPath } = storeTurn(deps, content);
      deps.store.updateChat(chatId, scopes);
      const ctx = makeRouteContext("/api/memory/capture-from-conversation");
      ctx.req.push(
        Buffer.from(JSON.stringify({ text: content, context: { chatId, projectPath } })),
      );
      ctx.req.push(null);
      expect((await handleMemoryCaptureFromConversation(ctx, deps)).status).toBe(200);
      expect(vault.listMemoriesAcrossScopes(vault.listMemoryScopes())).toMatchObject([
        { status: "accepted", provenance: { sourceSurface: surface } },
      ]);
    },
  );

  it.each(SOURCE_BINDINGS)(
    "preserves the admitted %s surface with a person's explicit words",
    async (surface, scopes) => {
      const evidence = createInMemoryEvidenceStore();
      const vault = makeVault(evidence);
      const content = "Remember that I prefer diagrams.";
      const deps = depsFor(vault, evidence, modelFact("I prefer diagrams."));
      const turn = storeTurn(deps, content);
      deps.store.updateChat(turn.chatId, scopes);
      const bound = resolveConversationMemoryContext(deps, turn.projectPath, turn.chatId);
      if ("status" in bound) throw new Error("Missing test chat");
      const request = {
        ...sendRequest(content),
        chatId: turn.chatId,
        projectPath: turn.projectPath,
      };
      if (surface === "plain" || surface === "git-description") {
        await collectMemoryActions(deps, request, bound, "fixture-source", turn.userMessageId);
      } else {
        await buildCanonicalTurnMemoryResult(
          deps,
          {
            ...request,
            sourceMessageId: turn.userMessageId,
            messages: [{ role: "user", content }],
          },
          bound,
          { precomputedMemory: EMPTY_MEMORY_RESULT },
        );
      }
      expect(handleListMemories(makeRouteContext("/api/memory"), deps).body).toMatchObject({
        memories: [{ sourceChatTitle: "Surface", provenance: { sourceSurface: surface } }],
      });
      deps.store.deleteChat(turn.chatId);
      const deletedChat = handleListMemories(makeRouteContext("/api/memory"), deps).body;
      expect(deletedChat).toMatchObject({ memories: [{ provenance: { sourceSurface: surface } }] });
      expect(JSON.stringify(deletedChat)).not.toContain('"sourceChatTitle"');
    },
  );

  it("attributes a delayed attachment capture to the stored document while keeping only the person's words", async () => {
    const evidence = createInMemoryEvidenceStore();
    const vault = makeVault(evidence);
    const content = "I prefer diagrams.";
    const deps = depsFor(vault, evidence, modelFact(content));
    const documentContext = [
      {
        id: "source-doc",
        displayName: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 32,
        extractedBytes: 32,
        truncated: false,
        text: "Document fixture text.",
      },
    ];
    const turn = storeTurn(deps, content, documentContext);
    runPostCommitConversationMemorySideEffects(
      deps,
      { ...sendRequest(content), documentContext, sourceMessageId: turn.userMessageId },
      turn.context,
      EMPTY_MEMORY_RESULT,
      "Noted.",
      "source-document",
    );
    disposeMemoryLearningRuntime(deps);
    await surfaceOfSingleCapture(deps);
    expect(recentCaptures(deps)).toMatchObject([{ provenance: { sourceSurface: "attachment" } }]);
    expect(handleListMemories(makeRouteContext("/api/memory"), deps).body).toMatchObject({
      memories: [
        { body: content, provenance: { sourceSurface: "attachment", evidenceSpan: content } },
      ],
    });
  });

  it("attributes an explicit statement in a tool turn to its stored exchange", async () => {
    const evidence = createInMemoryEvidenceStore();
    const vault = makeVault(evidence);
    const deps = depsFor(vault, evidence, modelFact("I prefer diagrams."));
    const content = "Remember that I prefer diagrams.";
    const turn = storeTurn(deps, content);
    deps.store.updateChatToolTranscript(
      turn.userMessageId,
      {
        kind: "started",
        call: { id: "tool-call-1", name: "jira_issue", arguments: { issueKey: "SYN-1" } },
      },
      "synthetic-source-surface",
    );
    await collectMemoryActions(
      deps,
      { ...sendRequest(content), chatId: turn.chatId, projectPath: turn.projectPath },
      turn.context,
      "synthetic-source-surface",
      turn.userMessageId,
    );
    expect(handleListMemories(makeRouteContext("/api/memory"), deps).body).toMatchObject({
      memories: [{ provenance: { sourceSurface: "tool" } }],
    });
  });

  it.each(["plain", "attachment", "git-description"] as const)(
    "retains the admitted %s surface when a later learning pass resumes after a rebind",
    async (surface) => {
      const evidenceStore = createInMemoryEvidenceStore();
      const vault = makeVault(evidenceStore);
      const fact = "I prefer diagrams.";
      const deps = depsFor(vault, evidenceStore, modelFact(fact));
      const turn = storeTurn(deps, fact);
      if (surface === "git-description") {
        deps.store.updateChat(turn.chatId, { gitChangeScopes: [GIT_SCOPE] });
      }
      const bound = resolveConversationMemoryContext(deps, turn.projectPath, turn.chatId);
      if ("status" in bound) throw new Error("Missing test chat");
      runPostCommitConversationMemorySideEffects(
        deps,
        {
          ...sendRequest(fact),
          chatId: turn.chatId,
          projectPath: turn.projectPath,
          sourceMessageId: turn.userMessageId,
          attachments:
            surface === "attachment"
              ? [{ kind: "image", mimeType: "image/png", sizeBytes: 64 }]
              : [],
        },
        bound,
        EMPTY_MEMORY_RESULT,
        "Noted.",
        "source-surface-pass",
      );
      disposeMemoryLearningRuntime(deps);
      deps.store.updateChat(turn.chatId, {
        gitChangeScopes: surface === "plain" ? [GIT_SCOPE] : [],
      });
      await surfaceOfSingleCapture(deps);
      expect(handleListMemories(makeRouteContext("/api/memory"), deps).body).toMatchObject({
        memories: [{ provenance: { sourceSurface: surface } }],
      });
    },
  );

  it("files a voice-declared desktop-chat turn under the voice audit surface", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    const vault = makeVault(evidenceStore);
    const deps = depsFor(vault, evidenceStore, modelFact("I prefer stand-ups at 9am."));
    const turn = storeTurn(deps, "I prefer stand-ups at 9am.");

    runPostCommitConversationMemorySideEffects(
      deps,
      {
        ...sendRequest("I prefer stand-ups at 9am.", "voice"),
        sourceMessageId: turn.userMessageId,
      },
      turn.context,
      EMPTY_MEMORY_RESULT,
      "ok",
      "correlation-voice",
    );

    expect(await surfaceOfSingleCapture(deps)).toBe("voice");
    expect(handleListMemories(makeRouteContext("/api/memory"), deps).body).toMatchObject({
      memories: [{ sourceChatTitle: "Surface", provenance: { sourceSurface: "voice" } }],
    });
  });

  it("keeps an older desktop learning mark's unavailable work surface unknown", async () => {
    const evidence = createInMemoryEvidenceStore();
    const vault = makeVault(evidence);
    const fact = "I prefer diagrams.";
    const deps = depsFor(vault, evidence, modelFact(fact));
    const turn = storeTurn(deps, fact);
    expect(deps.store.memoryLearning?.markMessage(turn.userMessageId, { surface: "desktop" })).toBe(
      true,
    );
    await surfaceOfSingleCapture(deps);
    const [record] = vault.listMemoriesAcrossScopes(vault.listMemoryScopes());
    expect(record?.provenance.sourceConversationId).toBe(turn.chatId);
    expect(record?.provenance.sourceSurface).toBeUndefined();
  });

  it("keeps an undeclared turn on the desktop audit surface", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    const vault = makeVault(evidenceStore);
    const deps = depsFor(vault, evidenceStore, modelFact("My timezone is UTC+1."));
    const turn = storeTurn(deps, "My timezone is UTC+1.");

    runPostCommitConversationMemorySideEffects(
      deps,
      { ...sendRequest("My timezone is UTC+1."), sourceMessageId: turn.userMessageId },
      turn.context,
      EMPTY_MEMORY_RESULT,
      "ok",
      "correlation-desktop",
    );

    expect(await surfaceOfSingleCapture(deps)).toBe("conversation-center");
  });

  it("files a voice-declared canonical (grounded) turn under the voice audit surface", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    const vault = makeVault(evidenceStore);
    const deps = depsFor(vault, evidenceStore, modelFact("I ship on Fridays."));
    const turn = storeTurn(deps, "I ship on Fridays.");

    runPostCommitCanonicalTurnMemorySideEffects(
      deps,
      {
        chatId: turn.chatId,
        projectPath: turn.projectPath,
        messages: [
          { role: "user", content: "I ship on Fridays." },
          { role: "assistant", content: "Noted." },
        ],
        modelId: "gpt-test",
        memory: { enabled: true, surface: "voice", context: { userId: context().userId } },
      },
      turn.context,
      EMPTY_MEMORY_RESULT,
      "ok",
      "correlation-voice-canonical",
    );

    expect(await surfaceOfSingleCapture(deps)).toBe("voice");
  });

  it("names the committed turn a canonical caller passes as the learned fact's source", async () => {
    const evidenceStore = createInMemoryEvidenceStore();
    const vault = makeVault(evidenceStore);
    const deps = depsFor(vault, evidenceStore, modelFact("I ship on Fridays."));
    const turn = storeTurn(deps, "I ship on Fridays.");
    // A repeated sentence has many rows; the committed id the caller passes names the source.
    const repeated = deps.store.createMessage({
      ...NO_RUN,
      chatId: turn.chatId,
      role: "user",
      content: "I ship on Fridays.",
      timestamp: Date.now() + 2,
    });

    runPostCommitCanonicalTurnMemorySideEffects(
      deps,
      {
        chatId: turn.chatId,
        projectPath: turn.projectPath,
        messages: [
          { role: "user", content: "I ship on Fridays." },
          { role: "assistant", content: "Noted." },
        ],
        modelId: "gpt-test",
        memory: { enabled: true, context: { userId: context().userId } },
        sourceMessageId: turn.userMessageId,
      },
      turn.context,
      EMPTY_MEMORY_RESULT,
      "ok",
      "correlation-canonical-source",
    );

    await surfaceOfSingleCapture(deps);
    const learned = vault.listMemoriesByScope(
      { kind: "user", userId: context().userId },
      { status: ["accepted", "proposed"] },
    );
    expect(learned.map((record) => record.provenance.sourceMessageIds)).toEqual([
      [turn.userMessageId],
    ]);
    expect(repeated.id).not.toBe(turn.userMessageId);
  });
});
