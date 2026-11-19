// #4214: the operator's central switch and the person's own switch stop learning and recall on every
// surface that carries memory, and a person's own "remember" is refused with a closed outcome. Real
// vault, real store, scripted model; the same turn is run with both switches on as the control.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchMode, NormalizedResponse } from "@oscharko-dev/keiko-contracts";
import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  ConversationId,
  MemoryRecord,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  buildMemoryResult,
  collectMemoryActions,
  rememberRefusalNoticeIn,
  rememberRequestRefusedIn,
  runPostCommitConversationMemorySideEffects,
  type SendDesktopChatRequest,
} from "./chat-handlers.js";
import { CONVERSATION_MEMORY_OFF_NOTICE } from "./conversation-prompt.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import {
  conversationMemoryScopes,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import { Readable } from "node:stream";
import { runSerializedChatTurn } from "./chat-turn-serializer.js";
import { handlePutMemoryEnablement } from "./memory-enablement-handlers.js";
import { disposeMemoryLearningRuntime, memoryLearningRuntime } from "./memory-learning.js";
import type { RouteContext } from "./routes.js";
import { captureSalientFromTurn, learnStoredTurn } from "./memory-salience.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";

const directories: string[] = [];
const vaults: MemoryVaultStore[] = [];
const stores: UiStore[] = [];

afterEach(() => {
  vi.useRealTimers();
  resetServerLogger();
  for (const store of stores.splice(0)) disposeMemoryLearningRuntime({ store });
  for (const vault of vaults.splice(0)) vault.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function directory(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  directories.push(path);
  return path;
}

interface Scripted {
  readonly port: ModelPort;
  readonly calls: () => number;
}

// The learner answers with the person's own first-person sentence as the one fact.
function scripted(sentence: string): Scripted {
  let calls = 0;
  return {
    calls: () => calls,
    port: {
      call(request): Promise<NormalizedResponse> {
        calls += 1;
        return Promise.resolve({
          modelId: request.modelId,
          content: JSON.stringify({
            items: [
              {
                body: sentence,
                evidence: sentence,
                about: "self",
                type: "preference",
                relation: "new",
                related: null,
              },
            ],
          }),
          finishReason: "stop",
          toolCalls: [],
          structuredOutput: null,
          usage: {
            requestId: "memory-switches",
            promptTokens: 1,
            completionTokens: 1,
            latencyMs: 1,
            costClass: "high",
          },
        });
      },
    },
  };
}

interface Switches {
  readonly name: string;
  readonly decidedBy: "operator" | "person";
  readonly reason: "memory-off-operator" | "memory-off-person";
  readonly apply: (deps: UiHandlerDeps) => UiHandlerDeps;
}

const OFF_CASES: readonly Switches[] = [
  {
    name: "operator off",
    decidedBy: "operator",
    reason: "memory-off-operator",
    apply: (deps) => ({ ...deps, memoryOperatorSwitch: "off" }),
  },
  {
    name: "operator invalid",
    decidedBy: "operator",
    reason: "memory-off-operator",
    apply: (deps) => ({ ...deps, memoryOperatorSwitch: "invalid" }),
  },
  {
    name: "person off",
    decidedBy: "person",
    reason: "memory-off-person",
    apply: (deps): UiHandlerDeps => {
      deps.store.writeMemoryPersonSetting(false);
      return deps;
    },
  },
];

interface Fixture {
  readonly deps: UiHandlerDeps;
  readonly vault: MemoryVaultStore;
  readonly context: ConversationMemoryRuntimeContext;
  readonly model: Scripted;
}

function fixture(sentence = "Ich bevorzuge Tabellen"): Fixture {
  const vault = createMemoryVault({
    memoryDir: directory("keiko-switches-vault-"),
    redactString: (value) => value,
  });
  vaults.push(vault);
  const store = createInMemoryUiStore();
  stores.push(store);
  const model = scripted(sentence);
  const project = directory("keiko-switches-project-");
  const mode: CodingWorkbenchMode = "autonomous-delivery";
  return {
    vault,
    model,
    deps: {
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
      modelPortFactory: () => model.port,
      store,
      memoryVault: vault,
      codingRuntimeDeploymentCeiling: mode,
    },
    context: {
      userId: "local-operator" as UserId,
      workspaceId: project as WorkspaceId,
      projectId: project as ProjectId,
      conversationId: "chat-switches" as ConversationId,
    },
  };
}

function stored({ vault, context }: Fixture): readonly MemoryRecord[] {
  return conversationMemoryScopes(context).flatMap((scope) => vault.listMemoriesByScope(scope));
}

function request(content: string, memory: object = { enabled: true }): SendDesktopChatRequest {
  return { content, memory: { context: {}, ...memory } } as unknown as SendDesktopChatRequest;
}

function suppliedMemoryText(result: ConversationMemoryResultWire): string {
  const profile = result.context.profile?.entries.map((entry) => entry.text) ?? [];
  return [result.context.text, ...profile].join("\n");
}

const REMEMBER = "Merke dir: Ich trinke gern Tee";

describe("recall (plain chat, grounded answers and regeneration share buildMemoryResult)", () => {
  it("recalls a stored fact while both switches and the chat allow it", async () => {
    const fx = fixture();
    await captureSalientFromTurn(fx.deps, request("Ich bevorzuge Tabellen"), fx.context, "m", "ok");
    expect(stored(fx)).toHaveLength(1);
    const result = await buildMemoryResult(request("Tabellen?"), fx.deps, fx.context);
    expect(result.context.enabled).toBe(true);
    expect(suppliedMemoryText(result)).toContain("Ich bevorzuge Tabellen");
  });

  it.each(OFF_CASES)("recalls nothing when $name, whatever the chat asks", async (off) => {
    const fx = fixture();
    await captureSalientFromTurn(fx.deps, request("Ich bevorzuge Tabellen"), fx.context, "m", "ok");
    const deps = off.apply(fx.deps);
    const result = await buildMemoryResult(request("Tabellen?"), deps, fx.context);
    expect(result.context.enabled).toBe(false);
    expect(result.context.memories).toEqual([]);
    expect(suppliedMemoryText(result).trim()).toBe("");
    expect(result.actions).toEqual([]);
  });

  it("keeps the chat's own opt-out when both switches allow memory", async () => {
    const fx = fixture();
    const result = await buildMemoryResult(request("x", { enabled: false }), fx.deps, fx.context);
    expect(result.context.enabled).toBe(false);
  });
});

describe("capture (explicit remember) and its refusal", () => {
  it("stores a person's own remember while both switches allow it", async () => {
    const fx = fixture();
    const actions = await collectMemoryActions(fx.deps, request(REMEMBER), fx.context);
    expect(actions).toMatchObject([{ kind: "candidate", explicitStatement: true }]);
    expect(stored(fx)).toHaveLength(1);
  });

  it.each(OFF_CASES)("refuses a remember when $name, stores nothing and says why", async (off) => {
    const fx = fixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const deps = off.apply(fx.deps);
    const actions = await collectMemoryActions(
      deps,
      request(REMEMBER),
      fx.context,
      "corr-remember",
    );
    expect(actions).toEqual([{ kind: "rejected", reason: off.reason, explicitStatement: true }]);
    expect(stored(fx)).toEqual([]);
    const lines = sink.events.filter(({ op }) => op === "memory.switch.remember.refused");
    expect(lines).toHaveLength(1);
    const [line] = lines;
    if (line === undefined) throw new Error("expected a memory.switch.remember.refused line");
    expect(
      expectActivityLogProof(
        "memory.switch.remember.refused.line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({
      op: "memory.switch.remember.refused",
      correlationId: "corr-remember",
      decidedBy: off.decidedBy,
      surface: "desktop",
    });
  });

  it.each(OFF_CASES)("does not refuse ordinary talk when $name", async (off) => {
    const fx = fixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const actions = await collectMemoryActions(
      off.apply(fx.deps),
      request("Wie wird das Wetter morgen?"),
      fx.context,
    );
    expect(actions).toEqual([]);
    expect(sink.events.filter(({ op }) => op === "memory.switch.remember.refused")).toEqual([]);
  });

  it("keeps the historical silence when only the chat opted out", async () => {
    const fx = fixture();
    const actions = await collectMemoryActions(
      fx.deps,
      request(REMEMBER, { enabled: false }),
      fx.context,
    );
    expect(actions).toEqual([]);
    expect(stored(fx)).toEqual([]);
  });

  it.each(OFF_CASES)("tells the answer memory is off, not that it was kept, when $name", (off) => {
    const fx = fixture();
    const deps = off.apply(fx.deps);
    expect(rememberRequestRefusedIn(deps, request(REMEMBER), fx.context)).toBe(false);
    expect(rememberRefusalNoticeIn(deps, request(REMEMBER), fx.context)).toBe(
      CONVERSATION_MEMORY_OFF_NOTICE,
    );
    expect(rememberRefusalNoticeIn(deps, request("Guten Morgen"), fx.context)).toBeUndefined();
    expect(
      rememberRefusalNoticeIn(deps, request(REMEMBER, { enabled: false }), fx.context),
    ).toBeUndefined();
  });

  it("gives no notice while memory is on and the statement is kept", () => {
    const fx = fixture();
    expect(rememberRefusalNoticeIn(fx.deps, request(REMEMBER), fx.context)).toBeUndefined();
  });

  it("labels the surface of a spoken remember", async () => {
    const fx = fixture();
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    await collectMemoryActions(
      { ...fx.deps, memoryOperatorSwitch: "off" },
      request(REMEMBER, { enabled: true, surface: "voice" }),
      fx.context,
    );
    const [line] = sink.events.filter(({ op }) => op === "memory.switch.remember.refused");
    if (line === undefined) throw new Error("expected a memory.switch.remember.refused line");
    expect(
      expectActivityLogProof(
        "memory.switch.remember.refused.line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({ surface: "voice", decidedBy: "operator" });
  });
});

// Forgetting is a deletion right and acts in every state (ADR-0146 D4b); only remember, capture and
// learning are refused while memory is off.
describe("an explicit forget with the memory switches off", () => {
  function forgetFixture(): {
    readonly fx: Fixture;
    readonly context: ConversationMemoryRuntimeContext;
    readonly statement: string;
  } {
    const fx = fixture();
    const chat = chatOf(fx);
    const context = { ...fx.context, conversationId: chat.chatId as ConversationId };
    const turn = writeTurn(fx, chat, "I use Vim.");
    return { fx, context, statement: turn.userId };
  }

  function sourceFact(context: ConversationMemoryRuntimeContext, messageId: string): MemoryRecord {
    return {
      schemaVersion: "1",
      id: "switch-source-fact" as MemoryRecord["id"],
      type: "semantic-fact",
      status: "accepted",
      scope: { kind: "user", userId: context.userId },
      body: "I use Vim.",
      payload: { kind: "string-list", items: ["I use Vim."] },
      provenance: {
        sourceKind: "system-default",
        sourceConversationId: context.conversationId,
        sourceMessageIds: [messageId],
        evidenceSpan: "I use Vim.",
        capturedAt: 100,
        confidence: 0.9,
        sensitivity: "public",
      },
      validity: { validFrom: 100 },
      createdAt: 100,
      updatedAt: 100,
      tags: [],
      pinned: false,
    };
  }

  it.each(OFF_CASES)("forgets a stored fact and writes its tombstone when $name", async (off) => {
    const { fx, context, statement } = forgetFixture();
    const fact = sourceFact(context, statement);
    fx.vault.insertMemory(fact);
    const actions = await collectMemoryActions(
      off.apply(fx.deps),
      request("Please forget that."),
      context,
    );
    expect(actions).toEqual([
      { kind: "forget", memoryId: fact.id, requiresConfirmation: false, forgotten: true },
    ]);
    expect(fx.vault.getMemory(fact.id)).toBeUndefined();
    expect(fx.vault.listTombstonesByScope(fact.scope)).toHaveLength(1);
  });

  it.each(OFF_CASES)(
    "records a tombstone for a statement not yet learned when $name",
    async (off) => {
      const { fx, context } = forgetFixture();
      const actions = await collectMemoryActions(
        off.apply(fx.deps),
        request("Please forget that."),
        context,
      );
      expect(actions).toEqual([
        expect.objectContaining({ kind: "forget", forgotten: true, requiresConfirmation: false }),
      ]);
      expect(fx.vault.listTombstonesByScope({ kind: "user", userId: context.userId })).toHaveLength(
        1,
      );
    },
  );

  it.each(OFF_CASES)("still refuses a remember in the same state when $name", async (off) => {
    const { fx, context } = forgetFixture();
    const actions = await collectMemoryActions(off.apply(fx.deps), request(REMEMBER), context);
    expect(actions).toEqual([{ kind: "rejected", reason: off.reason, explicitStatement: true }]);
    expect(stored({ ...fx, context })).toEqual([]);
  });
});

describe("learning from natural conversation", () => {
  it("learns a stated fact while both switches allow it (control)", async () => {
    const fx = fixture();
    const actions = await captureSalientFromTurn(
      fx.deps,
      request("Ich bevorzuge Tabellen"),
      fx.context,
      "m",
      "ok",
    );
    expect(actions.length).toBeGreaterThan(0);
    expect(fx.model.calls()).toBe(1);
  });

  it.each(OFF_CASES)("calls no model and stores nothing when $name", async (off) => {
    const fx = fixture();
    const deps = off.apply(fx.deps);
    expect(
      await captureSalientFromTurn(deps, request("Ich bevorzuge Tabellen"), fx.context, "m", "ok"),
    ).toEqual([]);
    const learning = await learnStoredTurn(
      deps,
      {
        request: {
          content: "Ich bevorzuge Tabellen",
          sourceMessageId: "m1",
          memory: { enabled: true },
        },
        context: fx.context,
        modelId: "m",
        assistantText: "ok",
        surface: "desktop",
        correlationId: "m1",
        parentCorrelationId: "pass",
      },
      new AbortController().signal,
    );
    expect(learning).toEqual({ outcome: "skipped", actionCount: 0 });
    expect(fx.model.calls()).toBe(0);
    expect(stored(fx)).toEqual([]);
  });
});

interface ChatFixture {
  readonly chatId: string;
  readonly projectPath: string;
}

const NO_RUN = {
  runId: undefined,
  workflowId: undefined,
  workflowStatus: undefined,
  shortResult: undefined,
  taskType: undefined,
} as const;

let clock = 1_800_000_000_000;

function chatOf(fx: Fixture): ChatFixture {
  const projectPath = directory("keiko-switches-chat-");
  fx.deps.store.createProject(projectPath);
  const chat = fx.deps.store.createChat(projectPath, "Switches", "gpt-test");
  return { chatId: chat.id, projectPath };
}

function writeTurn(
  fx: Fixture,
  chat: ChatFixture,
  text: string,
): { readonly userId: string; readonly assistantId: string } {
  clock += 1_000;
  const user = fx.deps.store.createMessage({
    ...NO_RUN,
    chatId: chat.chatId,
    role: "user",
    content: text,
    timestamp: clock,
  });
  const assistant = fx.deps.store.createMessage({
    ...NO_RUN,
    chatId: chat.chatId,
    role: "assistant",
    content: "Noted.",
    timestamp: clock + 1,
  });
  return { userId: user.id, assistantId: assistant.id };
}

function pendingMarks(fx: Fixture, chat: ChatFixture): readonly (string | undefined)[] {
  const learning = fx.deps.store.memoryLearning;
  if (learning === undefined) throw new Error("learning store missing");
  return learning
    .listPending(chat.chatId, 64)
    .filter((row) => row.role === "user")
    .map((row) => row.mark?.surface);
}

const EMPTY_RESULT: ConversationMemoryResultWire = {
  context: { enabled: true, text: "", memories: [], budget: { tokens: 0, used: 0 } },
  actions: [],
};

describe("marking a turn for later learning", () => {
  it("marks the turn while both switches and the chat allow it (control)", () => {
    const fx = fixture();
    const chat = chatOf(fx);
    const turn = writeTurn(fx, chat, "Ich bevorzuge Tabellen");
    runPostCommitConversationMemorySideEffects(
      fx.deps,
      { ...request("Ich bevorzuge Tabellen"), sourceMessageId: turn.userId },
      { ...fx.context, conversationId: chat.chatId as ConversationId },
      EMPTY_RESULT,
      "Noted.",
      turn.assistantId,
    );
    expect(pendingMarks(fx, chat)).toEqual(["desktop"]);
  });

  it.each(OFF_CASES)("marks nothing when $name", (off) => {
    const fx = fixture();
    const chat = chatOf(fx);
    const turn = writeTurn(fx, chat, "Ich bevorzuge Tabellen");
    runPostCommitConversationMemorySideEffects(
      off.apply(fx.deps),
      { ...request("Ich bevorzuge Tabellen"), sourceMessageId: turn.userId },
      { ...fx.context, conversationId: chat.chatId as ConversationId },
      EMPTY_RESULT,
      "Noted.",
      turn.assistantId,
    );
    expect(pendingMarks(fx, chat)).toEqual([undefined]);
    // The runtime itself refuses too, whatever route a mark takes to it.
    memoryLearningRuntime(off.apply(fx.deps)).noteTurn(
      { messageId: turn.userId, surface: "desktop" },
      turn.assistantId,
    );
    expect(pendingMarks(fx, chat)).toEqual([undefined]);
  });
});

describe("background learning passes", () => {
  it.each(OFF_CASES)(
    "never learns a marked turn when $name, now or after switching on",
    async (off) => {
      const fx = fixture();
      const chat = chatOf(fx);
      const turn = writeTurn(fx, chat, "Ich bevorzuge Tabellen");
      // Marked while memory was on, then the switch went off before any pass ran.
      memoryLearningRuntime(fx.deps).noteTurn(
        { messageId: turn.userId, surface: "desktop" },
        turn.assistantId,
      );
      expect(pendingMarks(fx, chat)).toEqual(["desktop"]);
      const offDeps = off.apply({ ...fx.deps });
      const outcome = await memoryLearningRuntime(offDeps).runPass("startup", undefined);
      expect(outcome).toBe("completed");
      expect(fx.model.calls()).toBe(0);
      expect(stored(fx)).toEqual([]);

      // Switching memory on again does not bring the old turn back.
      fx.deps.store.writeMemoryPersonSetting(true);
      const onDeps = { ...fx.deps, memoryOperatorSwitch: "on" as const };
      await memoryLearningRuntime(onDeps).runPass("startup", undefined);
      expect(fx.model.calls()).toBe(0);
      expect(stored(fx)).toEqual([]);
    },
  );

  // The PUT consumes the marks itself, synchronously, with no model call and without waiting for a
  // pass: not while a pass runs, not while Chat work is in flight, not across a quick off-on flip.
  async function putEnabled(fx: Fixture, enabled: boolean): Promise<void> {
    const result = await handlePutMemoryEnablement(
      {
        correlationId: "corr-flip",
        req: Readable.from([Buffer.from(JSON.stringify({ enabled }))]) as RouteContext["req"],
        res: {} as RouteContext["res"],
        params: {},
        url: new URL("http://127.0.0.1/api/memory/enablement"),
      },
      fx.deps,
    );
    expect(result.status).toBe(200);
  }

  it("consumes the marks synchronously when the person switches memory off", async () => {
    const fx = fixture();
    const chat = chatOf(fx);
    const turn = writeTurn(fx, chat, "Ich bevorzuge Tabellen");
    memoryLearningRuntime(fx.deps).noteTurn(
      { messageId: turn.userId, surface: "desktop" },
      turn.assistantId,
    );
    await putEnabled(fx, false);
    expect(fx.deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
    expect(fx.model.calls()).toBe(0);
  });

  it("consumes the marks even while Chat work is in flight", async () => {
    const fx = fixture();
    const chat = chatOf(fx);
    const turn = writeTurn(fx, chat, "Ich bevorzuge Tabellen");
    memoryLearningRuntime(fx.deps).noteTurn(
      { messageId: turn.userId, surface: "desktop" },
      turn.assistantId,
    );
    await runSerializedChatTurn(fx.deps, chat.chatId, new AbortController().signal, async () => {
      await putEnabled(fx, false);
      expect(fx.deps.store.memoryLearning?.listChatsWithPending(8)).toEqual([]);
    });
    expect(fx.model.calls()).toBe(0);
  });

  it("never learns turns marked before a quick off-on flip", async () => {
    const fx = fixture();
    const chat = chatOf(fx);
    const turn = writeTurn(fx, chat, "Ich bevorzuge Tabellen");
    memoryLearningRuntime(fx.deps).noteTurn(
      { messageId: turn.userId, surface: "desktop" },
      turn.assistantId,
    );
    await putEnabled(fx, false);
    await putEnabled(fx, true);
    await memoryLearningRuntime(fx.deps).runPass("startup", undefined);
    expect(fx.model.calls()).toBe(0);
    expect(stored(fx)).toEqual([]);
    // A turn written after the flip is learned as usual.
    const next = writeTurn(fx, chat, "Ich bevorzuge Listen");
    memoryLearningRuntime(fx.deps).noteTurn(
      { messageId: next.userId, surface: "desktop" },
      next.assistantId,
    );
    expect(pendingMarks(fx, chat)).toEqual(["desktop"]);
  });
});
