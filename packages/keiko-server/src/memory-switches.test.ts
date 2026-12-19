import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  ConversationId,
  MemoryId,
  MemoryRecord,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { OpenAIEmbeddingOutcome } from "@oscharko-dev/keiko-model-gateway";
import { deferred } from "./_support.js";
import {
  buildCanonicalTurnMemoryResult,
  buildMemoryResult,
  collectMemoryActions,
  type SendDesktopChatRequest,
} from "./chat-handlers.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import type { ConversationMemoryRuntimeContext } from "./memory-conversation-context.js";
import { SALIENCE_ITEM_DEFAULTS, actionsForStoredTurn } from "./test-support/salience-turn.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";

const directories: string[] = [];
const vaults: MemoryVaultStore[] = [];
const stores: UiStore[] = [];
const MEMORY_ID = "mem-existing" as MemoryId;
const FACT = "I prefer ceramic blue cups";
const REMEMBER = "Remember that I prefer ceramic blue cups.";
const FORGET = "Please forget that.";

afterEach(() => {
  for (const vault of vaults.splice(0)) vault.close();
  for (const store of stores.splice(0)) store.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(store = withMemoryAllowed(createInMemoryUiStore())): {
  readonly deps: UiHandlerDeps;
  readonly vault: MemoryVaultStore;
  readonly context: ConversationMemoryRuntimeContext;
  readonly model: ReturnType<typeof vi.fn>;
} {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-memory-switches-"));
  directories.push(dir);
  const vault = createMemoryVault({ memoryDir: dir, redactString: (value) => value });
  vaults.push(vault);
  stores.push(store);
  const model = vi.fn().mockResolvedValue({
    content: JSON.stringify({
      items: [
        {
          ...SALIENCE_ITEM_DEFAULTS,
          body: FACT,
          evidence: FACT,
          about: "self",
          type: "preference",
          relation: "new",
          related: null,
        },
      ],
    }),
    finishReason: "stop",
    toolCalls: [],
    usage: {
      requestId: "test",
      promptTokens: 1,
      completionTokens: 1,
      latencyMs: 1,
      costClass: "high",
    },
  });
  return {
    vault,
    model,
    deps: {
      config: undefined,
      configPresent: false,
      evidenceStore: createInMemoryEvidenceStore(),
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => ({ call: model }),
      store,
      memoryVault: vault,
    },
    context: {
      userId: "local-operator" as UserId,
      workspaceId: dir as WorkspaceId,
      projectId: dir as ProjectId,
      conversationId: "chat-switches" as ConversationId,
    },
  };
}

function chatRequest(content: string, enabled = true): SendDesktopChatRequest {
  return {
    chatId: "chat-switches",
    projectPath: "/test-project",
    content,
    modelId: "test-model",
    documentContext: [],
    attachments: [],
    discussionMode: undefined,
    memory: { enabled, context: {} },
  };
}

function seed(
  vault: MemoryVaultStore,
  context: ConversationMemoryRuntimeContext,
  sourceId?: string,
): void {
  const now = Date.now();
  const record: MemoryRecord = {
    id: MEMORY_ID,
    schemaVersion: "1",
    scope: { kind: "user", userId: context.userId },
    type: "preference",
    body: FACT,
    provenance: {
      sourceKind: "explicit-user-instruction",
      sourceConversationId: context.conversationId,
      ...(sourceId === undefined ? {} : { sourceMessageIds: [sourceId] }),
      capturedAt: now,
      confidence: 1,
      sensitivity: "public",
    },
    validity: { validFrom: now },
    status: "accepted",
    pinned: sourceId === undefined,
    tags: [],
    createdAt: now,
    updatedAt: now,
  };
  vault.insertMemory(record);
}

function off(deps: UiHandlerDeps, source: "operator" | "invalid" | "person"): UiHandlerDeps {
  if (source !== "person") {
    return { ...deps, memoryOperatorSwitch: source === "operator" ? "off" : "invalid" };
  }
  deps.store.writeMemoryPersonSetting(false);
  return deps;
}

function suppliedMemoryText(memory: ConversationMemoryResultWire): string {
  const profile = memory.context.profile?.entries.map((entry) => entry.text) ?? [];
  return [memory.context.text, ...profile].join("\n");
}

const OFF_CASES = ["operator", "invalid", "person"] as const;

describe("chat memory switches", () => {
  it.each(OFF_CASES)("stops recall while %s disables memory", async (source) => {
    const { deps, vault, context } = fixture();
    seed(vault, context);
    const request = chatRequest("What cups do I prefer?");
    expect(suppliedMemoryText(await buildMemoryResult(request, deps, context))).toContain(FACT);
    const disabled = await buildMemoryResult(request, off(deps, source), context);
    expect(disabled.context.enabled).toBe(false);
    expect(disabled.context.memories).toEqual([]);
    expect(suppliedMemoryText(disabled).trim()).toBe("");
  });

  it("neither recalls nor captures for a Chat that asks while the person never decided", async () => {
    const { deps, vault, context } = fixture(createInMemoryUiStore());
    seed(vault, context);
    const recalled = await buildMemoryResult(chatRequest("What cups do I prefer?"), deps, context);
    expect(recalled.context.enabled).toBe(false);
    expect(suppliedMemoryText(recalled).trim()).toBe("");
    expect(await collectMemoryActions(deps, chatRequest(REMEMBER), context)).toMatchObject([
      { kind: "rejected", reason: "memory-off-person" },
    ]);
  });

  it("preserves the Chat's own opt-out with both central switches on", async () => {
    const { deps, vault, context } = fixture();
    seed(vault, context);
    const request = chatRequest("What cups do I prefer?", false);
    expect((await buildMemoryResult(request, deps, context)).context.enabled).toBe(false);
    expect(await collectMemoryActions(deps, chatRequest(REMEMBER, false), context)).toEqual([]);
  });

  it.each(OFF_CASES)(
    "stops routine learning independently of recall while %s disables memory",
    async (source) => {
      const { deps, vault, context, model } = fixture();
      await actionsForStoredTurn(
        off(deps, source),
        chatRequest(FACT),
        context,
        "test-model",
        "Okay",
      );
      expect(model).not.toHaveBeenCalled();
      expect(vault.listMemoriesByScope({ kind: "user", userId: context.userId })).toEqual([]);
    },
  );

  it.each(OFF_CASES)("blocks explicit capture while %s disables memory", async (source) => {
    const { deps, vault, context } = fixture();
    const actions = await collectMemoryActions(off(deps, source), chatRequest(REMEMBER), context);
    expect(actions).toMatchObject([
      {
        kind: "rejected",
        reason: source === "person" ? "memory-off-person" : "memory-off-operator",
      },
    ]);
    expect(vault.listMemoriesByScope({ kind: "user", userId: context.userId })).toEqual([]);
  });

  it("refuses an explicit remember after the person switches memory off during embedding", async () => {
    const { deps, vault, context } = fixture();
    const started = deferred<undefined>();
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const configured: UiHandlerDeps = {
      ...deps,
      configPresent: true,
      config: {
        providers: [
          {
            modelId: "text-embedding-3-small",
            baseUrl: "https://gateway.example.test/v1",
            apiKey: "synthetic-key",
            timeoutMs: 1000,
            maxRetries: 0,
            retryBaseDelayMs: 100,
          },
        ],
        circuitBreaker: { failureThreshold: 3, cooldownMs: 1000, halfOpenProbes: 1 },
      },
      localKnowledgeEmbeddingRequest: () => {
        started.resolve(undefined);
        return embedding.promise;
      },
    };
    const captured = collectMemoryActions(configured, chatRequest(REMEMBER), context);
    await expect(Promise.race([started.promise, captured])).resolves.toBeUndefined();
    deps.store.writeMemoryPersonSetting(false);
    embedding.resolve({
      ok: true,
      value: { vector: new Float32Array([1, 0]), modelId: "text-embedding-3-small" },
    });
    expect(await captured).toMatchObject([
      { kind: "rejected", reason: "memory-off-person", explicitStatement: true },
    ]);
    expect(vault.listMemoriesByScope({ kind: "user", userId: context.userId })).toEqual([]);
  });

  // #4698 review: the chat's Forget says so when a running Coding task received the memory.
  it.each(["certain", "possible", undefined] as const)(
    "tells the person in chat whether a running Coding task keeps the memory (held: %s)",
    async (held) => {
      const { deps, vault, context } = fixture();
      deps.store.createProject(context.projectId);
      const chat = deps.store.createChat(context.projectId, "MemoriaViva", "test-model");
      const preceding = deps.store.createMessage({
        chatId: chat.id,
        role: "user",
        content: FACT,
        timestamp: Date.now() - 1_000,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      });
      const chatContext = { ...context, conversationId: chat.id as ConversationId };
      seed(vault, chatContext, preceding.id);
      const asked: (readonly string[])[] = [];
      const actions = await collectMemoryActions(
        {
          ...deps,
          memoryHeldByLiveCodingRun: (memoryIds) => {
            asked.push(memoryIds);
            return held;
          },
        },
        chatRequest(FORGET, false),
        chatContext,
      );
      expect(asked).toEqual([[MEMORY_ID]]);
      expect(actions).toEqual([
        {
          kind: "forget",
          memoryId: MEMORY_ID,
          requiresConfirmation: false,
          forgotten: true,
          ...(held === undefined ? {} : { liveCodingSessionKeeps: held }),
        },
      ]);
    },
  );

  it.each(OFF_CASES)("still forgets through chat while %s disables memory", async (source) => {
    const { deps, vault, context } = fixture();
    deps.store.createProject(context.projectId);
    const chat = deps.store.createChat(context.projectId, "MemoriaViva", "test-model");
    const preceding = deps.store.createMessage({
      chatId: chat.id,
      role: "user",
      content: FACT,
      timestamp: Date.now() - 1_000,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    const chatContext = { ...context, conversationId: chat.id as ConversationId };
    seed(vault, chatContext, preceding.id);
    const actions = await collectMemoryActions(
      off(deps, source),
      chatRequest(FORGET, false),
      chatContext,
    );
    expect(actions).toMatchObject([{ kind: "forget", memoryId: MEMORY_ID, forgotten: true }]);
    expect(vault.getMemory(MEMORY_ID)).toBeUndefined();
    expect(vault.listTombstonesByScope({ kind: "user", userId: context.userId })).toHaveLength(1);
  });

  it.each(OFF_CASES)(
    "does not recall or capture a canonical Voice turn while %s disables memory",
    async (source) => {
      const { deps, vault, context } = fixture();
      seed(vault, context);
      const request = chatRequest(REMEMBER);
      const result = await buildCanonicalTurnMemoryResult(
        off(deps, source),
        {
          ...request,
          memory: { enabled: true, surface: "voice", context: {} },
          messages: [{ role: "user", content: REMEMBER }],
        },
        context,
      );
      expect(result?.context.enabled).toBe(false);
      expect(result?.actions).toMatchObject([{ kind: "rejected", explicitStatement: true }]);
      expect(vault.listMemoriesByScope({ kind: "user", userId: context.userId })).toHaveLength(1);
    },
  );
});
